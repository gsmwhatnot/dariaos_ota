const fs = require('fs/promises');
const { createHash } = require('crypto');
const { buffer } = require('stream/consumers');
const { withMountedDisk } = require('ext2fs');
const protobuf = require('protobufjs');
const bzip = require('seek-bzip');
const { XzReadableStream } = require('xz-decompress');
const yauzl = require('yauzl');
const { parsePropContent } = require('./propParser');

const MAX_METADATA = 8 * 1024 * 1024;
const MAX_OPERATION = 32 * 1024 * 1024;
const MAX_BUILD_PROP = 1024 * 1024;
const REPLACE = 0;
const REPLACE_BZ = 1;
const ZERO = 6;
const DISCARD = 7;
const REPLACE_XZ = 8;
let mounted = Promise.resolve();

// Subset of AOSP update_engine/update_metadata.proto used to read the system image.
const Manifest = protobuf.parse(`
  syntax = "proto2";
  message Extent {
    optional uint64 start_block = 1;
    optional uint64 num_blocks = 2;
  }
  message Operation {
    required uint32 type = 1;
    optional uint64 data_offset = 2;
    optional uint64 data_length = 3;
    repeated Extent dst_extents = 6;
    optional bytes data_sha256_hash = 8;
  }
  message PartitionInfo { optional uint64 size = 1; }
  message Partition {
    required string partition_name = 1;
    optional PartitionInfo old_partition_info = 6;
    optional PartitionInfo new_partition_info = 7;
    repeated Operation operations = 8;
  }
  message Manifest {
    optional uint32 block_size = 3 [default = 4096];
    optional uint32 minor_version = 12;
    repeated Partition partitions = 13;
  }
`).root.lookupType('Manifest');

async function readBytes(file, offset, length) {
  const data = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(data, filled, length - filled, offset + filled);
    if (!bytesRead) throw new Error('Unexpected end of OTA payload');
    filled += bytesRead;
  }
  return data;
}

async function decompress(data, type, size) {
  if (type === REPLACE) return data;
  if (type === REPLACE_BZ) return bzip.decode(data, Buffer.alloc(size));

  const input = new Blob([data]).stream();
  const reader = new XzReadableStream(input).getReader();
  const output = Buffer.alloc(size);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > size) throw new Error('OTA operation exceeds its declared size');
      output.set(value, offset);
      offset += value.length;
    }
    if (offset !== size) throw new Error('Incomplete OTA operation');
    return output;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function systemDisk(file, system, blockSize, dataStart, dataLength) {
  const size = Number(system.newPartitionInfo?.size);
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Invalid system partition size');

  const extents = [];
  for (const operation of system.operations) {
    const offset = Number(operation.dataOffset);
    const length = Number(operation.dataLength);
    const { type, dataSha256Hash } = operation;
    if (![REPLACE, REPLACE_BZ, REPLACE_XZ, ZERO, DISCARD].includes(type)) {
      throw new Error('The system partition contains unsupported update operations');
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
        length < 0 || length > MAX_OPERATION || offset + length > dataLength) {
      throw new Error('Invalid OTA operation data range');
    }

    const descriptor = { offset, length, type, hash: dataSha256Hash, size: 0 };
    for (const extent of operation.dstExtents) {
      const start = Number(extent.startBlock) * blockSize;
      const end = start + Number(extent.numBlocks) * blockSize;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > size) {
        throw new Error('Invalid system partition extent');
      }
      extents.push({ start, end, offset: descriptor.size, descriptor });
      descriptor.size += end - start;
    }
    if (length && descriptor.size > MAX_OPERATION) throw new Error('OTA operation is too large to inspect');
  }
  extents.sort((a, b) => a.start - b.start);
  for (let i = 1; i < extents.length; i += 1) {
    if (extents[i - 1].end > extents[i].start) throw new Error('Overlapping system partition extents');
  }

  // ext2fs reads the blocks needed for build.prop directly from the ZIP payload.
  let cachedOperation;
  let cachedData;
  return {
    async read(target, targetOffset, length, position) {
      const end = position + length;
      if (position < 0 || end > size) throw new Error('Read exceeds the system partition');
      target.fill(0, targetOffset, targetOffset + length);
      for (const extent of extents) {
        if (extent.start >= end) break;
        if (extent.end <= position || extent.descriptor.type === ZERO || extent.descriptor.type === DISCARD) continue;
        const operation = extent.descriptor;
        if (operation !== cachedOperation) {
          const compressed = await readBytes(file, dataStart + operation.offset, operation.length);
          if (operation.hash.length && !createHash('sha256').update(compressed).digest().equals(operation.hash)) {
            throw new Error('OTA operation checksum does not match');
          }
          cachedData = await decompress(compressed, operation.type, operation.size);
          if (cachedData.length !== operation.size) throw new Error('Invalid OTA operation size');
          cachedOperation = operation;
        }
        const copyStart = Math.max(position, extent.start);
        const copyEnd = Math.min(end, extent.end);
        const source = extent.offset + copyStart - extent.start;
        cachedData.copy(target, targetOffset + copyStart - position, source, source + copyEnd - copyStart);
      }
      return { bytesRead: length, buffer: target };
    },
    async flush() {},
    async write() { throw new Error('OTA partitions are read-only'); }
  };
}

async function readBuildProp(disk) {
  const magic = Buffer.alloc(2);
  await disk.read(magic, 0, magic.length, 1080);
  if (magic.readUInt16LE() !== 0xef53) {
    throw new Error('The system partition must use an ext filesystem to extract build.prop');
  }
  // ext2fs shares filesystem state across its WebAssembly calls.
  const pending = mounted.then(() => withMountedDisk(disk, 0, async ({ promises: image }) => {
    for (const propPath of ['/system/build.prop', '/build.prop']) {
      const stat = await image.stat(propPath).catch((err) => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      if (!stat) continue;
      if (!stat.isFile() || stat.size > MAX_BUILD_PROP) throw new Error('Invalid system build.prop');
      const { O_RDONLY, O_NOATIME } = image.constants;
      const handle = await image.open(propPath, O_RDONLY | O_NOATIME);
      try {
        return parsePropContent(await handle.readFile('utf8'));
      } finally {
        await handle.close();
      }
    }
    throw new Error('The system partition is missing build.prop');
  }));
  mounted = pending.catch(() => {});
  return pending;
}

async function inspectOtaPackage(zipPath) {
  const zip = await yauzl.openPromise(zipPath, { autoClose: false });
  const file = await fs.open(zipPath, 'r').catch((err) => { zip.close(); throw err; });
  try {
    let payload;
    let metadata;
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName === 'payload.bin') {
        if (payload || entry.compressionMethod !== 0 || !entry.canDecodeFileData()) {
          throw new Error('The OTA ZIP must contain one uncompressed payload.bin');
        }
        payload = entry;
      } else if (entry.fileName === 'META-INF/com/android/metadata') {
        if (metadata || entry.uncompressedSize > MAX_METADATA) throw new Error('Invalid OTA metadata entry');
        metadata = parsePropContent((await buffer(await zip.openReadStreamPromise(entry))).toString('utf8'));
      }
    }
    if (!payload || payload.uncompressedSize < 24) throw new Error('The ZIP is missing an Android OTA payload.bin');

    const { fileDataStart } = await zip.readLocalFileHeaderPromise(payload, { minimal: true });
    const header = await readBytes(file, fileDataStart, 24);
    if (header.toString('ascii', 0, 4) !== 'CrAU' || header.readBigUInt64BE(4) !== 2n) {
      throw new Error('The ZIP must contain a version 2 Android OTA payload');
    }
    const manifestSize = Number(header.readBigUInt64BE(12));
    const metadataSize = 24 + manifestSize + header.readUInt32BE(20);
    if (!manifestSize || manifestSize > MAX_METADATA || metadataSize > payload.uncompressedSize) {
      throw new Error('Invalid OTA payload manifest size');
    }
    const manifest = Manifest.decode(await readBytes(file, fileDataStart + 24, manifestSize));
    if (manifest.minorVersion || manifest.partitions.some((partition) => partition.oldPartitionInfo)) {
      throw new Error('Targeted releases require a full OTA ZIP');
    }

    const system = manifest.partitions.find((partition) => partition.partitionName === 'system');
    const blockSize = manifest.blockSize;
    if (!system || blockSize < 512 || blockSize > 65536 || (blockSize & (blockSize - 1))) {
      throw new Error('The OTA payload has no supported system partition');
    }
    const disk = systemDisk(file, system, blockSize, fileDataStart + metadataSize, payload.uncompressedSize - metadataSize);
    return { props: await readBuildProp(disk), metadata: metadata || {} };
  } finally {
    zip.close();
    await file.close();
  }
}

module.exports = { inspectOtaPackage };

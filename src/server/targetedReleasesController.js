const path = require('path');
const fs = require('fs/promises');
const { randomUUID } = require('crypto');
const { finished } = require('stream/promises');
const Busboy = require('busboy');
const config = require('../config');
const store = require('../stores/targetedReleaseStore');
const { appendAdminLog } = require('../stores/logStore');
const { inspectOtaPackage } = require('../utils/otaPackage');
const { saveStreamToFile } = require('../utils/streamHelpers');
const { requireAuth } = require('./authMiddleware');
const { sendJson } = require('./httpUtils');
const { extractRequestMeta } = require('./requestMeta');

const changelogLimit = 1024 * 1024;
const replacements = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function summarize(release) {
  const { id, codename, channel, createdAt, serials, payload } = release;
  const { filename, incremental, version, datetime } = payload;
  return { id, codename, channel, createdAt, serials, filename, incremental, version, datetime };
}

function audit(req, user, action, release) {
  return appendAdminLog({
    action,
    username: user.username,
    releaseId: release.id,
    codename: release.codename,
    channel: release.channel,
    serialCount: release.serials.length,
    ...extractRequestMeta(req)
  }).catch((err) => console.error('Unable to log targeted release action', err));
}

async function receiveUpload(req, tempFile) {
  const form = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: {
    files: 1,
    fields: 1,
    fieldSize: changelogLimit
  } });
  let uploaded;
  let filename;
  let changelog;
  let error;

  form.on('file', (field, file, info) => {
    if (field !== 'firmware' || !/\.zip$/i.test(info.filename || '') || /[\u0000-\u001f\u007f]/.test(info.filename)) {
      file.resume();
      error = 'Select one firmware ZIP';
      return;
    }
    filename = info.filename;
    uploaded = saveStreamToFile(file, tempFile).catch((err) => {
      error = err.code === 'ENOSPC' ? 'Insufficient space for the firmware ZIP' : 'Could not save the firmware ZIP';
      form.destroy(new Error(error));
    });
  });
  form.on('field', (field, value, info) => {
    if (field !== 'changelog' || info.valueTruncated) {
      error = 'Provide one changelog under 1 MiB';
      return;
    }
    changelog = value.trim();
  });
  form.on('filesLimit', () => { error = 'Select one firmware ZIP'; });
  form.on('fieldsLimit', () => { error = 'Provide one changelog'; });

  const abort = () => form.destroy(new Error('Upload interrupted'));
  req.once('aborted', abort);
  const complete = finished(form);
  req.pipe(form);
  try {
    await complete;
  } finally {
    req.off('aborted', abort);
    req.unpipe(form);
    // Let any in-flight writes settle before the caller cleans up the temporary file.
    await uploaded;
  }
  if (error || !uploaded || !changelog) throw new Error(error || 'Firmware ZIP and changelog are required');
  return { filename, changelog, ...await uploaded };
}

function buildRelease({ props, metadata }, upload, id) {
  const codename = props['ro.product.system.device'];
  const channel = props['ro.dariaos.build_type']?.toLowerCase();
  const incremental = props['ro.system.build.version.incremental'];
  const sdk = props['ro.system.build.version.sdk'];
  const version = props['ro.dariaos.version'];
  const timestamp = Number(props['ro.system.build.date.utc']);
  if (!codename || !channel || !incremental || !/^\d+$/.test(sdk || '') || !version ||
      !Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new Error('The system build.prop is missing release metadata');
  }
  if ((metadata['pre-device'] && !metadata['pre-device'].split('|').includes(codename)) ||
      (metadata['post-build-incremental'] && metadata['post-build-incremental'] !== incremental)) {
    throw new Error('OTA metadata does not match the system build.prop');
  }
  const changes = upload.changelog.replace(/[&<>]/g, (char) => replacements[char]).replace(/\r?\n/g, '<br>');
  const createdAt = Date.now();
  return {
    id,
    codename,
    channel,
    createdAt,
    serials: [],
    payload: {
      id,
      incremental,
      api_level: sdk,
      url: `/download/targeted/${id}`,
      datetime: timestamp,
      md5sum: upload.md5,
      changes: Buffer.from(`<p>${changes}</p>`).toString('base64'),
      channel,
      filename: upload.filename,
      romtype: channel,
      timestamp: Math.floor(createdAt / 1000),
      version,
      size: upload.size
    }
  };
}

async function listReleases(req, res) {
  if (!await requireAuth(req, res, 'maintainer')) return;
  const releases = await store.list();
  sendJson(res, 200, { releases: releases.map(summarize) });
}

async function uploadRelease(req, res) {
  const auth = await requireAuth(req, res, 'maintainer');
  if (!auth) return;

  const id = randomUUID();
  const tempFile = path.join(config.paths.uploads, 'tmp', `${id}.zip`);
  const destination = path.join(config.paths.uploads, 'targeted', `${id}.zip`);
  try {
    let release;
    try {
      const upload = await receiveUpload(req, tempFile);
      release = buildRelease(await inspectOtaPackage(tempFile), upload, id);
    } catch (err) {
      if (!req.aborted) sendJson(res, 400, { error: err.message });
      return;
    }
    await fs.rename(tempFile, destination);
    try {
      await store.add(release);
    } catch (err) {
      await fs.rm(destination, { force: true });
      throw err;
    }
    await audit(req, auth.user, 'upload-targeted-release', release);
    sendJson(res, 201, { release: summarize(release) });
  } finally {
    await fs.rm(tempFile, { force: true });
  }
}

function isSerialList(list) {
  return Array.isArray(list) && list.every((serial) => typeof serial === 'string' && /^[^\s,\/\x00-\x1f\x7f]+$/.test(serial.trim()));
}

async function updateSerials(req, res) {
  const auth = await requireAuth(req, res, 'maintainer');
  if (!auth) return;
  const { add = [], remove = [] } = req.body || {};
  if (!isSerialList(add) || !isSerialList(remove) || (!add.length && !remove.length)) {
    sendJson(res, 400, { error: 'Provide serial numbers to add or remove' });
    return;
  }

  const result = await store.changeSerials(req.params.id, add.map((serial) => serial.trim()), remove.map((serial) => serial.trim()));
  if (result.conflict) {
    sendJson(res, 409, { error: `Serial ${result.conflict} is already assigned to another targeted release` });
    return;
  }
  if (!result.release) {
    sendJson(res, 404, { error: 'Targeted release not found' });
    return;
  }
  await audit(req, auth.user, 'update-targeted-release-serials', result.release);
  sendJson(res, 200, { release: summarize(result.release) });
}

module.exports = { listReleases, uploadRelease, updateSerials };

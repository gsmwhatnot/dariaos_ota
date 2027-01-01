const path = require('path');
const fs = require('fs/promises');
const config = require('../config');
const { readJson, writeJson } = require('../utils/jsonFile');

const file = path.join(config.paths.data, 'targeted-releases.json');
let writes = Promise.resolve();

function list() {
  return readJson(file, []);
}

function mutate(change) {
  const pending = writes.then(async () => {
    const releases = await list();
    const result = change(releases);
    if (result.release) {
      const tempFile = `${file}.tmp`;
      await writeJson(tempFile, releases);
      await fs.rename(tempFile, file);
    }
    return result;
  });
  writes = pending.catch(() => {});
  return pending;
}

function add(release) {
  return mutate((releases) => {
    releases.unshift(release);
    return { release };
  });
}

function changeSerials(id, addSerials, removeSerials) {
  return mutate((releases) => {
    const release = releases.find((entry) => entry.id === id);
    if (!release) return {};

    const conflicts = releases.filter((entry) => entry.id !== id).flatMap((entry) => entry.serials);
    const assigned = new Set(conflicts);
    const conflict = addSerials.find((serial) => assigned.has(serial));
    if (conflict) return { conflict };

    const removed = new Set(removeSerials);
    release.serials = [...new Set([...release.serials, ...addSerials])].filter((serial) => !removed.has(serial));
    return { release };
  });
}

async function findForDevice(codename, serial) {
  if (!serial) return undefined;
  const releases = await list();
  return releases.find((release) => release.codename === codename && release.serials.includes(serial));
}

async function get(id) {
  const releases = await list();
  return releases.find((release) => release.id === id);
}

module.exports = { list, add, changeSerials, findForDevice, get };

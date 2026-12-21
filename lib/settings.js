'use strict';
// User settings (tracked widgets, per-tab filters, the Images toggle), kept in a JSON file.
// They used to live in the browser's localStorage, which is tied to the exact address:
// opening localhost instead of 127.0.0.1, or another --port, showed none of them.
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 256 * 1024;

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// Every setting the page may save, and the check its value must pass
const SCHEMA = {
  widgets: v => Array.isArray(v) && v.every(w => isObject(w) && typeof w.un === 'string'),
  filters: v => isObject(v) && Object.values(v).every(isObject),
  images: v => typeof v === 'boolean',
};

class SettingsError extends Error {}

class Settings {
  constructor(file) {
    this.file = file;
    this.data = read(file);
  }

  all() {
    return this.data;
  }

  // Merges the given keys into the saved settings and writes the file
  update(patch) {
    if (!isObject(patch)) throw new SettingsError('expected a JSON object');
    for (const [k, v] of Object.entries(patch)) {
      if (!Object.prototype.hasOwnProperty.call(SCHEMA, k)) throw new SettingsError(`unknown setting: ${k}`);
      if (!SCHEMA[k](v)) throw new SettingsError(`invalid value for ${k}`);
    }
    const next = { ...this.data, ...patch };
    const text = JSON.stringify(next, null, 2);
    if (Buffer.byteLength(text) > MAX_BYTES) throw new SettingsError('settings too large');
    writeAtomic(this.file, text);
    this.data = next;
    return next;
  }
}

function read(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  try {
    const data = JSON.parse(text);
    if (isObject(data)) return data;
  } catch {}
  // Keep the damaged file for the user to look at instead of overwriting it on the next save
  const backup = file.replace(/\.json$/, '') + `.corrupt-${Date.now()}.json`;
  try { fs.renameSync(file, backup); } catch {}
  console.warn(`${path.basename(file)} could not be read; moved it to ${backup} and started with default settings`);
  return {};
}

// Write a temporary file and rename it over the real one, so a crash mid-write never leaves half a file
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Windows refuses the rename while another program (often antivirus) has the file open
    fs.rmSync(tmp, { force: true });
    if (e.code !== 'EPERM' && e.code !== 'EBUSY' && e.code !== 'EACCES') throw e;
    fs.writeFileSync(file, text);
  }
}

module.exports = { Settings, SettingsError };

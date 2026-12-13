import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { InputError } from './config.mjs';

const FORMAT = 'bbstreamer-bambuboard';
const MAX_FILE = 512 * 1024;
const MAX_TOTAL = 4 * 1024 * 1024;
const MAX_SCENES = 100;
const sceneName = name => name.endsWith('.json') && name.length > 5 && name.length <= 69 &&
  /^[a-zA-Z0-9_. -]+$/.test(name.slice(0, -5));

function filePath(data, name) {
  if (['active-scene.json', 'config.json'].includes(name)) return join(data, name);
  if (name.startsWith('scenes/') && sceneName(name.slice(7))) return join(data, name);
  throw new InputError('The backup contains an unsupported file name.');
}

function validateDocument(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError(`${name} is not a BambuBoard JSON document.`);
  }
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > MAX_FILE) throw new InputError(`${name} is too large.`);
  return text;
}

export function validateBoardBackup(backup) {
  if (!backup || typeof backup !== 'object' || Array.isArray(backup) ||
      backup.format !== FORMAT || backup.version !== 1 ||
      !['appearance', 'full'].includes(backup.scope) ||
      !backup.files || typeof backup.files !== 'object' || Array.isArray(backup.files)) {
    throw new InputError('Choose a BBStreamer BambuBoard backup file.');
  }
  const files = Object.entries(backup.files);
  if ((backup.scope === 'appearance' && !files.some(([name]) => name === 'active-scene.json')) ||
      (backup.scope === 'full') !== files.some(([name]) => name === 'config.json') ||
      files.filter(([name]) => name.startsWith('scenes/')).length > MAX_SCENES) {
    throw new InputError('The BambuBoard backup is incomplete or contains too many scenes.');
  }
  let bytes = 0;
  const documents = new Map();
  for (const [name, value] of files) {
    filePath('', name);
    const text = validateDocument(value, name);
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_TOTAL) throw new InputError('The BambuBoard backup is too large.');
    documents.set(name, text);
  }
  return documents;
}

export async function exportBoardBackup(data, scope) {
  if (!['appearance', 'full'].includes(scope)) throw new InputError('Choose a backup type.');
  const names = ['active-scene.json'];
  if (scope === 'full') names.push('config.json');
  try {
    for (const entry of await readdir(join(data, 'scenes'), { withFileTypes: true })) {
      if (entry.isFile() && sceneName(entry.name)) names.push(`scenes/${entry.name}`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const files = Object.create(null);
  let bytes = 0;
  for (const name of names) {
    const path = filePath(data, name);
    try {
      if (!(await lstat(path)).isFile()) throw new InputError(`${name} is not a regular file.`);
      const text = await readFile(path, 'utf8');
      if (Buffer.byteLength(text) > MAX_FILE) throw new InputError(`${name} is too large.`);
      files[name] = JSON.parse(text);
      bytes += Buffer.byteLength(text);
      if (bytes > MAX_TOTAL) throw new InputError('The BambuBoard backup is too large.');
    } catch (error) {
      if (error.code === 'ENOENT' && name === 'active-scene.json' && scope === 'full') continue;
      if (error.code === 'ENOENT' && name === 'active-scene.json') {
        throw new InputError('Publish a BambuBoard scene before backing up its appearance.');
      }
      if (error.code === 'ENOENT' && name === 'config.json') {
        throw new InputError('Complete BambuBoard Setup before making a full backup.');
      }
      if (error instanceof SyntaxError) throw new InputError(`${name} is not valid JSON.`);
      throw error;
    }
  }
  const backup = { format: FORMAT, version: 1, scope, createdAt: new Date().toISOString(), files };
  validateBoardBackup(backup);
  return backup;
}

async function replaceFile(path, text) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function restoreBoardBackup(data, backup) {
  const documents = validateBoardBackup(backup);
  const originals = new Map();
  for (const name of documents.keys()) {
    const path = filePath(data, name);
    try {
      if (!(await lstat(path)).isFile()) throw new InputError(`${name} is not a regular file.`);
      originals.set(name, await readFile(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      originals.set(name, null);
    }
  }
  const written = [];
  try {
    for (const [name, text] of documents) {
      await replaceFile(filePath(data, name), text);
      written.push(name);
    }
  } catch (error) {
    for (const name of written.reverse()) {
      const path = filePath(data, name);
      const original = originals.get(name);
      if (original === null) await rm(path, { force: true });
      else await replaceFile(path, original);
    }
    throw error;
  }
  return { scope: backup.scope, scenes: [...documents.keys()].filter(name => name.startsWith('scenes/')).length };
}

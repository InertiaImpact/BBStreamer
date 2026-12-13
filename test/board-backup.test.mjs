import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportBoardBackup, restoreBoardBackup, validateBoardBackup } from '../src/board-backup.mjs';

test('appearance backup restores published and saved scenes without printer credentials', async () => {
  const data = await mkdtemp(join(tmpdir(), 'bbstreamer-board-'));
  try {
    await mkdir(join(data, 'scenes'));
    await writeFile(join(data, 'active-scene.json'), JSON.stringify({ slug: 'H2C Streaming', scene: { widgets: [] } }));
    await writeFile(join(data, 'scenes', 'H2C Streaming.json'), JSON.stringify({ widgets: [{ theme: 'semi-transparent' }] }));
    await writeFile(join(data, 'config.json'), JSON.stringify({ printer: { accessCode: 'private-code' } }));
    const backup = await exportBoardBackup(data, 'appearance');
    assert.equal(backup.files['config.json'], undefined);
    await writeFile(join(data, 'active-scene.json'), '{}');
    await restoreBoardBackup(data, backup);
    assert.equal(JSON.parse(await readFile(join(data, 'active-scene.json'), 'utf8')).slug, 'H2C Streaming');
    assert.equal(JSON.parse(await readFile(join(data, 'config.json'), 'utf8')).printer.accessCode, 'private-code');
    const full = await exportBoardBackup(data, 'full');
    assert.equal(full.files['config.json'].printer.accessCode, 'private-code');
    await writeFile(join(data, 'config.json'), '{}');
    await restoreBoardBackup(data, full);
    assert.equal(JSON.parse(await readFile(join(data, 'config.json'), 'utf8')).printer.accessCode, 'private-code');
  } finally { await rm(data, { recursive: true, force: true }); }
});

test('restore rejects unsupported paths and incomplete backups', () => {
  const base = { format: 'bbstreamer-bambuboard', version: 1, scope: 'appearance', files: { 'active-scene.json': {} } };
  assert.equal(validateBoardBackup(base).size, 1);
  assert.throws(() => validateBoardBackup({ ...base, files: { ...base.files, 'scenes/../outside.json': {} } }), /unsupported file name/);
  assert.throws(() => validateBoardBackup({ ...base, scope: 'full' }), /incomplete/);
});

test('full backup can preserve printer setup before the first scene is published', async () => {
  const data = await mkdtemp(join(tmpdir(), 'bbstreamer-board-'));
  try {
    await writeFile(join(data, 'config.json'), JSON.stringify({ printer: { name: 'H2C' } }));
    const backup = await exportBoardBackup(data, 'full');
    assert.deepEqual(Object.keys(backup.files), ['config.json']);
    await restoreBoardBackup(data, backup);
  } finally { await rm(data, { recursive: true, force: true }); }
});

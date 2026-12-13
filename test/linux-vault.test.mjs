import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { linuxVault } from '../src/linux-vault.mjs';
import { Store } from '../src/store.mjs';

test('Linux store reopens with its credential and rejects tampering and unsafe keys',
  { skip: process.platform !== 'linux' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'bbstreamer-vault-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'vault.key');
    writeFileSync(path, randomBytes(32), { mode: 0o600 });
    const credentials = { discordToken: 'fixture-secret' };
    const store = new Store(dir, linuxVault(dir));
    store.saveSettings(null, credentials);
    const blob = store.get('vault');
    store.close();
    assert.ok(!blob.includes(credentials.discordToken));
    const reopened = new Store(dir, linuxVault(dir));
    assert.deepEqual(reopened.credentials, credentials);
    reopened.close();
    assert.throws(() => linuxVault(dir).unseal(blob.slice(0, -4)));
    writeFileSync(path, randomBytes(32));
    assert.throws(() => linuxVault(dir).unseal(blob));
    chmodSync(path, 0o644);
    assert.throws(() => linuxVault(dir), /private/);
  });

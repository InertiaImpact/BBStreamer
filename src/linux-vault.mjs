import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export function linuxVault(directory = process.env.CREDENTIALS_DIRECTORY) {
  if (!directory) throw new Error('Start BBStreamer with its systemd vault credential.');
  const path = join(directory, 'vault.key');
  const info = statSync(path);
  if (!info.isFile() || info.size !== 32 || (info.mode & 0o077)) {
    throw new Error('vault.key must be a private 32-byte file.');
  }
  const key = readFileSync(path);
  return {
    seal(data) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
      return 'v1:' + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64');
    },
    unseal(blob) {
      if (!blob.startsWith('v1:')) throw new Error('Expected a Linux vault. Reconnect accounts on Linux.');
      const bytes = Buffer.from(blob.slice(3), 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      const data = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
      return JSON.parse(data.toString('utf8'));
    },
  };
}

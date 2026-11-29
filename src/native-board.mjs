import { spawn } from 'node:child_process';
import { readFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const project = fileURLToPath(new URL('../', import.meta.url));

export class NativeBoard {
  constructor(log) {
    this.log = log;
    this.stopped = false;
  }

  async start() {
    let settings;
    const runtime = process.env.BBSTREAMER_RUNTIME_DIR || join(project, '.runtime');
    try {
      settings = JSON.parse(await readFile(join(runtime, 'native-board.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (!Number.isInteger(settings.port) || settings.port < 1024 || settings.port > 65535) {
      throw new Error('The native overlay port is invalid.');
    }
    this.port = settings.port;
    this.folder = process.env.BBSTREAMER_BOARD_DIR || resolve(runtime, 'bambuboard');
    this.data = resolve(runtime, 'h2c');
    await access(join(this.folder, 'src', 'server.js'));
    await access(join(this.data, 'active-scene.json'));
    await this.launch();
  }

  async launch() {
    if (this.stopped) return;
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/api/status`, { signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
      if (response.ok) {
        this.timer = setTimeout(() => { void this.launch(); }, 10000);
        return;
      }
    } catch { /* The port is not serving BambuBoard yet. */ }
    if (this.stopped) return;
    const child = spawn(process.env.BBSTREAMER_NODE_BIN || process.execPath, [
      '--require', join(project, 'windows', 'loopback.cjs'), join(this.folder, 'src', 'server.js'),
    ], {
      cwd: this.folder,
      env: { ...process.env, PORT: String(this.port), BAMBUBOARD_DATA_DIR: this.data,
        FFMPEG_BIN: process.env.BBSTREAMER_FFMPEG_BIN || process.env.FFMPEG_BIN || 'ffmpeg' },
      stdio: 'ignore', windowsHide: true,
    });
    this.child = child;
    child.on('error', () => this.log('Native overlay could not start.'));
    child.once('exit', () => {
      if (this.child === child) this.child = null;
      if (!this.stopped) {
        this.log('Native overlay stopped. Retrying.');
        this.timer = setTimeout(() => { void this.launch(); }, 5000);
      }
    });
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.timer);
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    child.kill();
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)]);
  }
}

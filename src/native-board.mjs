import { spawn } from 'node:child_process';
import { readFile, access, cp, mkdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { installOverlayTheme } from './overlay-theme.mjs';
import { installTitleWidget } from './project-title.mjs';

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
    // A fresh Linux install needs BambuBoard's setup wizard before its first scene.
    if (process.platform === 'win32') await access(join(this.data, 'active-scene.json'));
    else await mkdir(this.data, { recursive: true });
    const widgets = join(project, 'widgets');
    try {
      await access(widgets);
      await mkdir(join(this.folder, 'public', 'widgets'), { recursive: true });
      await cp(widgets, join(this.folder, 'public', 'widgets'), { recursive: true, force: true });
      await installTitleWidget(this.folder).catch(() => this.log('Project name widget unavailable.'));
      await installOverlayTheme(this.folder).catch(() => this.log('Semi-transparent overlay theme unavailable.'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.log('Additional overlay widgets are not available.');
    }
    await this.launch();
    this.previewTimer = setInterval(() => void this.checkPreview(), 15000);
    this.previewTimer.unref();
  }

  async syncPrinter(printers, credentials) {
    if (!this.port) return;
    const matches = Object.entries(printers).filter(([, printer]) => {
      try {
        const url = new URL(printer.overlay);
        return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && Number(url.port) === this.port;
      } catch { return false; }
    });
    if (matches.length !== 1) return;
    const [id, printer] = matches[0];
    const accessCode = credentials.printers?.[id];
    if (!printer.host || !printer.serial || !accessCode) return;
    const base = `http://127.0.0.1:${this.port}`;
    const [settingsResponse, secretResponse] = await Promise.all([
      fetch(`${base}/api/settings`, { signal: AbortSignal.timeout(4000) }),
      fetch(`${base}/api/printer-credentials`, { signal: AbortSignal.timeout(4000) }),
    ]);
    if (!settingsResponse.ok || !secretResponse.ok) throw new Error('BambuBoard settings are unavailable.');
    const settings = await settingsResponse.json();
    const saved = await secretResponse.json();
    const desired = { name: printer.name, url: printer.host, port: String(printer.port), serialNumber: printer.serial, accessCode };
    if (Object.entries(desired).every(([key, value]) => (key === 'accessCode' ? saved.accessCode : settings.printer?.[key]) === value)) return;
    const response = await fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ printer: desired }), signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('BambuBoard could not save the printer settings.');
    this.log(`BambuBoard printer settings synchronized · ${printer.name}`);
  }

  async checkPreview() {
    if (this.stopped || this.checkingPreview || this.previewWorker || Date.now() < (this.previewRetryAt || 0)) return;
    this.checkingPreview = true;
    try {
      const file = join(this.data, 'gcode-diagnostics.json');
      const { mtimeMs } = await stat(file);
      if (mtimeMs === this.previewReport) return;
      const report = JSON.parse(await readFile(file, 'utf8'));
      this.previewReport = mtimeMs;
      if (report.error?.code !== 'ARCHIVE_LIMIT' || !report.job) return;
      const { print } = JSON.parse(await readFile(join(this.data, 'data.json'), 'utf8'));
      if (!print?._bb_job_id || print.subtask_name !== report.job.name ||
          ['IDLE','FINISH','FAILED'].includes(print.gcode_state)) return;
      if (this.previewJob === print._bb_job_id || this.stopped) return;
      this.previewJob = print._bb_job_id;
      const child = spawn(process.env.BBSTREAMER_NODE_BIN || process.execPath,
        [join(project, 'src', 'wall-preview.mjs'), this.folder, this.data],
        { stdio: 'ignore', windowsHide: true });
      this.previewWorker = child;
      child.on('error', () => this.log('Could not start the exterior wall preview.'));
      child.once('close', code => {
        this.previewWorker = null;
        if (code !== 0) { this.previewJob = null; this.previewRetryAt = Date.now() + 120000; }
        if (!this.stopped) this.log(code === 0 ? 'Exterior wall preview ready.' : 'Exterior wall preview unavailable.');
      });
    } catch (error) {
      if (error.code !== 'ENOENT') this.log('Could not check the overlay preview diagnostics.');
    } finally { this.checkingPreview = false; }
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
      if (this.child !== child) return;
      this.child = null;
      if (!this.stopped) {
        this.log('Native overlay stopped. Retrying.');
        this.timer = setTimeout(() => { void this.launch(); }, 5000);
      }
    });
  }

  async restart() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    const child = this.child;
    if (child && child.exitCode === null) {
      this.child = null;
      child.kill();
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)]);
    }
    await this.launch();
  }

  async close() {
    this.stopped = true;
    clearInterval(this.previewTimer);
    this.previewWorker?.kill();
    clearTimeout(this.timer);
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    child.kill();
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)]);
  }
}

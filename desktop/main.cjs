const { app, BrowserWindow, Tray, Menu, dialog, shell, nativeImage } = require('electron');
const { spawn } = require('node:child_process');
const { cp, mkdir, readFile, rename, access } = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const base = 'http://127.0.0.1:8085';
const data = join(process.env.LOCALAPPDATA, 'BBStreamer');
const runtime = join(data, 'overlay-runtime');
const legacy = join(process.env.USERPROFILE, 'OneDrive', 'Documents', 'GitHub', 'BBStreamer', '.runtime');
let window, tray, controller, quitting = false, restartTimer;

async function migrateOverlay() {
  try { await access(join(runtime, 'native-board.json')); return; } catch {}
  let settings;
  try { settings = JSON.parse(await readFile(join(legacy, 'native-board.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!Number.isInteger(settings.port)) throw new Error('The existing overlay settings could not be migrated.');
  await mkdir(runtime, { recursive: true });
  // Copy the manifest last. An interrupted migration can be safely retried.
  await cp(join(legacy, 'h2c'), join(runtime, 'h2c'), { recursive: true, force: false, errorOnExist: false });
  await access(join(runtime, 'h2c', 'active-scene.json'));
  const temp = join(runtime, 'native-board.json.tmp');
  await require('node:fs/promises').writeFile(temp, JSON.stringify(settings));
  await rename(temp, join(runtime, 'native-board.json'));
}

async function status() {
  try {
    const response = await fetch(base + '/api/config', { signal: AbortSignal.timeout(1500) });
    const result = await response.json();
    return response.ok && result.application === 'BBStreamer' ? result : null;
  } catch { return null; }
}

async function startController() {
  if (quitting || await status()) return;
  const assets = process.resourcesPath;
  const child = spawn(join(assets, 'runtime', 'node.exe'), [join(assets, 'controller', 'src', 'main.mjs'), '--data-dir', data], {
    cwd: join(assets, 'controller'), windowsHide: true, stdio: 'ignore',
    env: { ...process.env, BBSTREAMER_RUNTIME_DIR: runtime,
      BBSTREAMER_BOARD_DIR: join(assets, 'bambuboard'),
      BBSTREAMER_NODE_BIN: join(assets, 'runtime', 'node.exe'),
      BBSTREAMER_FFMPEG_BIN: join(assets, 'runtime', 'ffmpeg.exe'),
      BBSTREAMER_BROWSER_BIN: join(assets, 'browser', 'chrome.exe'), BBSTREAMER_EXTERNAL_AUTH: '1' },
  });
  controller = child;
  child.on('error', error => dialog.showErrorBox('BBStreamer could not start', error.message));
  child.once('exit', () => {
    if (controller === child) controller = null;
    if (!quitting) restartTimer = setTimeout(() => { void startController(); }, 5000);
  });
}

function openWindow() {
  if (window) { window.show(); window.focus(); return; }
  window = new BrowserWindow({ width: 1200, height: 850, minWidth: 650, minHeight: 550,
    title: 'BBStreamer', webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
  window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });
  window.on('closed', () => { window = null; });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  void window.loadURL(base);
}

async function quitApp() {
  try {
    const state = await fetch(base + '/api/state').then(r => r.json());
    if (state.streamCount && dialog.showMessageBoxSync({ type: 'question', buttons: ['Keep running', 'Quit'],
      defaultId: 0, cancelId: 0, message: 'A stream is active. Quit BBStreamer and stop the stream?' }) !== 1) return;
    const config = await status();
    if (config) await fetch(base + '/api/shutdown', { method: 'POST',
      headers: { Origin: base, 'X-BB-CSRF': config.csrf, 'Content-Type': 'application/json' }, body: '{}' });
  } catch {}
  quitting = true;
  clearTimeout(restartTimer);
  if (controller) await Promise.race([new Promise(resolve => controller.once('exit', resolve)), sleep(5000)]);
  app.quit();
}

function updateMenu() {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open dashboard', click: openWindow },
    { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin,
      click: item => { app.setLoginItemSettings({ openAtLogin: item.checked }); updateMenu(); } },
    { type: 'separator' }, { label: 'Quit BBStreamer', click: () => { void quitApp(); } },
  ]));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', openWindow);
  app.whenReady().then(async () => {
    try {
      await migrateOverlay();
      await startController();
      for (let attempt = 0; attempt < 40 && !(await status()); attempt++) await sleep(250);
      if (!(await status())) throw new Error('The local controller did not start. Check the BBStreamer log.');
      tray = new Tray(nativeImage.createFromPath(join(process.resourcesPath, 'app-icon.ico')));
      tray.setToolTip('BBStreamer');
      tray.on('double-click', openWindow);
      updateMenu();
      if (!app.getLoginItemSettings().wasOpenedAtLogin) openWindow();
    } catch (error) { dialog.showErrorBox('BBStreamer', error.message); quitting = true; app.quit(); }
  });
  app.on('window-all-closed', () => {});
}

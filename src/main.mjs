import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { networkInterfaces } from 'node:os';
import { createWriteStream, existsSync, renameSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError, parseConfig } from './config.mjs';
import { Controller } from './controller.mjs';
import { Discord, GoogleLogin, ServiceError, YouTube, oauthClient } from './integrations.mjs';
import { lanBinding } from './lan.mjs';
import { lowerPriority, trustBundle } from './media.mjs';
import { Store } from './store.mjs';
import { linuxVault } from './linux-vault.mjs';
import { NativeBoard } from './native-board.mjs';
import { projectTitle } from './project-title.mjs';
import { exportBoardBackup, restoreBoardBackup } from './board-backup.mjs';
import { startSystemdWatchdog } from './systemd-watchdog.mjs';

const argument = name => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};

function openBrowser(url) {
  if (process.platform === 'linux') {
    throw new InputError('Open the dashboard through an SSH tunnel to use your local browser.');
  }
  const opener = spawn('explorer.exe', [url], { stdio: 'ignore', windowsHide: false });
  opener.on('error', () => {});
  opener.unref();
}

function overlayAddress(printers, id, action) {
  if (typeof id !== 'string' || !Object.hasOwn(printers, id)) throw new InputError('This printer is no longer in Settings.');
  const overlay = printers[id].overlay;
  if (!overlay) throw new InputError('Enter the printer’s BambuBoard /live URL in Settings.');
  return new URL(action === 'configure' ? '/scene-editor' : overlay, overlay);
}

async function checkOverlay(address) {
  let response;
  try {
    response = await fetch(address, { redirect: 'manual', signal: AbortSignal.timeout(4000) });
    await response.body?.cancel();
  } catch {
    throw new InputError(`BambuBoard is unreachable at ${address.origin}. Start its BambuBoard instance and try again.`);
  }
  if (response.status >= 400) throw new InputError(`BambuBoard returned HTTP ${response.status} for ${address.pathname}. Check its setup and try again.`);
}

const isLoopback = address => ['localhost', '[::1]'].includes(address.hostname) || /^127\./.test(address.hostname);

async function readBody(request, limit = 256 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new InputError('The settings request is too large.');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new InputError('The settings request is invalid.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('The settings request is invalid.');
  return body;
}

async function main() {
  const linux = process.platform === 'linux';
  if (!linux && process.platform !== 'win32') throw new Error('BBStreamer requires Windows or Linux.');
  if (linux) process.umask(0o077);
  const stopWatchdog = startSystemdWatchdog();
  const directory = resolve(argument('--data-dir') ||
    (linux ? '/var/lib/bbstreamer' : join(process.env.LOCALAPPDATA, 'BBStreamer')));
  const port = Number(argument('--port') ?? 8085);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Choose a local port from 1024 to 65535.');
  const origin = `http://127.0.0.1:${port}`;
  const lanOption = argument('--lan-address');
  if (process.argv.includes('--lan-address') && (!lanOption || lanOption.startsWith('--'))) {
    throw new Error('Enter a private IPv4 address or off after --lan-address.');
  }
  const logFile = join(directory, 'bbstreamer.log');
  const store = new Store(directory, linux ? linuxVault() : undefined);
  if (existsSync(logFile) && statSync(logFile).size > 1024 * 1024) {
    renameSync(logFile, join(directory, 'bbstreamer.previous.log'));
  }
  const log = createWriteStream(logFile, { flags: 'a' });
  log.on('error', () => console.error('BBStreamer could not write its local log.'));
  let controller, server, lanServer, boardLanServer, nativeBoard, close;
  try {
    const caFile = await trustBundle(directory);
    const login = new GoogleLogin(store);
    const youtube = new YouTube(login);
    const discord = new Discord(store);
    controller = new Controller({ store, youtube, discord, caFile });
    const statusLog = controller.log.bind(controller);
    controller.log = (message, link) => {
      statusLog(message, link);
      if (!log.destroyed) log.write(`${new Date().toISOString()} ${message.replace(/[\r\n]/g, ' ')}\n`);
    };
    nativeBoard = new NativeBoard(controller.log);
    controller.resolveTitle = job => projectTitle(nativeBoard, controller.config.printers[job.printer],
      store.credentials.printers?.[job.printer], job);
    await nativeBoard.start();
    const syncBoardPrinter = async () => {
      try { await nativeBoard.syncPrinter(controller.config.printers, store.credentials); }
      catch { controller.log('BambuBoard printer settings could not be synchronized. Save Settings to retry.'); }
    };
    // The managed server starts asynchronously; retry once it has had time to listen.
    const boardSyncTimer = setTimeout(() => { void syncBoardPrinter(); }, 5000);
    boardSyncTimer.unref();
    const csrf = randomBytes(32).toString('base64url');
    let configRevision = 0;
    const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
    const assets = new Map(await Promise.all([
      ['/', 'index.html', 'text/html; charset=utf-8'],
      ['/app.css', 'app.css', 'text/css; charset=utf-8'],
      ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
    ].map(async ([path, file, type]) => [path, { type, data: await readFile(join(publicDir, file)) }])));

    const makeServer = (binding, dashboardOrigin) => createServer(
      { requestTimeout: 20000, headersTimeout: 10000 }, (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      response.setHeader('X-Frame-Options', 'DENY');
      response.setHeader('Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://accounts.google.com");
      const send = (status, data) => {
        if (response.destroyed || response.writableEnded) return;
        response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify(data));
      };
      void (async () => {
        if (request.headers.host !== new URL(dashboardOrigin).host ||
            (binding && !binding.includes(request.socket.remoteAddress))) {
          send(403, { error: 'Open BBStreamer at its configured address.' });
          return;
        }
        const url = new URL(request.url, dashboardOrigin);
        if (url.origin !== dashboardOrigin) {
          send(403, { error: 'Invalid local request.' });
          return;
        }
        const path = url.pathname;
        if (request.method === 'GET' && assets.has(path)) {
          const { data, type } = assets.get(path);
          response.writeHead(200, { 'Content-Type': type });
          response.end(data);
          return;
        }
        if (request.method === 'GET' && path === '/oauth/callback') {
          if (binding) {
            send(403, { error: 'Finish Google sign-in in the browser on the BBStreamer PC.' });
            return;
          }
          try {
            const channel = await login.finish(url.searchParams);
            controller.log(`YouTube connected · ${channel.name}`);
            controller.applyConfig(controller.config);
            response.writeHead(303, { Location: '/?youtube=connected' }).end();
          } catch (error) {
            controller.log(`YouTube · ${error.message}`);
            response.writeHead(303, { Location: '/?youtube=failed' }).end();
          }
          return;
        }
        if (request.method === 'GET' && path === '/api/state') {
          send(200, controller.snapshot());
          return;
        }
        if (request.method === 'GET' && path === '/api/config') {
          send(200, {
            application: 'BBStreamer', config: controller.config, csrf, signInOnHost: Boolean(binding), remoteBoard: Boolean(binding && linux && nativeBoard.port), revision: configRevision,
            saved: {
              printers: Object.fromEntries(Object.keys(controller.config.printers).map(id => [id, Boolean(store.credentials.printers?.[id])])),
              discord: Boolean(store.credentials.discordToken), google: Boolean(store.credentials.google),
            },
          });
          return;
        }
        if (request.method === 'GET' && path === '/api/overlay') {
          const address = overlayAddress(controller.config.printers, url.searchParams.get('printer'), url.searchParams.get('action'));
          if (binding && isLoopback(address)) {
            if (!linux || Number(address.port) !== nativeBoard.port) throw new InputError('This overlay is only available on the BBStreamer host.');
            address.hostname = binding.address;
            response.writeHead(303, { Location: address.href }).end();
            return;
          }
          await checkOverlay(address);
          response.writeHead(303, { Location: address.href }).end();
          return;
        }
        if (request.method !== 'POST' || !path.startsWith('/api/')) {
          send(404, { error: 'Page not found.' });
          return;
        }
        if (request.headers.origin !== dashboardOrigin || request.headers['x-bb-csrf'] !== csrf ||
            !request.headers['content-type']?.startsWith('application/json')) {
          send(403, { error: 'Reload the local page and try again.' });
          return;
        }
        const body = await readBody(request, path === '/api/board/restore' ? 5 * 1024 * 1024 : undefined);
        if (path === '/api/board/backup') {
          if (!nativeBoard.data) throw new InputError('Set up the bundled BambuBoard before making a backup.');
          if (body.scope === 'full' && binding) throw new InputError('Use the local dashboard or SSH tunnel for a backup containing printer credentials.');
          send(200, { backup: await exportBoardBackup(nativeBoard.data, body.scope) });
          return;
        }
        if (path === '/api/board/restore') {
          if (!nativeBoard.data) throw new InputError('Set up the bundled BambuBoard before restoring a backup.');
          if (body.backup?.scope === 'full' && binding) throw new InputError('Use the local dashboard or SSH tunnel to restore printer credentials.');
          if (controller.snapshot().streamCount) throw new InputError('Wait until active streams finish before restoring BambuBoard.');
          const result = await restoreBoardBackup(nativeBoard.data, body.backup);
          if (result.scope === 'full') await nativeBoard.restart();
          controller.log(`BambuBoard ${result.scope} restored · ${result.scenes} saved scenes`);
          send(200, { ok: true, ...result });
          return;
        }
        if (path === '/api/automation') {
          controller.setAutomation(body.mode);
          send(200, { ok: true });
          return;
        }
        if (path === '/api/automation/cancel') {
          controller.cancelQueued(body.id);
          send(200, { ok: true });
          return;
        }
        if (path === '/api/shutdown' && !binding) {
          send(200, { ok: true });
          setImmediate(() => { void close(); });
          return;
        }
        if (path === '/api/config') {
          if (body.revision !== undefined && body.revision !== configRevision) {
            throw new InputError('Settings changed in another window. Reload this page and try again.');
          }
          const previous = controller.config;
          const { config, secrets } = parseConfig({ ...previous, ...body }, store.credentials);
          if (config.automatic && !secrets.google) throw new InputError('Connect YouTube before enabling automatic streaming.');
          if (config.discordChannel && !secrets.discordToken) throw new InputError('Enter a bot token for the Discord channel.');
          if (config.youtubePlaylistId && secrets.google &&
              (config.youtubePlaylistId !== previous.youtubePlaylistId ||
               (config.automatic && !previous.automatic))) {
            await youtube.checkPlaylist(secrets.google.channel.id, config.youtubePlaylistId);
            // Google may have refreshed its token while checking the playlist.
            if (controller.config !== previous || store.credentials.google?.channel.id !== secrets.google.channel.id) {
              throw new InputError('The saved settings changed. Reload and try again.');
            }
            secrets.google = store.credentials.google;
          }
          store.saveSettings(config, secrets);
          controller.applyConfig(config);
          await syncBoardPrinter();
          configRevision++;
          controller.log('Settings saved');
          send(200, { ok: true });
          return;
        }
        if (path === '/api/youtube/connect') {
          const client = body.client ? oauthClient(body.client) : store.credentials.google?.client;
          if (!client) throw new InputError('Choose the Google OAuth Desktop client JSON file.');
          const remoteLinux = binding && linux;
          const url = login.start(client, remoteLinux ? 'http://127.0.0.1:49185/oauth/callback' : origin + '/oauth/callback');
          if (binding && !linux) {
            openBrowser(url);
            send(200, { openedOnHost: true });
          } else {
            send(200, { url, copyCallback: Boolean(remoteLinux) });
          }
          return;
        }
        if (path === '/api/youtube/finish-remote') {
          if (!binding || !linux || typeof body.url !== 'string' || body.url.length > 8192) throw new InputError('Start remote Google sign-in again.');
          let callback;
          try { callback = new URL(body.url); } catch { throw new InputError('Paste the complete address from the browser after Google sign-in.'); }
          if (callback.origin !== 'http://127.0.0.1:49185' || callback.pathname !== '/oauth/callback') throw new InputError('Paste the complete address from the browser after Google sign-in.');
          const channel = await login.finish(callback.searchParams);
          controller.log(`YouTube connected · ${channel.name}`);
          controller.applyConfig(controller.config);
          send(200, { ok: true, channel: channel.name });
          return;
        }
        if (path === '/api/discord/check') {
          const channel = typeof body.channel === 'string' && /^\d{17,20}$/.test(body.channel) ? body.channel : controller.config.discordChannel;
          const token = typeof body.token === 'string' && /^[a-zA-Z0-9._-]{20,300}$/.test(body.token) ? body.token : undefined;
          if (!channel) throw new InputError('Enter a Discord channel ID.');
          send(200, await discord.check(channel, token));
          return;
        }
        if (path === '/api/overlay/configure-on-pc') {
          const address = overlayAddress(controller.config.printers, body.printer, 'configure');
          await checkOverlay(address);
          openBrowser(address.href);
          send(200, { openedOnHost: true });
          return;
        }
        if (path === '/api/preview' && typeof body.printer === 'string' && Object.hasOwn(controller.config.printers, body.printer)) {
          const { image, camera, toolpath } = await controller.preview(body.printer);
          send(200, { image: image.toString('base64'), camera, toolpath });
          return;
        }
        send(404, { error: 'Page not found.' });
      })().catch(error => {
        // Browser/network errors are translated at their source. Never return raw OS/SQL exception details.
        const known = error instanceof InputError || error instanceof ServiceError || error.constructor === Error && !error.code;
        send(known ? 400 : 500, { error: known ? error.message : 'BBStreamer could not finish that request. Check the local log.' });
        if (!known) controller.log('A settings or status request could not be completed.');
      });
    });
    const listen = (listener, address) => new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(port, address, resolve);
    });
    server = makeServer(null, origin);
    await listen(server, '127.0.0.1');
    lowerPriority(process.pid);
    controller.start();
    const lanInterface = linux && process.env.BBSTREAMER_LAN_INTERFACE;
    const interfaceAddress = lanInterface
      ? networkInterfaces()[lanInterface]?.find(entry => entry.family === 'IPv4')?.address
      : undefined;
    const lanAddress = lanOption ?? (lanInterface ? interfaceAddress : store.get('lanAddress'));
    if (lanAddress === 'off') store.set('lanAddress', null);
    else if (lanAddress) {
      try {
        const binding = lanBinding(lanAddress, undefined, process.env.BBSTREAMER_LAN_ALLOWED_CIDRS);
        const lanOrigin = `http://${binding.address}:${port}`;
        lanServer = makeServer(binding, lanOrigin);
        await listen(lanServer, binding.address);
        if (linux && nativeBoard.port) {
          const boardOrigin = `http://${binding.address}:${nativeBoard.port}`;
          boardLanServer = createServer((req, res) => {
            if (!binding.includes(req.socket.remoteAddress) || req.headers.host !== new URL(boardOrigin).host ||
                (req.headers.origin && req.headers.origin !== boardOrigin)) {
              res.writeHead(403).end('Forbidden'); return;
            }
            if (new URL(req.url, boardOrigin).pathname === '/api/printer-credentials') {
              res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"accessCode":""}'); return;
            }
            const headers = { ...req.headers, host: `127.0.0.1:${nativeBoard.port}` };
            if (headers.origin) headers.origin = `http://127.0.0.1:${nativeBoard.port}`;
            const upstreamPath = req.url === '/settings' && req.method === 'GET' ? '/api/settings' : req.url;
            const upstream = httpRequest({ hostname: '127.0.0.1', port: nativeBoard.port, path: upstreamPath, method: req.method, headers }, reply => {
              const out = { ...reply.headers };
              if (out.location) out.location = out.location.replace(`http://127.0.0.1:${nativeBoard.port}`, boardOrigin);
              if (out['access-control-allow-origin']) out['access-control-allow-origin'] = boardOrigin;
              res.writeHead(reply.statusCode, out); reply.pipe(res);
            });
            upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('BambuBoard unavailable'); });
            req.pipe(upstream);
          });
          await new Promise((resolve, reject) => { boardLanServer.once('error', reject); boardLanServer.listen(nativeBoard.port, binding.address, resolve); });
        }
        if (lanOption) store.set('lanAddress', binding.address);
        controller.log(`Wi-Fi dashboard available at ${lanOrigin}`);
      } catch (error) {
        lanServer?.close();
        lanServer = null;
        boardLanServer?.close();
        boardLanServer = null;
        controller.log(`Wi-Fi dashboard · ${error.message}`);
        if (lanOption) console.error(error.message);
      }
    }
    controller.log(`BBStreamer is ready at ${origin}`);
    console.log(`BBStreamer is ready at ${origin}`);
    if (!linux && process.argv.includes('--open')) openBrowser(origin);
    let closing = false;
    close = async () => {
      if (closing) return;
      closing = true;
      stopWatchdog();
      server.close();
      lanServer?.close();
      boardLanServer?.close();
      await controller.close();
      await nativeBoard.close();
      server.closeAllConnections();
      lanServer?.closeAllConnections();
      boardLanServer?.closeAllConnections();
      store.close();
      log.end();
    };
    process.once('SIGINT', () => { void close(); });
    process.once('SIGTERM', () => { void close(); });
  } catch (error) {
    stopWatchdog();
    server?.close();
    lanServer?.close();
    boardLanServer?.close();
    await controller?.close();
    await nativeBoard?.close();
    store.close();
    log.end();
    throw error;
  }
}

main().catch(error => {
  console.error(error.code === 'EADDRINUSE' ? 'The BBStreamer port is already in use. Choose another with --port.' : error.message);
  process.exitCode = 1;
});

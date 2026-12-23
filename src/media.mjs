import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { DirectWatchdog, superviseDirect } from './direct-watchdog.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { constants, setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates } from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { browserBinary, streamProfile } from './config.mjs';

export function lowerPriority(pid) {
  try { setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* standard users may be restricted */ }
}

class BrowserPipe {
  constructor(child) {
    this.child = child;
    this.pending = new Map();
    this.next = 0;
    this.closed = new Promise(resolve => child.once('close', resolve));
    const [input, output] = [child.stdio[3], child.stdio[4]];
    this.input = input;
    let partial = '';
    output.setEncoding('utf8');
    output.on('data', chunk => {
      partial += chunk;
      if (partial.length > 12 * 1024 * 1024) return child.kill();
      let end;
      while ((end = partial.indexOf('\0')) >= 0) {
        const raw = partial.slice(0, end);
        partial = partial.slice(end + 1);
        let message;
        try { message = JSON.parse(raw); } catch { continue; }
        const request = this.pending.get(message.id);
        if (request) request(message.error ? new Error('Chromium rejected a capture command.') : null, message.result);
      }
    });
    const disconnect = () => {
      this.disconnected = true;
      for (const settle of this.pending.values()) settle(new Error('Chromium closed the capture connection.'));
    };
    child.once('error', disconnect);
    child.once('exit', disconnect);
    input.on('error', disconnect);
    output.on('error', disconnect);
    output.once('end', disconnect);
    child.once('spawn', () => lowerPriority(child.pid));
  }

  send(method, params = {}, sessionId, timeout = 7000) {
    return new Promise((resolve, reject) => {
      if (this.disconnected || this.input.destroyed) return reject(new Error('Chromium closed the capture connection.'));
      const id = ++this.next;
      const timer = setTimeout(() => settle(new Error('Chromium timed out rendering the overlay.')), timeout);
      const settle = (error, value) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(value);
      };
      this.pending.set(id, settle);
      this.input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  async close() {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      const kill = setTimeout(() => this.child.kill(), 2200);
      try {
        if (!this.disconnected) void this.send('Browser.close', {}, undefined, 1500).catch(() => {});
        this.input.end();
        await this.closed;
      } finally { clearTimeout(kill); }
    })();
    return this.closing;
  }
}

const inspectScene = `(() => {
  const stage = document.getElementById('stage');
  const scene = !!stage?.querySelector('.live-item') && document.getElementById('live-msg')?.classList.contains('hidden');
  const widgets = [...(stage?.querySelectorAll('iframe') ?? [])];
  function widget(slug) { return widgets.find(frame => new URL(frame.src, location.href).pathname.includes('/widgets/' + slug + '/')); }
  const camera = widget('camera');
  const toolpath = widget('gcode-viz');
  const cameraDoc = camera?.contentDocument;
  const cameraOverlay = cameraDoc?.getElementById('camOverlay');
  const cameraImage = cameraDoc?.getElementById('camImg');
  const cameraCanvas = cameraDoc?.getElementById('camCanvas');
  // The RTSP widget hides its status as soon as bytes arrive. JSMpeg sizes
  // the canvas after it receives a video sequence header.
  const cameraStarted = cameraImage?.style.display === 'block'
    ? cameraImage.naturalWidth > 0
    : cameraCanvas?.hasAttribute('width') && cameraCanvas.hasAttribute('height');
  const toolpathDoc = toolpath?.contentDocument;
  const toolpathCanvas = toolpathDoc?.getElementById('gcodeCanvas');
  const toolpathOverlay = toolpathDoc?.getElementById('gcodeOverlay');
  const waitingForPrint = toolpathOverlay?.classList.contains('waiting') &&
    toolpathOverlay.textContent.trim() === 'Waiting for print…';
  return {
    url: location.origin + location.pathname, scene,
    wallJob: widget('rotating-model')?.dataset.wallJob || '',
    camera: !camera ? 'Absent from scene' : cameraStarted && cameraOverlay && !cameraOverlay.classList.contains('show') ? 'Ready' : 'Waiting for camera',
    toolpath: !toolpath ? 'Absent from scene' : toolpathCanvas && toolpathOverlay?.style.display === 'none' && toolpathCanvas.style.visibility !== 'hidden'
      ? 'Rendering' : waitingForPrint ? 'Waiting for print' : 'Waiting for G-code or WebGL'
  };
})()`;

// Only replace an opaque camera covering the entire viewport. Items below
// it would otherwise obscure the native camera when composited by FFmpeg.
function separateCamera() {
  const stage = document.getElementById('stage');
  const cameras = stage.querySelectorAll('iframe[src*="/widgets/camera/"]');
  if (cameras.length !== 1) return null;
  const item = cameras[0].closest('.live-item');
  const rect = item.getBoundingClientRect();
  if (item.style.transform || item.style.clipPath || item.style.mixBlendMode ||
      Math.abs(rect.x) > 0.5 || Math.abs(rect.y) > 0.5 ||
      rect.width < innerWidth - 0.5 || rect.height < innerHeight - 0.5 ||
      rect.width > innerWidth * 2 || rect.height > innerHeight * 2) return null;
  for (let el = item; el; el = el.previousElementSibling) el.style.visibility = 'hidden';
  item.dataset.direct = '1';
  const camera = { width: Math.round(rect.width / 2) * 2, height: Math.round(rect.height / 2) * 2 };
  const models = stage.querySelectorAll('iframe[src*="/widgets/rotating-model/"]');
  if (models.length === 1) {
    const frame = models[0], wrap = frame.closest('.live-item');
    const box = frame.getBoundingClientRect();
    const even = value => Math.round(value / 2) * 2;
    if (wrap && !wrap.style.transform && !wrap.style.clipPath && !wrap.style.mixBlendMode &&
        getComputedStyle(wrap).visibility === 'visible' && box.width >= 32 && box.height >= 32 &&
        box.width <= 512 && box.height <= 512 && box.x >= -1 && box.y >= -1 &&
        box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1) {
      frame.dataset.turntable = '1';
      camera.model = { x: even(box.x), y: even(box.y), width: even(box.width), height: even(box.height) };
    }
  }
  return camera;
}

export async function openOverlay(config, overlay, profile, signal, camera = null) {
  const binary = browserBinary(config.chromium);
  const directory = await mkdtemp(join(tmpdir(), 'bbstreamer-browser-'));
  let browser;
  const stop = async () => {
    signal?.removeEventListener('abort', abort);
    await browser?.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 125 }).catch(() => {});
  };
  const abort = () => { void browser?.close().catch(() => {}); };
  try {
    signal?.throwIfAborted();
    const args = [
      '--headless', '--remote-debugging-pipe', `--user-data-dir=${directory}`, '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--autoplay-policy=no-user-gesture-required',
      `--window-size=${profile.width},${profile.height}`, 'about:blank',
    ];
    if (config.softwareWebgl) args.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader');
    browser = new BrowserPipe(spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }));
    signal?.addEventListener('abort', abort, { once: true });
    await browser.send('Browser.getVersion', {}, undefined, 10000);
    const { targetInfos } = await browser.send('Target.getTargets');
    const target = targetInfos.find(item => item.type === 'page') ?? await browser.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const send = (method, params, timeout) => browser.send(method, params, sessionId, timeout);
    await send('Emulation.setDeviceMetricsOverride', {
      width: profile.width, height: profile.height, deviceScaleFactor: 1, mobile: false,
    });
    const targetUrl = new URL(overlay);
    if (camera) {
      targetUrl.searchParams.set('transparent', '1');
      await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
      await send('Network.enable');
      await send('Network.setBlockedURLs', { urls: ['*/widgets/camera/*'] });
      await send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.bbStreamOverlay = true' });
    }
    const navigation = await send('Page.navigate', { url: targetUrl.href }, 12000);
    if (navigation.errorText === 'net::ERR_CONNECTION_REFUSED') {
      throw new Error(`BambuBoard is unreachable at ${overlay}. Start BambuBoard on that address or update the /live URL in Settings.`);
    }
    if (navigation.errorText) throw new Error(`Could not open ${overlay} from the BBStreamer PC. Check that BambuBoard is running and the /live URL is correct.`);
    const expected = new URL(overlay);
    let direct;
    const inspect = async () => {
      const { result } = await send('Runtime.evaluate', { expression: inspectScene, returnByValue: true }, direct ? 20000 : 7000);
      if (direct && result.value) result.value.camera = 'Direct';
      return result.value;
    };
    let status;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      status = await inspect().catch(() => null);
      if (status?.scene && status.url === expected.origin + expected.pathname) break;
      if (status?.url === expected.origin + '/setup') throw new Error('Finish BambuBoard printer setup before capturing its /live page.');
      await sleep(300, undefined, { signal });
    }
    if (!status?.scene || status.url !== expected.origin + expected.pathname) {
      throw new Error('BambuBoard has no renderable /live scene. Complete its printer setup and publish a layout.');
    }
    if (camera) {
      const { result } = await send('Runtime.evaluate', { expression: `(${separateCamera})()`, returnByValue: true });
      direct = result.value;
      if (!direct) throw new MediaError('Direct capture needs one full-screen camera at the top left without rotation, cropping or blending. Check the published layout.');
    }
    const frame = async () => {
      if (direct) {
        const { result } = await send('Runtime.evaluate', { expression: '!!document.querySelector("#stage .live-item[data-direct]")' }, 20000);
        if (!result.value) {
          const layout = await send('Runtime.evaluate', { expression: `(${separateCamera})()`, returnByValue: true });
          if (JSON.stringify(layout.result.value) !== JSON.stringify(direct)) {
            throw new MediaError('Published camera layout changed.');
          }
        }
      }
      const format = direct ? { format: 'png', optimizeForSpeed: true } : { format: 'jpeg', quality: 76 };
      const { data } = await send('Page.captureScreenshot', { ...format, fromSurface: true, captureBeyondViewport: false }, direct ? 20000 : 7000);
      if (!data) throw new Error('Chromium returned an empty overlay frame.');
      return Buffer.from(data, 'base64');
    };
    const reopen = () => openOverlay(config, overlay, profile, signal, camera);
    return { stop, inspect, frame, direct, reopen, first: await frame() };
  } catch (error) {
    await stop();
    throw error;
  }
}

const codecOptions = {
  libx264: ['-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '2', '-sc_threshold', '0', '-x264-params', 'nal-hrd=cbr:force-cfr=1'],
  h264_nvenc: ['-preset', 'p2', '-tune', 'll', '-rc', 'cbr', '-zerolatency', '1'],
  h264_qsv: ['-preset', 'veryfast', '-look_ahead', '0', '-async_depth', '1'],
  h264_amf: ['-usage', 'lowlatency', '-quality', 'speed', '-rc', 'cbr'],
};

function videoArgs(profile, encoder) {
  const { bitrate, fps } = profile;
  return [
    '-c:v', encoder, ...codecOptions[encoder], '-pix_fmt', 'yuv420p', '-profile:v', 'main',
    '-g', String(2 * fps), '-bf', '0', '-b:v', `${bitrate}k`, '-minrate', `${bitrate}k`,
    '-maxrate', `${bitrate}k`, '-bufsize', `${bitrate * 2}k`,
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
  ];
}

async function encoderWorks(bin, profile, encoder) {
  return new Promise(resolve => {
    const child = spawn(bin, [
      '-hide_banner', '-loglevel', 'error', '-filter_threads', '1', '-f', 'lavfi',
      '-i', `color=size=${profile.width}x${profile.height}:rate=${profile.fps}`,
      '-frames:v', '3', ...videoArgs(profile, encoder), '-f', 'null', '-',
    ], { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => child.kill(), 5000);
    child.once('spawn', () => lowerPriority(child.pid));
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('close', code => { clearTimeout(timer); resolve(code === 0); });
  });
}

export class Encoders {
  constructor() { this.cache = new Map(); }

  async choose(config, profile, avoid = new Set()) {
    const binary = config.ffmpeg || process.env.BBSTREAMER_FFMPEG_BIN || 'ffmpeg';
    const candidates = config.encoder === 'auto' ? Object.keys(codecOptions).slice(1).concat('libx264') : [config.encoder];
    for (const encoder of candidates) {
      if (avoid.has(encoder)) continue;
      const key = JSON.stringify([binary, profile.width, profile.height, profile.bitrate, encoder]);
      if (!this.cache.has(key)) this.cache.set(key, encoderWorks(binary, profile, encoder));
      if (await this.cache.get(key)) return encoder;
    }
    throw new Error('FFmpeg could not initialize H.264. Check the executable, graphics driver, or encoder setting.');
  }

  clear() { this.cache.clear(); }
}

const overlayRate = 4;

export function ffmpegArgs(profile, encoder, destination, caFile, direct, camera) {
  const { width, height, fps } = profile;
  const slot = direct?.model;
  const modelInput = slot ? ['-thread_queue_size','16','-f','rawvideo','-pixel_format','rgba',
    '-video_size',`${slot.width}x${slot.height}`,'-framerate',String(fps),'-i','pipe:4'] : [];
  const modelFilter = slot ? `[3:v]format=yuva420p[spin];[cam][spin]overlay=${slot.x}:${slot.y}[base];` : '';
  const video = direct ? [
    '-f', 'image2pipe', '-vcodec', 'png', '-framerate', String(overlayRate), '-i', 'pipe:0',
    '-rtsp_transport', 'tcp', '-timeout', '10000000', '-threads', '2', '-thread_queue_size', '128',
    '-i', `rtsps://bblp:${encodeURIComponent(camera.code)}@${camera.host}:322/streaming/live/1`,
    // Pace live output independently of discontinuities in the camera's RTP clock.
    ...(destination.startsWith('rtmps:') ? ['-re'] : []),
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    ...modelInput, '-filter_complex_threads', '2', '-filter_complex',
    `[1:v]setpts=${destination.startsWith('rtmps:') ? '(RTCTIME-RTCSTART)/(1000000*TB)' : 'PTS-STARTPTS'},scale=${direct.width}:${direct.height}:flags=fast_bilinear:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
    `pad=${direct.width}:${direct.height}:(ow-iw)/2:(oh-ih)/2,crop=${width}:${height}:0:0,setsar=1,format=yuv420p,` +
    // Only the camera pixels count. Emit freeze transitions without an extra
    // video output or exposing FFmpeg's authenticated input URLs in the log.
    `freezedetect=n=0.001:d=2,metadata=mode=add:key=bb_frame:value=1,metadata=mode=print:file='pipe\\:2':direct=1,fps=${fps}[cam];` +
    modelFilter + `[0:v]format=yuva420p[ui];[${slot ? 'base' : 'cam'}][ui]overlay=shortest=1,split=2[out][copy];` +
    // Keep the second muxer close to the video clock. Sparse select outputs
    // can block FFmpeg 7's scheduler when syncing multiple live inputs.
    "[copy]fps=10,scale='min(iw,854)':-2:flags=fast_bilinear[still]",
    '-map', '[out]', '-map', '2:a:0',
  ] : [
    '-f', 'image2pipe', '-vcodec', 'mjpeg', '-framerate', String(fps), '-i', 'pipe:0',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-map', '0:v:0', '-map', '1:a:0',
    '-vf', `scale=${width}:${height}:out_color_matrix=bt709:out_range=tv,setsar=1,format=yuv420p`,
  ];
  const args = [
    '-hide_banner', '-loglevel', 'warning', '-nostats', '-stats_period', '1', '-progress', 'pipe:1',
    '-filter_threads', '1', '-probesize', '32', '-analyzeduration', '0', '-thread_queue_size', '4', '-threads', '1',
    ...video,
    ...videoArgs(profile, encoder),
    '-c:a', 'aac', '-b:a', '128k', ...(direct && destination.startsWith('rtmps:') ? [] : ['-shortest']), '-flush_packets', '1',
  ];
  if (destination.startsWith('rtmps:')) args.push('-rw_timeout', '15000000', '-tls_verify', '1', '-ca_file', caFile);
  if (destination === '/dev/null') args.push('-y');
  args.push('-flvflags', 'no_duration_filesize', '-f', 'flv', destination);
  if (direct) args.push('-map', '[still]', '-fps_mode', 'passthrough', '-c:v', 'mjpeg', '-threads', '1', '-q:v', '4', '-f', 'image2pipe', 'pipe:3');
  return args;
}

export async function trustBundle(directory) {
  const file = join(directory, 'youtube-ca.pem');
  await writeFile(file, getCACertificates('default').join('\n') + '\n');
  return file;
}

export class MediaError extends Error {
  constructor(message, { encoder, fallback } = {}) {
    super(message);
    this.encoder = encoder;
    this.fallback = fallback;
  }
}

function ffmpegError(stderr, encoder) {
  if (/encoder not found|error (?:while )?opening encoder|initializ.{0,30}encoder|no capable devices|mfx session|amf failed|cannot load (?:nvcuda|nvencode)|openencodesessionex failed|no free encode sessions/i.test(stderr)) {
    return new MediaError(`FFmpeg could not initialize ${encoder} for this stream.`, { encoder, fallback: true });
  }
  if (/certificate|TLS|SSL|handshake/i.test(stderr)) return new MediaError('FFmpeg could not verify the encrypted YouTube connection.');
  if (/badname|already.*publish|server error|not permitted/i.test(stderr)) return new MediaError('The ingest server rejected the encoder. Check the stream in YouTube Studio.');
  if (/timed out|refused|unreachable|broken pipe|reset by peer|resolve|input\/output/i.test(stderr)) {
    return new MediaError('The encoder connection was interrupted.');
  }
  return new MediaError(`FFmpeg exited while using ${encoder}. Check encoder settings and available resources.`);
}

export function encode(options) {
  return options.overlay.direct
    ? superviseDirect(options, startEncoder) : startEncoder(options);
}

function startEncoder({ overlay, config, profile, encoder, destination, caFile, onError, camera,
  onWatchdog, isPrinting = () => false }) {
  const { direct } = overlay;
  const pipeRate = direct ? overlayRate : profile.fps;
  const child = spawn(config.ffmpeg || process.env.BBSTREAMER_FFMPEG_BIN || 'ffmpeg', ffmpegArgs(profile, encoder, destination, caFile, direct, camera), {
    windowsHide: true, stdio: Array(direct?.model ? 5 : direct ? 4 : 3).fill('pipe'),
  });
  const metrics = { encoder, frames: 0, fps: 0, captureFps: 0, speed: 0 };
  let stopped = false;
  let stopping;
  let failure;
  let stderr = '';
  let progress = '';
  let lastFrame = overlay.first;
  let lastRestart = 0;
  let reopening;
  let snapshot;
  if (direct) {
    metrics.direct = true;
    let partial = Buffer.alloc(0);
    const endMarker = Buffer.from([255, 217]);
    child.stdio[3].on('data', chunk => {
      partial = Buffer.concat([partial, chunk]);
      let end;
      while ((end = partial.indexOf(endMarker)) >= 0) {
        if (partial[0] === 255 && partial[1] === 216) {
          snapshot = partial.subarray(0, end + 2);
          metrics.lastOutputFrameAt = Date.now();
        }
        partial = partial.subarray(end + 2);
      }
      if (partial.length > 8 * 1024 * 1024) partial = Buffer.alloc(0);
    });
    child.stdio[3].on('error', () => {});
  }
  let lastOutput = Date.now();
  let frameCount = 0;
  let sampleAt = Date.now();
  let timeout;
  let ticker;
  let health;
  let watchdogTimer;
  const watchdog = onWatchdog && new DirectWatchdog(profile.fps);
  let lastCameraFrame = performance.now();
  let checking = false;
  const closed = new Promise(resolve => child.once('close', resolve));
  const fail = error => {
    if (stopped || failure) return;
    failure = error;
    onError(error);
  };
  // Drive this small layer from FFmpeg backpressure, independent of Chromium.
  // One outstanding render and one pipe write bound memory even on a slow host.
  let worker, modelFrames = 0;
  if (direct?.model) {
    const pipe = child.stdio[4];
    const empty = Buffer.alloc(direct.model.width * direct.model.height * 4);
    worker = new Worker(new URL('./turntable.mjs', import.meta.url), {
      workerData: { turntable: true, ...direct.model },
    });
    let index = 0;
    const request = () => {
      if (!stopped && !failure && !pipe.destroyed) worker.postMessage({frame:index++});
    };
    worker.on('message', pixels => {
      if (stopped || failure || pipe.destroyed) return;
      if (pixels) modelFrames++;
      pipe.write(pixels || empty, error => { if (!error) request(); });
    });
    worker.on('error', () => fail(new MediaError('Rotating model renderer failed.')));
    pipe.on('error', () => fail(new MediaError('Rotating model input closed.')));
    request();
  }
  child.once('spawn', () => lowerPriority(child.pid));
  child.once('error', () => fail(new MediaError('FFmpeg could not start. Check the executable in Settings.')));
  child.once('close', () => fail(ffmpegError(stderr, encoder)));
  child.stdin.on('error', () => {});
  let line = '';
  child.stderr.on('data', chunk => {
    stderr = (stderr + chunk.toString()).slice(-8192);
    if (!watchdog || stopped) return;
    const lines = (line + chunk.toString()).split(/\r?\n/);
    line = lines.pop().slice(-128);
    for (const entry of lines) {
      if (/^bb_frame=1/.test(entry)) lastCameraFrame = performance.now();
      const match = entry.match(/^lavfi\.freezedetect\.freeze_(start|end)=/);
      if (match) watchdog.cameraEvent(match[1] === 'start', performance.now(), isPrinting());
    }
  });
  child.stdout.on('data', chunk => {
    progress += chunk.toString();
    const groups = progress.split(/progress=(?:continue|end)\r?\n/);
    progress = groups.pop().slice(-8192);
    for (const group of groups) {
      const fields = new URLSearchParams(group.trim().replaceAll('\r', '').replaceAll('\n', '&'));
      const frames = Number(fields.get('frame')) || 0;
      if (frames > metrics.frames) lastOutput = Date.now();
      metrics.frames = frames;
      metrics.fps = Number(fields.get('fps')) || 0;
      metrics.speed = Number(fields.get('speed')?.trim().replace(/x$/, '')) || 0;
    }
  });

  const capture = async () => {
    const startedAt = Date.now();
    try {
      lastFrame = await overlay.frame();
      frameCount++;
    } catch (error) {
      // A slow SwiftShader render while a large plate loads must not stop
      // the separate camera. Keep feeding the latest transparent frame.
      if (stopped || failure) return;
      if (error instanceof MediaError) fail(error);
      else if (!direct || Date.now() - lastRestart < 60000) {
        fail(new MediaError('Chromium stopped capturing the BambuBoard overlay.'));
      } else {
        lastRestart = Date.now();
        metrics.toolpath = 'Restarting overlay';
        reopening = (async () => {
          await overlay.stop();
          if (stopped || failure) return;
          const replacement = await overlay.reopen();
          if (stopped || failure || JSON.stringify(replacement.direct) !== JSON.stringify(direct)) {
            await replacement.stop();
            throw new MediaError('Could not restore the transparent overlay.');
          }
          overlay = replacement;
          lastFrame = overlay.first;
          metrics.overlayRestarts = (metrics.overlayRestarts || 0) + 1;
        })();
        try { await reopening; }
        catch { fail(new MediaError('Could not restart the transparent overlay.')); }
        finally { reopening = null; }
      }
    }
    if (!stopped && !failure) timeout = setTimeout(capture, Math.max(0, 1000 / pipeRate - (Date.now() - startedAt)));
  };
  const streamStart = Date.now();
  let sent = 0;
  const sendFrame = () => {
    if (stopped || failure) return;
    if (!child.stdin.destroyed && !child.stdin.writableNeedDrain) {
      // Catch up a few frames after short pipe stalls without buffering a growing queue.
      const expected = Math.floor((Date.now() - streamStart) * pipeRate / 1000) + 1;
      for (let count = 0; count < 3 && sent < expected && !child.stdin.writableNeedDrain; count++, sent++) {
        child.stdin.write(lastFrame);
      }
    }
  };
  if (direct) {
    // RTSP supplies the only real-time clock. Let FFmpeg pull both graphics
    // layers at its own pace so a slow timer cannot block camera demuxing.
    const feed = error => {
      if (!error && !stopped && !failure && !child.stdin.destroyed) child.stdin.write(lastFrame, feed);
    };
    feed();
  } else {
    sendFrame();
    ticker = setInterval(sendFrame, 1000 / pipeRate);
  }
  timeout = setTimeout(capture, 0);
  if (watchdog) {
    watchdogTimer = setInterval(() => {
      if (stopped || failure) return;
      const sample = watchdog.check(performance.now(), metrics.frames, isPrinting());
      if (isPrinting() && metrics.frames && performance.now() - lastCameraFrame > 30000) {
        sample.reason = 'Printer camera stopped delivering frames.';
      }
      metrics.cameraFrozen = watchdog.frozen && isPrinting();
      if (sample.recent != null) metrics.recentFps = Math.round(sample.recent * 10) / 10;
      if (sample.reason) {
        failure = new MediaError(sample.reason);
        if (reopening) onError(failure);
        else onWatchdog(sample.reason);
      }
    }, 1000);
  }
  health = setInterval(async () => {
    if (stopped || failure) return;
    const now = Date.now();
    metrics.captureFps = Math.round(frameCount * 10000 / (now - sampleAt)) / 10;
    if (worker) metrics.modelFps = Math.round(modelFrames * 10000 / (now - sampleAt)) / 10;
    modelFrames = 0;
    frameCount = 0;
    sampleAt = now;
    if ((!watchdog || !metrics.frames) && now - lastOutput > (metrics.frames ? 18000 : 40000)) {
      fail(new MediaError('FFmpeg stopped sending frames. Check the encoder load or ingest connection.'));
    }
    if (checking || reopening) return;
    checking = true;
    try {
      const state = await overlay.inspect();
      worker?.postMessage({job:state?.wallJob || ''});
      metrics.camera = state?.camera;
      metrics.toolpath = state?.toolpath;
      if (!state?.scene || state.url !== config.overlay) fail(new MediaError('BambuBoard’s /live scene stopped rendering.'));
    } catch {
      // Direct capture handles browser timeouts above without dropping RTMPS.
      if (!direct) fail(new MediaError('Chromium stopped responding.'));
    } finally { checking = false; }
  }, 7000);

  let keptOverlay = false;
  function stop({keepOverlay = false} = {}) {
    if (stopping) return stopping;
    stopped = true;
    keptOverlay = keepOverlay;
    clearTimeout(timeout);
    clearInterval(ticker);
    clearInterval(health);
    clearInterval(watchdogTimer);
    stopping = (async () => {
      child.stdin.end();
      child.stdio[4]?.end();
      if (worker) void worker.terminate();
      // The RTSP demuxer can remain blocked even after a graceful termination.
      const kill = setTimeout(() => child.kill('SIGKILL'), 2500);
      try { await Promise.all([closed, reopening?.catch(() => {}), keepOverlay ? null : overlay.stop()]); }
      finally { clearTimeout(kill); }
    })();
    return stopping;
  }
  return { metrics, stop, snapshot: () => direct ? snapshot : lastFrame,
    getOverlay: () => overlay, get keptOverlay() { return keptOverlay; } };
}

export async function previewOverlay(config, printer, signal) {
  const profile = streamProfile(config);
  const overlay = await openOverlay(config, printer.overlay, profile, signal);
  try {
    let scene;
    const until = Date.now() + 8000;
    do {
      await sleep(700, undefined, { signal });
      scene = await overlay.inspect();
    } while (Date.now() < until && (scene.camera === 'Waiting for camera' || scene.toolpath === 'Waiting for G-code or WebGL'));
    const image = await overlay.frame();
    return { image, ...scene };
  } finally { await overlay.stop(); }
}

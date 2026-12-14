#!/usr/bin/env node
// Run as the bbstreamer service user. No cloud or Discord traffic.
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { encode, openOverlay } from '../src/media.mjs';
import { streamProfile } from '../src/config.mjs';

const { printer } = JSON.parse(await readFile('/var/lib/bbstreamer/overlay-runtime/h2c/config.json', 'utf8'));
const camera = { host: printer.url, code: printer.accessCode };
if (!camera.host || !camera.code) throw new Error('Configure the managed camera first.');
const { config } = await (await fetch('http://127.0.0.1:8085/api/config')).json();
config.captureFps = 30;
config.overlay = 'http://127.0.0.1:8081/live';
const profile = streamProfile(config);
const overlay = await openOverlay(config, config.overlay, profile, undefined, camera);
let media;
try {
  if (!overlay.direct) throw new Error('Scene requires browser capture.');
  console.log('Camera viewport', overlay.direct);
  let failure;
  media = encode({ overlay, config, profile, camera, encoder: 'libx264',
    destination: '/dev/null', onError: error => { failure = error; } });
  await sleep(10000);
  if (failure) throw failure;
  const start = Date.now(), first = media.metrics.frames;
  const before = media.snapshot();
  await sleep(30000);
  if (failure) throw failure;
  const fps = (media.metrics.frames - first) * 1000 / (Date.now() - start);
  console.log('Measured fps', fps.toFixed(1), 'overlay', media.metrics.captureFps,
    'toolpath', media.metrics.toolpath, 'model fps', media.metrics.modelFps, 'snapshot bytes', media.snapshot()?.length);
  if (!first || fps < 28 || !media.snapshot() || before?.equals(media.snapshot()) ||
      (overlay.direct.model && !(media.metrics.modelFps >= 28))) process.exitCode = 1;
} finally {
  if (media) await media.stop();
  else await overlay.stop();
}

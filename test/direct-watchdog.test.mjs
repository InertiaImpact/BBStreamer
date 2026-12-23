import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { DirectWatchdog, superviseDirect } from '../src/direct-watchdog.mjs';

test('does not restart for a recovered slowdown, but detects a sustained one', () => {
  const watch = new DirectWatchdog();
  let frames = 900000;
  for (let i = 0; i <= 60; i++) {
    frames += 30;
    assert.equal(watch.check(i*1000,frames,true).reason, undefined);
  }
  // Just below 20 fps, with a healthy 10-second period at the end.
  for (let i = 1; i <= 30; i++) {
    frames += i <= 20 ? 15 : 29;
    const sample = watch.check((i+60)*1000,frames,true);
    if (i === 30) {
      assert.equal(sample.reason, undefined);
      assert.equal(sample.recent,29);
    }
  }
  for (let i = 1; i <= 60; i++) {
    frames += 15;
    const sample = watch.check((i + 90) * 1000, frames, true);
    if (i === 60) assert.match(sample.reason, /20 fps/);
  }
  assert.equal(watch.samples.length,31);
});

test('10 second emergency detection includes a complete stall and excludes startup', () => {
  for (const fps of [0,4,5,20,30]) {
    const watch = new DirectWatchdog();
    assert.deepEqual(watch.check(0,0,true),{});
    for (let i = 0; i <= 10; i++) {
      const {reason} = watch.check(35000+i*1000,50+i*fps,true);
      if (fps < 5 && i === 10) assert.match(reason,/5 fps/);
      else assert.equal(reason,undefined);
    }
  }
});

test('short dips and exact 20 fps do not trigger a restart', () => {
  const watch = new DirectWatchdog();
  let frames = 1;
  for (let i = 0; i <= 90; i++) {
    frames += i < 30 ? 20 : i >= 50 && i < 55 ? 0 : 30;
    assert.equal(watch.check(i*1000,frames,true).reason,undefined);
  }
});

test('a 20 fps stream recovers from a real sustained slowdown', () => {
  const watch = new DirectWatchdog(20);
  for (let i = 0; i <= 30; i++) {
    const result = watch.check(i * 1000, 1 + i * 14, true);
    assert.equal(result.reason, undefined);
  }
  const slow = new DirectWatchdog(20);
  for (let i = 0; i <= 60; i++) {
    const result = slow.check(i * 1000, 1 + i * 10, true);
    if (i === 60) assert.match(result.reason, /below/);
  }
});

test('a frozen camera is detected despite 30 fps output, with pause and motion resets', () => {
  const watch = new DirectWatchdog();
  watch.cameraEvent(true,2000,true);
  assert.equal(watch.check(19000,570,true).reason,undefined);
  assert.equal(watch.check(20000,600,false).reason,undefined);
  assert.equal(watch.check(80000,2400,false).reason,undefined);
  assert.equal(watch.check(81000,2430,true).reason,undefined);
  assert.equal(watch.check(99000,2970,true).reason,undefined);
  assert.match(watch.check(126000,3780,true).reason,/camera image/);
  watch.cameraEvent(false,126500,true);
  assert.equal(watch.check(127000,3810,true).reason,undefined);
});

function fixture() {
  const events = [], encoders = [];
  const overlay = {stop:async()=>events.push('closed overlay')};
  let now = 0;
  const session = superviseDirect({
    overlay, onError:err=>events.push(err.message), onRecovery:msg=>events.push(msg),
  }, options => {
    assert.equal(options.overlay,overlay);
    const instance = {
      options, metrics:{frames:42}, getOverlay:()=>overlay, snapshot:()=>null,
      async stop({keepOverlay}={}) {
        this.keptOverlay = keepOverlay;
        if (!keepOverlay) await overlay.stop();
      },
    };
    encoders.push(instance);
    return instance;
  },()=>now);
  return {events,encoders,session,trip:time=>{
    now = time;
    encoders.at(-1).options.onWatchdog('Slow video.');
  }};
}

test('first incident reuses Chromium, a repeated incident triggers full recovery', async () => {
  const f = fixture();
  f.trip(0);
  await setImmediate();
  assert.equal(f.encoders.length,2);
  assert.equal(f.session.metrics.encoderRestarts,1);
  assert.match(f.events[0], /Restarting FFmpeg/);
  f.trip(45000);
  assert.match(f.events[1], /full capture pipeline/);
  assert.equal(f.encoders.length,2);
  await f.session.stop();
  assert.equal(f.events.at(-1),'closed overlay');
});

test('a later incident can again reconnect only FFmpeg', async () => {
  const f = fixture();
  f.trip(0);
  await setImmediate();
  f.trip(121000);
  await setImmediate();
  assert.equal(f.session.metrics.encoderRestarts,2);
  await f.session.stop();
});

test('shutdown during a restart closes the retained browser and prevents relaunch', async () => {
  const f = fixture();
  f.trip(0);
  await f.session.stop();
  assert.equal(f.encoders.length,1);
  assert.equal(f.events.at(-1),'closed overlay');
});

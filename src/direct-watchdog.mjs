// Use elapsed time and the output frame counter, never FFmpeg's lifetime average.
export class DirectWatchdog {
  constructor(targetFps = 30) { this.targetFps = targetFps; }
  samples = [];
  frozen = false;
  frozenSince = null;
  slowSince = null;

  cameraEvent(frozen, now, printing) {
    this.frozen = frozen;
    this.frozenSince = frozen && printing ? now : null;
  }

  check(now, frames, printing) {
    if (!printing || !this.frozen) this.frozenSince = null;
    else this.frozenSince ??= now;

    if (!frames) return {};
    const samples = this.samples;
    samples.push({now, frames});
    while (samples.length > 1 && samples[1].now <= now - 30000) samples.shift();
    function rate(windowMs) {
      const start = samples.findLast(s => s.now <= now - windowMs);
      return start && (frames - start.frames) * 1000 / (now - start.now);
    }
    const recent = rate(10000);
    const sustained = rate(30000);
    let reason;
    if (recent < 5) reason = 'Output averaged below 5 fps for 10 seconds.';
    else if (sustained < this.targetFps * 2 / 3 && recent < this.targetFps * 2 / 3) {
      this.slowSince ??= now;
      if (now - this.slowSince >= 30000) reason = `Output remained below ${this.targetFps * 2 / 3} fps for a minute.`;
    } else this.slowSince = null;
    if (!reason && this.frozenSince != null && now - this.frozenSince >= 45000) {
      reason = 'Printer camera image stopped changing during printing.';
    }
    return {reason, recent, sustained};
  }
}

// On the first watchdog trip release only the encoder, camera and model worker.
// A second trip within two minutes goes through normal session recovery, which
// reopens Chromium and rechecks the existing broadcast before reconnecting.
export function superviseDirect(options, start, now = () => performance.now()) {
  let current, restarting, stopped = false, previous = -Infinity;
  let cached, restarts = 0;
  const launch = overlay => start({...options, overlay, onWatchdog});
  function onWatchdog(reason) {
    if (stopped || restarting) return;
    const time = now();
    if (time - previous < 120000) {
      options.onRecovery?.(reason + ' Repeated failure. Restarting the full capture pipeline.');
      options.onError(new Error(reason + ' Repeated failure. Restarting the full capture pipeline.'));
      return;
    }
    previous = time;
    const old = current;
    cached = old.snapshot() || cached;
    old.metrics.frames = 0;
    old.metrics.camera = 'Reconnecting';
    options.onRecovery?.(reason + ' Restarting FFmpeg and reconnecting the direct camera.');
    restarting = (async () => {
      await old.stop({keepOverlay:true});
      const overlay = old.getOverlay();
      if (stopped) return;
      current = launch(overlay);
      current.metrics.encoderRestarts = ++restarts;
    })().catch(() => {
      if (!stopped) options.onError(new Error('Could not restart direct camera encoding.'));
    }).finally(() => { restarting = null; });
  }
  current = launch(options.overlay);
  return {
    get metrics() { return current.metrics; },
    snapshot: () => current.snapshot() || cached,
    async stop() {
      stopped = true;
      if (restarting) await restarting;
      await current.stop();
      if (current.keptOverlay) await current.getOverlay().stop();
    },
  };
}

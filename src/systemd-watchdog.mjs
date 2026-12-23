import { spawn } from 'node:child_process';

// The timer runs on the controller's event loop, so systemd can detect a hung
// controller even when its process and child encoders are still present.
export function startSystemdWatchdog(env = process.env, launch = spawn) {
  const usec = Number(env.WATCHDOG_USEC);
  if (process.platform !== 'linux' || !env.NOTIFY_SOCKET || !Number.isFinite(usec) || usec <= 0 ||
      (env.WATCHDOG_PID && Number(env.WATCHDOG_PID) !== process.pid)) return () => {};
  let child;
  const ping = () => {
    if (child) return;
    try {
      child = launch('systemd-notify', ['WATCHDOG=1'], { stdio: 'ignore' });
      const sent = child;
      const timeout = setTimeout(() => sent.kill(), 5000);
      timeout.unref();
      const done = () => { clearTimeout(timeout); if (child === sent) child = undefined; };
      sent.once('error', done);
      sent.once('close', done);
    } catch { child = undefined; }
  };
  ping();
  const timer = setInterval(ping, Math.max(1000, Math.min(15000, usec / 3000)));
  timer.unref();
  return () => { clearInterval(timer); child?.kill(); };
}

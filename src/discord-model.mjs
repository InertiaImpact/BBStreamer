import { spawn } from 'node:child_process';
import { constants, setPriority } from 'node:os';
import { pathToFileURL } from 'node:url';
import { wallPreview } from './wall-preview.mjs';
import { turntable } from './turntable.mjs';

// Separate process keeps model parsing and rendering away from the controller.
// Read only the current job, with bounded inputs and output.
export async function loadModel(job, fetcher = fetch) {
  const url = new URL('/api/gcode/current', job.overlay);
  const matches = (task, subtask) => job.subtask && String(subtask) === job.subtask &&
    (!job.task || String(task) === job.task);
  let model;
  // Large sliced files are summarized by the managed board. Verify its job
  // generation as well as task IDs to avoid reusing a previous print's model.
  try {
    const telemetry = await (await fetcher(new URL('/data.json', url), { signal: AbortSignal.timeout(5000) })).json();
    const print = telemetry.print || {};
    if (!matches(print.task_id, print.subtask_id) || !print._bb_job_id) throw Error('Print changed');
    const preview = await fetcher(new URL('/widgets/gcode-viz/wall-preview.json', url), {
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (preview.ok && Number(preview.headers.get('content-length')) <= 24 * 1024 * 1024) {
      const candidate = await preview.json();
      const [generation, task, subtask] = JSON.parse(candidate.job);
      if (generation === print._bb_job_id && matches(task, subtask) && candidate.points <= 450000) model = candidate;
    }
  } catch {}
  if (!model) {
    const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(60000) });
    if (!response.ok || !response.body) throw Error('Model file unavailable');
    const [, task, subtask] = JSON.parse(decodeURIComponent(response.headers.get('x-gcode-job') || ''));
    if (!matches(task, subtask)) throw Error('Print changed');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) throw Error('Model file exceeds limit');
      chunks.push(chunk);
    }
    model = wallPreview(Buffer.concat(chunks));
  }
  return model;
}

async function main() {
  try { setPriority(0, constants.priority.PRIORITY_LOW); } catch {}
  const job = JSON.parse(process.argv[2]);
  const model = await loadModel(job);
  const draw = turntable(model, 160, 160);
  const child = spawn(process.env.BBSTREAMER_FFMPEG_BIN || 'ffmpeg',
    ['-hide_banner','-loglevel','error','-f','rawvideo','-pix_fmt','rgba','-s','160x160',
      '-r','10','-i','pipe:0','-filter_complex',
      '[0:v]split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse=alpha_threshold=128',
      '-loop','0','-f','gif','pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  try { setPriority(child.pid, constants.priority.PRIORITY_LOW); } catch {}
  child.stdout.pipe(process.stdout);
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(Error('GIF encoding failed')));
  });
  child.stdin.on('error', () => {});
  for (let frame = 0; frame < 100; frame++) {
    if (child.exitCode !== null) throw Error('GIF encoder stopped');
    if (!child.stdin.write(draw(2 * Math.PI * frame / 100))) await new Promise((resolve, reject) => {
      child.stdin.once('drain', resolve);
      child.stdin.once('error', reject);
    });
  }
  child.stdin.end();
  await finished;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => { process.exitCode = 1; });
}

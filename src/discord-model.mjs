import { spawn } from 'node:child_process';
import { constants, setPriority } from 'node:os';
import { wallPreview } from './wall-preview.mjs';
import { turntable } from './turntable.mjs';

// Separate process keeps model parsing and rendering away from the controller.
// Read only the current job, with bounded inputs and output.
async function main() {
  try { setPriority(0, constants.priority.PRIORITY_LOW); } catch {}
  const job = JSON.parse(process.argv[2]);
  const url = new URL('/api/gcode/current', job.overlay);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60000) });
  if (!response.ok || !response.body) throw Error('Model file unavailable');
  const [, task, subtask] = JSON.parse(decodeURIComponent(response.headers.get('x-gcode-job') || ''));
  if (!job.subtask || String(subtask) !== job.subtask || (job.task && String(task) !== job.task)) throw Error('Print changed');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 64 * 1024 * 1024) throw Error('Model file exceeds limit');
    chunks.push(chunk);
  }
  const model = wallPreview(Buffer.concat(chunks));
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
main().catch(() => { process.exitCode = 1; });

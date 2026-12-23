import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ffmpegArgs } from '../src/media.mjs';

const profile = { width: 320, height: 180, bitrate: 500, fps: 30 };
const direct = { width: 320, height: 206 };
const camera = { host: 'printer.invalid', code: 'a@b' };

test('direct capture isolates the low-rate overlay from the output rate', () => {
  const args = ffmpegArgs(profile, 'libx264', '-', null, direct, camera);
  assert.equal(args[args.indexOf('-framerate')+1], '4');
  assert.ok(args.includes('rtsps://bblp:a%40b@printer.invalid:322/streaming/live/1'));
  assert.match(args[args.indexOf('-filter_complex')+1], /fps=30/);
  const legacy = ffmpegArgs(profile, 'libx264', '-', null);
  assert.ok(legacy.includes('mjpeg'));
  assert.ok(!legacy.includes('pipe:3'));
});

test('camera freeze detection tolerates tiny noise while distinguishing movement', t => {
  const run = args => spawnSync('ffmpeg', args, { timeout: 10000 });
  if (run(['-version']).error?.code === 'ENOENT') return t.skip('Requires FFmpeg');
  const filter = "noise=alls=1:allf=t,freezedetect=n=0.001:d=2,metadata=mode=print:file='pipe\\:2':direct=1";
  const still = run(['-hide_banner','-loglevel','warning','-f','lavfi','-i',
    'color=c=gray:s=64x64:r=10:d=5','-vf',filter,'-f','null','-']);
  assert.equal(still.status, 0);
  assert.match(still.stderr.toString(), /lavfi\.freezedetect\.freeze_start=/);
  const motion = run(['-hide_banner','-loglevel','warning','-f','lavfi','-i',
    'testsrc=size=64x64:rate=10:duration=5','-vf',filter,'-f','null','-']);
  assert.equal(motion.status, 0);
  assert.doesNotMatch(motion.stderr.toString(), /lavfi\.freezedetect\.freeze_start=/);
});

test('FFmpeg combines transparent graphics and video into FLV and JPEG', t => {
  const run = (args, options) => spawnSync('ffmpeg', args, {timeout: 10000, ...options});
  if (run(['-version']).error?.code === 'ENOENT') return t.skip('Requires FFmpeg');
  const png = run(['-v','error','-f','lavfi','-i','color=black@0:size=320x180,format=rgba,drawbox=w=80:h=180:color=red:t=fill:replace=1','-frames:v','1','-c:v','png','-f','image2pipe','-']);
  assert.equal(png.status, 0, png.stderr.toString());
  const folder = mkdtempSync(join(tmpdir(), 'bb-test-'));
  t.after(() => rmSync(folder, {recursive:true,force:true}));
  const output = join(folder, 'video.flv');
  const jpeg = join(folder, 'still.jpg');
  const args = ffmpegArgs(profile, 'libx264', output, null, direct, camera);
  args[args.indexOf('pipe:3')] = jpeg;
  const start = args.indexOf('-rtsp_transport');
  args.splice(start, args.indexOf('-i', start)+2-start, '-f','lavfi','-i','color=blue:size=420x270:rate=30:duration=3');
  const transparent = run(['-v','error','-f','lavfi','-i','color=black@0:size=320x180,format=rgba','-frames:v','1','-c:v','png','-f','image2pipe','-']);
  const result = run(args, { input: Buffer.concat(Array.from({length:13},(_,i)=>i%2 ? transparent.stdout : png.stdout)) });
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(readFileSync(output).subarray(0,3).toString(), 'FLV');
  assert.match(result.stdout.toString(), /frame=90\b/);
  // The blinking red overlay must not hide the frozen blue camera.
  assert.match(result.stderr.toString(), /lavfi\.freezedetect\.freeze_start=/);
  assert.match(result.stderr.toString(), /^bb_frame=1$/m);
  const still = run(['-v','error','-i',jpeg,'-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','-']);
  assert.equal(still.status, 0);
  assert.ok(still.stdout[3*(90*320+55)] > 200);
  assert.ok(still.stdout[3*(90*320+160)+2] > 200);
});

test('30 fps turntable preserves alpha, tool colors and separate paths across a rotation', async () => {
  const { turntable } = await import('../src/turntable.mjs');
  const render = turntable({colors:['#ff0000','#00ff00'],layers:[
    {z:0,paths:[[0,-90,0,-45,0],[1,45,0,90,0]]},
  ]}, 124, 96);
  const pixels = render(0);
  assert.equal(pixels.length,124*96*4);
  assert.ok(pixels.some((value,i) => i%4 === 0 && value > 60));
  assert.ok(pixels.some((value,i) => i%4 === 1 && value > 60));
  assert.equal(pixels[(48*124+62)*4+3],0);
  assert.notDeepEqual(render(0.3),pixels);
  assert.deepEqual(render(0),pixels);
  assert.throws(() => turntable({colors:[],layers:[]},32,32), /Empty plate/);
});

test('FFmpeg composites a separate model input before the ordinary UI and snapshot', () => {
  const args = ffmpegArgs(profile,'libx264','-',null,{...direct,model:{x:230,y:80,width:80,height:80}},camera);
  assert.ok(args.includes('pipe:4'));
  assert.equal(args[args.indexOf('pipe:4')-2],'30');
  assert.match(args[args.indexOf('-filter_complex')+1],/overlay=230:80.*\[base\]\[ui\]overlay.*split=2/);
});

test('live direct video uses a real-time clock even if RTP timestamps jump', () => {
  const args = ffmpegArgs(profile,'libx264','rtmps://example.invalid/live','ca.pem',direct,camera);
  assert.ok(args.includes('-re'));
  assert.match(args[args.indexOf('-filter_complex')+1], /RTCTIME-RTCSTART/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { loadModel } from '../src/discord-model.mjs';

const job = { overlay: 'http://127.0.0.1:8081/live', task: '22', subtask: '33' };
const preview = { job: JSON.stringify(['generation', '22', '33']), points: 2,
  colors: ['#ff0000'], layers: [{ z: 0.2, paths: [[0, 0, 0, 10, 10]] }] };
test('large-print model preview must match the active generation and task', async () => {
  const calls = [];
  const fetcher = async url => {
    calls.push(url.pathname);
    if (url.pathname === '/data.json') return Response.json({ print: {
      _bb_job_id: 'generation', task_id: 22, subtask_id: 33,
    } });
    if (url.pathname.includes('wall-preview')) return Response.json(preview);
    return new Response('', { status: 503 });
  };
  assert.deepEqual(await loadModel(job, fetcher), preview);
  assert.ok(!calls.includes('/api/gcode/current'));
  await assert.rejects(loadModel({ ...job, subtask: '34' }, fetcher), /unavailable/);
  const stale = async url => url.pathname === '/data.json'
    ? Response.json({ print: { _bb_job_id: 'new-generation', task_id: 22, subtask_id: 33 } })
    : url.pathname.includes('wall-preview') ? Response.json(preview) : new Response('', { status: 503 });
  await assert.rejects(loadModel(job, stale), /unavailable/);
});

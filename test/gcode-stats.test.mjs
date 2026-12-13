import assert from 'node:assert/strict';
import test from 'node:test';
import { readPlannedChanges } from '../src/gcode-stats.mjs';

const job = { printName: 'Fixture', identity: { task: 'task1', subtask: 'sub1' } };
const key = encodeURIComponent(JSON.stringify(['generation', 'task1', 'sub1', 'Fixture', 'fixture.gcode', '', '', 1, true]));
const reply = (text, header = key) => async () => new Response(text, { headers: { 'x-gcode-job': header } });

test('counts planned H2C filament and nozzle transitions separately', async () => {
  const text = ['; printer_model = Bambu Lab H2C', '; NOZZLE_CHANGE_START OF0 NF1 ON0 NN0',
    '; NOZZLE_CHANGE_END OF0 NF1 ON0 NN0', '; NOZZLE_CHANGE_START OF1 NF2 ON0 NN2',
    '; NOZZLE_CHANGE_START OF2 NF2 ON2 NN1'].join('\n');
  assert.deepEqual(await readPlannedChanges('http://127.0.0.1:8081/live', job, reply(text)),
    { available: true, filament: 2, nozzle: 2, source: 'H2C sliced file' });
});

test('does not attribute another print or unsupported files to this job', async () => {
  const wrong = encodeURIComponent(JSON.stringify(['generation', 'other', 'sub1', 'Fixture', 'fixture.gcode']));
  await assert.rejects(() => readPlannedChanges('http://127.0.0.1:8081/live', job, reply('; test', wrong)), /does not match/);
  assert.deepEqual(await readPlannedChanges('http://127.0.0.1:8081/live', job, reply('; printer_model = Bambu Lab H2C\nG1 X1')), { available: false });
  assert.deepEqual(await readPlannedChanges('http://127.0.0.1:8081/live', job,
    reply('; printer_model = Bambu Lab X1C\n; NOZZLE_CHANGE_START OF0 NF1 ON0 NN1')), { available: false });
});

test('handles markers split across network chunks', async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({ start(controller) {
    for (const part of ['; printer_model = Bambu Lab H2', 'C\n; NOZZLE_CHANGE_', 'START OF0 NF1 ON0 NN1\r', '\n']) controller.enqueue(encoder.encode(part));
    controller.close();
  } });
  const result = await readPlannedChanges('http://127.0.0.1:8081/live', job,
    async () => new Response(stream, { headers: { 'x-gcode-job': key } }));
  assert.deepEqual(result, { available: true, filament: 1, nozzle: 1, source: 'H2C sliced file' });
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseConfig, readConfig } from '../src/config.mjs';
import { Controller } from '../src/controller.mjs';
import { ServiceError } from '../src/integrations.mjs';
import { PrintReports } from '../src/printer.mjs';
import { Store } from '../src/store.mjs';
import { modelTitle, isProfile, verifyPlate } from '../src/project-title.mjs';

test('reconnect requires the exact current plate and task when the archive checksum is missing', async () => {
  const job = { printName: 'Preset', identity: { subtask: '99', task: '77' } };
  const plate = Buffer.from('G1 X2');
  const response = (data, subtask = '99') => new Response(data, {
    headers: { 'x-gcode-job': encodeURIComponent(JSON.stringify(['generation', '77', subtask, 'Preset'])) },
  });
  await verifyPlate(response(plate), job, plate);
  await assert.rejects(verifyPlate(response(plate, '98'), job, plate), /Print changed/);
  await assert.rejects(verifyPlate(response('G1 X3'), job, plate), /Plate changed/);
  await assert.rejects(verifyPlate(response('G1'), job, plate), /Incomplete plate/);
});

test('3MF title survives repeated profile reports and updates the same live print', async t => {
  const f = fixture(t);
  const profile = '0.2mm layer, 2 walls, 15% infill';
  assert.ok(isProfile(profile));
  assert.ok(!isProfile('Manual case'));
  const report = { gcode_state: 'RUNNING', subtask_id: '123', subtask_name: profile };
  f.report('h2c', report);
  await f.step();
  f.live('h2c');
  await f.step();
  await f.step();
  const job = f.store.active('h2c');
  assert.ok(job.discordMessageId);
  f.controller.resolveTitle = async () => modelTitle('<metadata name="ProfileTitle">Preset</metadata><metadata name="Title">Case &amp; lid</metadata>');
  let synced;
  f.youtube.syncTitle = async current => { synced = current.printName; };
  await f.step();
  f.report('h2c', report);
  await f.step();
  const current = f.store.active('h2c');
  assert.equal(current.printName, 'Case & lid');
  assert.equal(synced, current.printName);
  assert.equal(current.discordTitle, synced);
  assert.equal(current.broadcastId, job.broadcastId);
  assert.equal(current.discordMessageId, job.discordMessageId);
  assert.equal(f.counts.posted, 1);
});

const testVault = { seal: value => JSON.stringify(value), unseal: value => JSON.parse(value) };
const fakeIngest = id => ({
  id, cdn: { ingestionInfo: { rtmpsIngestionAddress: 'rtmps://a.rtmps.youtube.com/live2', streamName: 'fixture-only' } },
});

function fixture(t, { maxStreams = 2, automatic = true, youtubePlaylistId = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bbstreamer-test-'));
  let time = 100000;
  let controller, store;
  const printers = {};
  const remotes = new Map();
  const messages = new Map();
  const counts = { inserted: 0, posted: 0, edited: 0, completed: 0, removed: 0, started: 0, stopped: 0 };
  const youtube = {
    ensureIngest: async (_channel, title) => fakeIngest(title.endsWith('X1C') ? 'ingest1' : 'ingest2'),
    findBroadcast: async job => remotes.get(job.id),
    insertBroadcast: async job => {
      const event = { id: 'event' + ++counts.inserted, status: { lifeCycleStatus: 'created' }, contentDetails: {} };
      remotes.set(job.id, event);
      return event;
    },
    broadcast: async job => remotes.get(job.id),
    stream: async () => ({ status: { streamStatus: 'active' } }),
    bind: async job => {
      const event = remotes.get(job.id);
      event.status.lifeCycleStatus = 'ready';
      event.contentDetails.boundStreamId = job.ingestId;
      return event;
    },
    complete: async job => {
      counts.completed++;
      const event = remotes.get(job.id);
      event.status.lifeCycleStatus = 'complete';
      return event;
    },
    remove: async job => { counts.removed++; remotes.delete(job.id); },
  };
  const discord = {
    botId: async () => 'bot1',
    findMessage: async job => messages.get(job.id),
    payload: (_job, label) => label,
    post: async (job, payload) => {
      const message = { id: 'message' + ++counts.posted, payload };
      messages.set(job.id, message);
      return message;
    },
    edit: async (job, payload) => {
      counts.edited++;
      const message = [...messages.values()].find(item => item.id === job.discordMessageId);
      if (!message) throw new ServiceError('Discord', 404);
      message.payload = payload;
    },
  };
  const media = {
    encoders: { clear() {}, choose: async () => 'libx264' },
    openOverlay: async () => ({ stop: async () => {}, inspect: async () => ({ camera: 'Ready', toolpath: 'Rendering' }) }),
    encode: ({ onError }) => {
      counts.started++;
      media.onError = onError;
      return { metrics: { encoder: 'libx264', frames: 60 }, stop: async () => { counts.stopped++; } };
    },
  };
  const config = readConfig({
    automatic, maxStreams, youtubePlaylistId, discordChannel: '100000000000000001',
    printers: { x1c: { host: '127.0.0.1', serial: 'X1CTEST' }, h2c: { host: '127.0.0.2', serial: 'H2CTEST' } },
  });
  const credentials = { google: { channel: { id: 'channel' } }, discordToken: 'fixture', printers: { x1c: 'x1c', h2c: 'h2c' } };
  const open = () => {
    store = new Store(dir, testVault);
    if (!store.get('config')) store.saveSettings(config, credentials);
    controller = new Controller({
      store, youtube, discord, media, now: () => time, plannedChanges: async () => ({ available: false }),
      monitor(options) {
        printers[options.printer.serial === 'X1CTEST' ? 'x1c' : 'h2c'] = { ...options, reports: new PrintReports() };
        return { close() {}, pushAll() {} };
      },
    });
    controller.start();
    clearInterval(controller.timer);
  };
  open();
  t.after(async () => {
    await controller.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    counts, media, remotes, messages, youtube, discord, dir,
    get store() { return store; },
    get controller() { return controller; },
    async restart() { await controller.close(); store.close(); open(); },
    report(id, fields) {
      const monitor = printers[id];
      monitor.onStatus('Connected');
      monitor.onReport(monitor.reports.accept(fields, time));
    },
    disconnect(id) { printers[id].onStatus('Reconnecting'); },
    async step(ms = 3000) {
      time += ms;
      controller.tick();
      await Promise.allSettled(controller.work.values());
    },
    live(id) { remotes.get(store.active(id).id).status.lifeCycleStatus = 'live'; },
  };
}

test('managed H2C keeps direct capture and the same broadcast after repeated interruptions', async t => {
  const f = fixture(t);
  f.media.platform = 'linux';
  const prior = f.controller.config;
  f.controller.applyConfig({ ...prior, captureFps: 30, printers: {
    ...prior.printers, h2c: { ...prior.printers.h2c, overlay: 'http://127.0.0.1:8081/live' },
  } });
  const attempts = [];
  const open = f.media.openOverlay;
  f.media.openOverlay = async (...args) => {
    attempts.push(!!args[4]);
    return { ...await open(), direct: !!args[4] };
  };
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: '123', subtask_name: 'Fixture' });
  await f.step();
  f.live('h2c');
  await f.step();
  await f.step();
  const job = f.store.active('h2c');
  for (let i = 0; i < 4; i++) {
    f.media.onError(new Error('Camera interrupted'));
    await f.controller.sessions.get(job.id).stopping;
    await f.step(7000);
    assert.equal(f.store.active('h2c').broadcastId, job.broadcastId);
  }
  assert.deepEqual(attempts, [true,true,true,true,true]);
  assert.equal(f.counts.inserted, 1);
  assert.equal(f.counts.posted, 1);
  assert.equal(f.counts.completed, 0);
});

test('live ingest recovery waits for sustained YouTube inactivity and reuses the broadcast', async t => {
  const f = fixture(t);
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: '123', subtask_name: 'Fixture' });
  await f.step();
  f.live('h2c');
  await f.step();
  await f.step();
  const job = f.store.active('h2c');
  const session = f.controller.sessions.get(job.id);
  session.startedAt = 0;
  let status = 'inactive';
  f.youtube.stream = async () => ({ status: { streamStatus: status } });
  await f.controller.checkBroadcast(job);
  assert.equal(f.counts.stopped, 0);
  status = 'active';
  await f.controller.checkBroadcast(job);
  assert.equal(session.youtubeInactiveAt, null);
  status = 'inactive';
  await f.controller.checkBroadcast(job);
  f.report('h2c', { gcode_state: 'RUNNING' });
  await f.step(60000);
  if (session.stopping) await session.stopping;
  await f.step(7000);
  assert.equal(f.store.active('h2c').broadcastId, job.broadcastId);
  assert.equal(f.counts.inserted, 1);
  assert.equal(f.counts.completed, 0);
  assert.ok(f.counts.stopped >= 1);
});

test('printer settings keep existing IDs and codes, accept new printers, and allow an empty list', () => {
  const extraId = '0123456789abcdef0123456789abcdef';
  const h2c = { host: '10.0.0.4', serial: 'H2C1', overlay: 'http://127.0.0.1:8081/live' };
  const extra = { name: 'P1S', host: '10.0.0.5', serial: 'P1S1', accessCode: 'new-code' };
  const credentials = { printers: { h2c: 'saved-code', x1c: 'old-code' } };
  const { config, secrets } = parseConfig({ printers: { h2c, [extraId]: extra } }, credentials);
  assert.deepEqual(Object.keys(config.printers), ['h2c', extraId]);
  assert.equal(config.printers.h2c.overlay, h2c.overlay);
  assert.equal(config.printers[extraId].overlay, '');
  assert.equal(config.printers[extraId].accessCode, undefined);
  assert.deepEqual(secrets.printers, { h2c: 'saved-code', [extraId]: 'new-code' });
  assert.deepEqual(readConfig({ printers: {} }).printers, {});
  assert.throws(() => parseConfig({ printers: { h2c, [extraId]: { ...extra, serial: 'h2c1' } } }, credentials), /different printer serial/);
});

test('removing a printer ends its stream and keeps the other printer connected', async t => {
  const f = fixture(t);
  f.report('x1c', { gcode_state: 'RUNNING', subtask_id: '123', subtask_name: 'Fixture' });
  f.report('h2c', { gcode_state: 'IDLE' });
  await f.step();
  f.live('x1c');
  await f.step();
  await f.step();
  const print = f.store.active('x1c');
  const prior = f.controller.config;
  const { config, secrets } = parseConfig({ ...prior, printers: { h2c: prior.printers.h2c } }, f.store.credentials);
  f.store.saveSettings(config, secrets);
  f.controller.applyConfig(config);
  await f.step();
  await f.step();
  assert.equal(f.counts.completed, 1);
  assert.equal(f.store.job(print.id).outcome, 'Printer removed');
  assert.equal(f.store.job(print.id).settled, true);
  assert.equal(f.store.credentials.printers.x1c, undefined);
  assert.deepEqual(Object.keys(f.controller.snapshot().printers), ['h2c']);
  assert.equal(f.controller.snapshot().printers.h2c.connection, 'Connected');
});

test('partial MQTT reports preserve job data and ignore command acknowledgments', () => {
  const reports = new PrintReports();
  const first = reports.accept({ command: 'push_status', gcode_state: 'RUNNING', subtask_id: '6', subtask_name: 'Clip.3mf', mc_percent: 25 }, 1);
  const partial = reports.accept({ command: 'push_status', layer_num: 6 }, 2);
  assert.equal(partial.name, 'Clip');
  assert.equal(partial.progress, 25);
  assert.equal(partial.stateAt, 1);
  assert.equal(partial.observedAt, 2);
  assert.equal(partial.explicitState, null);
  assert.equal(partial.layer, 6);
  assert.equal(reports.accept({ command: 'stop', gcode_state: 'IDLE' }, 3), null);
  assert.equal(reports.accept({ gcode_state: 'FAILED', print_error: 0x0300400c }, 4).outcome, 'Canceled');
  assert.equal(reports.accept({ gcode_state: 'PREPARE', subtask_id: '7' }, 5).name, null);
  assert.equal(first.identity.subtask, '6');
});

test('two printers get distinct broadcasts; restart reuses the live broadcast and Discord message', async t => {
  const f = fixture(t);
  f.report('x1c', { gcode_state: 'PREPARE', subtask_id: '123', subtask_name: 'Same model' });
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: '321', subtask_name: 'Same model' });
  await f.step();
  const x1c = f.store.active('x1c'), h2c = f.store.active('h2c');
  assert.equal(f.counts.inserted, 2);
  assert.equal(f.counts.started, 2);
  assert.notEqual(x1c.broadcastId, h2c.broadcastId);
  assert.notEqual(x1c.ingestId, h2c.ingestId);
  f.live('x1c');
  f.live('h2c');
  await f.step();
  await f.step();
  assert.equal(f.counts.posted, 2);
  assert.equal(f.messages.get(x1c.id).payload, 'Live');
  await f.restart();
  await f.step();
  assert.equal(f.counts.started, 2, 'A persisted job needs a fresh report before it resumes');
  f.report('x1c', { gcode_state: 'PAUSE', subtask_id: '123', mc_percent: 64 });
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: '321', mc_percent: 30 });
  await f.step();
  await f.step();
  assert.equal(f.counts.started, 4);
  assert.equal(f.counts.inserted, 2);
  assert.equal(f.counts.posted, 2);
  assert.equal(f.messages.get(x1c.id).payload, 'Print paused');
  f.report('x1c', { gcode_state: 'FINISH', subtask_id: '123', mc_percent: 100 });
  f.report('h2c', { gcode_state: 'FAILED', subtask_id: '321' });
  f.report('h2c', { print_error: '0300_400C' });
  await f.step();
  await f.step();
  assert.equal(f.counts.completed, 2);
  assert.equal(f.messages.get(x1c.id).payload, 'Completed');
  assert.equal(f.messages.get(h2c.id).payload, 'Canceled');
  assert.deepEqual(f.store.unsettled(), []);
});

test('a canceled print followed by the same print reuses its Discord post and gets a new broadcast', async t => {
  const f = fixture(t);
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'first', subtask_name: 'Bracket' });
  await f.step(); f.live('h2c'); await f.step(); await f.step();
  const first = f.store.active('h2c');
  assert.equal(f.counts.posted, 1);
  f.report('h2c', { gcode_state: 'FAILED', subtask_id: 'first', print_error: 0x0300400c });
  await f.step(); await f.step();
  assert.equal(f.store.job(first.id).outcome, 'Canceled');
  await f.restart();
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'second', subtask_name: 'Bracket' });
  await f.step(); await f.step();
  const second = f.store.active('h2c');
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.broadcastId, first.broadcastId);
  f.live('h2c'); await f.step(12000); await f.step();
  assert.equal(f.counts.posted, 1);
  assert.equal(f.store.job(second.id).discordMessageId, f.store.job(first.id).discordMessageId);
  assert.equal(f.messages.get(first.id).payload, 'Live');
  assert.equal(f.store.job(first.id).discordSupersededBy, second.id);
});

test('a different print after cancellation creates a new Discord post', async t => {
  const f = fixture(t);
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'first', subtask_name: 'Bracket' });
  await f.step(); f.live('h2c'); await f.step(); await f.step();
  f.report('h2c', { gcode_state: 'FAILED', subtask_id: 'first', print_error: 0x0300400c });
  await f.step(); await f.step();
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'second', subtask_name: 'Hook' });
  await f.step(); await f.step(); f.live('h2c'); await f.step(12000); await f.step();
  assert.equal(f.counts.posted, 2);
});

test('a deleted canceled-print post is replaced for the retry', async t => {
  const f = fixture(t);
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'first', subtask_name: 'Bracket' });
  await f.step(); f.live('h2c'); await f.step(); await f.step();
  const first = f.store.active('h2c');
  f.report('h2c', { gcode_state: 'FAILED', subtask_id: 'first', print_error: 0x0300400c });
  await f.step(); await f.step();
  f.messages.delete(first.id);
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'second', subtask_name: 'Bracket' });
  await f.step(); await f.step(); f.live('h2c'); await f.step(12000); await f.step();
  assert.equal(f.counts.posted, 2);
  assert.ok(f.store.active('h2c').discordMessageId);
});

test('a same-name retry reuses the post when the printer reports a stop as failed with no error code', async t => {
  const f = fixture(t);
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'first', subtask_name: 'Bracket' });
  await f.step(); f.live('h2c'); await f.step(); await f.step();
  const first = f.store.active('h2c');
  f.report('h2c', { gcode_state: 'FAILED', subtask_id: 'first', print_error: 0 });
  await f.step(); await f.step();
  assert.equal(f.store.job(first.id).outcome, 'Failed');
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'second', subtask_name: 'Bracket' });
  await f.step(); await f.step(); f.live('h2c'); await f.step(12000); await f.step();
  assert.equal(f.counts.posted, 1);
  assert.equal(f.store.active('h2c').discordMessageId, f.store.job(first.id).discordMessageId);
});

test('an immediate restart with the same printer job identifier is treated as a new print', async t => {
  const f = fixture(t);
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'same', subtask_name: 'Bracket' });
  await f.step(); f.live('h2c'); await f.step(); await f.step();
  const first = f.store.active('h2c');
  f.report('h2c', { gcode_state: 'FAILED', subtask_id: 'same', print_error: 0x0300400c });
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'same', subtask_name: 'Bracket' });
  assert.notEqual(f.store.active('h2c').id, first.id);
  assert.equal(f.store.job(first.id).outcome, 'Canceled');
});

test('lost insert response and lost Discord response are reconciled', async t => {
  const f = fixture(t);
  const insert = f.youtube.insertBroadcast;
  f.youtube.insertBroadcast = async job => { await insert(job); throw new ServiceError('YouTube', 502); };
  const post = f.discord.post;
  f.discord.post = async (...args) => { await post(...args); throw new ServiceError('Discord', 0); };
  f.report('x1c', { gcode_state: 'RUNNING', subtask_id: '123', subtask_name: 'Bracket' });
  await f.step();
  assert.equal(f.counts.inserted, 1);
  await f.restart();
  f.report('x1c', { gcode_state: 'RUNNING', subtask_id: '123' });
  await f.step();
  assert.equal(f.counts.inserted, 1);
  f.live('x1c');
  await f.step();
  await f.step();
  assert.equal(f.counts.posted, 1);
  assert.equal(f.store.active('x1c').discordMessageId, undefined);
  await f.restart();
  f.report('x1c', { gcode_state: 'FINISH', subtask_id: '123', mc_percent: 100 });
  await f.step();
  await f.step();
  assert.equal(f.counts.posted, 1);
  assert.equal(f.counts.edited, 1);
  assert.equal(f.store.recent()[0].discordDone, true);
});

test('a resource cap defers the second print and preserves broadcasts through telemetry loss', async t => {
  const f = fixture(t, { maxStreams: 1 });
  f.report('x1c', { gcode_state: 'RUNNING', subtask_id: '123', subtask_name: 'X part' });
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: '456', subtask_name: 'H part' });
  await f.step();
  assert.equal(f.counts.started, 1);
  assert.equal(f.store.active('h2c').channelId, undefined);
  const jobId = f.store.active('x1c').id;
  f.live('x1c');
  await f.step();
  f.disconnect('x1c');
  await f.step(91000);
  assert.equal(f.counts.stopped, 1);
  assert.equal(f.store.active('x1c').id, jobId);
  assert.equal(f.counts.completed, 0);
  f.report('x1c', { gcode_state: 'RUNNING', subtask_id: '123' });
  await f.step();
  assert.equal(f.counts.started, 2);
  assert.equal(f.counts.inserted, 1);
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: '456' });
  f.report('x1c', { gcode_state: 'FINISH', subtask_id: '123' });
  await f.step();
  await f.step();
  assert.equal(f.store.active('h2c').broadcastId, 'event2');
});

test('an unused scheduled event is removed and repeated prints of the same file get new jobs', async t => {
  const f = fixture(t);
  f.report('x1c', { gcode_state: 'RUNNING', subtask_id: '0', gcode_file: 'fixture.gcode', mc_percent: 70 });
  await f.step();
  const first = f.store.active('x1c');
  f.report('x1c', { gcode_state: 'FINISH', subtask_id: '0', mc_percent: 100 });
  await f.step();
  await f.step();
  assert.equal(f.counts.removed, 1);
  assert.equal(f.counts.posted, 0);
  f.report('x1c', { gcode_state: 'PREPARE', subtask_id: '0', gcode_file: 'fixture.gcode', mc_percent: 0 });
  await f.step();
  assert.notEqual(f.store.active('x1c').id, first.id);
  assert.equal(f.store.active('x1c').broadcastId, 'event2');
});

test('monitoring stays active while automatic streaming is off', async t => {
  const f = fixture(t, { automatic: false });
  f.report('x1c', { gcode_state: 'RUNNING', subtask_name: 'Local print' });
  await f.step();
  assert.equal(f.store.active('x1c').printName, 'Local print');
  assert.equal(f.counts.inserted, 0);
  assert.equal(f.counts.started, 0);
});

test('planned H2C changes are saved with the matching print and survive restart', async t => {
  const f = fixture(t);
  f.controller.plannedChanges = async (_overlay, job) => {
    assert.equal(job.printName, 'Multicolor fixture');
    return { available: true, filament: 12, nozzle: 8, source: 'H2C sliced file' };
  };
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'stats1', subtask_name: 'Multicolor fixture' });
  await f.step();
  assert.equal(f.store.active('h2c').plannedChanges.filament, 12);
  const id = f.store.active('h2c').id;
  await f.restart();
  assert.equal(f.store.job(id).plannedChanges.nozzle, 8);
});

test('pause queues and tracks a print, then resumes it at the current progress', async t => {
  const f = fixture(t);
  f.controller.setAutomation('paused');
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'queued1', subtask_name: 'Queued print', mc_percent: 10 });
  await f.step();
  assert.equal(f.counts.inserted, 0);
  assert.equal(f.counts.posted, 0);
  await f.step(11000);
  f.report('h2c', { gcode_state: 'RUNNING', mc_percent: 45 });
  await f.step();
  assert.equal(f.store.active('h2c').progress, 45);
  await f.restart();
  assert.equal(f.controller.automationMode, 'paused');
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'queued1', mc_percent: 45 });
  f.controller.setAutomation('running');
  await f.step();
  assert.equal(f.counts.inserted, 1);
  assert.equal(f.store.active('h2c').progress, 45);
});

test('completed queued print posts only after resume, and canceled jobs stay ignored', async t => {
  const f = fixture(t);
  f.controller.setAutomation('paused');
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'queued2', subtask_name: 'Finished while paused' });
  f.report('h2c', { gcode_state: 'FINISH', subtask_id: 'queued2', mc_percent: 100 });
  await f.step();
  assert.equal(f.counts.inserted, 0);
  assert.equal(f.counts.posted, 0);
  assert.equal(f.controller.snapshot().queue.length, 1);
  f.controller.setAutomation('running');
  await f.step();
  assert.equal(f.counts.posted, 1);
  assert.equal(f.counts.inserted, 0);
  f.controller.setAutomation('paused');
  f.report('x1c', { gcode_state: 'RUNNING', subtask_id: 'cancel1', subtask_name: 'Canceled queue item' });
  f.controller.cancelQueued(f.store.active('x1c').id);
  f.controller.setAutomation('running');
  await f.step();
  assert.equal(f.counts.inserted, 0);
});

test('stop cancels the queue and ignores those prints after restarting automation', async t => {
  const f = fixture(t);
  f.controller.setAutomation('paused');
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'stop1', subtask_name: 'Discarded' });
  f.controller.setAutomation('stopped');
  await f.restart();
  assert.equal(f.controller.automationMode, 'stopped');
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'stop1' });
  f.controller.setAutomation('running');
  await f.step();
  assert.equal(f.counts.inserted, 0);
  assert.equal(f.store.active('h2c').ignored, true);
});

test('pausing keeps an active broadcast and stopping ends it', async t => {
  const f = fixture(t);
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'live1', subtask_name: 'Live print' });
  await f.step();
  f.live('h2c');
  await f.step();
  f.controller.setAutomation('paused');
  await f.step();
  assert.equal(f.counts.stopped, 0);
  f.controller.setAutomation('stopped');
  await f.step();
  await f.step();
  assert.equal(f.counts.stopped, 1);
  assert.equal(f.counts.completed, 1);
  assert.equal(f.store.recent()[0].outcome, 'Streaming stopped');
});

test('pausing also queues an already-waiting print when all stream slots are busy', async t => {
  const f = fixture(t, { maxStreams: 1 });
  f.report('x1c', { gcode_state: 'RUNNING', subtask_id: 'busy1', subtask_name: 'Streaming' });
  await f.step();
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'waiting1', subtask_name: 'Waiting' });
  await f.step();
  f.controller.setAutomation('paused');
  f.report('h2c', { gcode_state: 'FINISH', subtask_id: 'waiting1', mc_percent: 100 });
  assert.equal(f.controller.snapshot().queue.length, 1);
  f.controller.setAutomation('running');
  await f.step();
  assert.equal(f.counts.posted, 1);
});

test('a progress reset after a missed finish starts a fresh local-file job', async t => {
  const f = fixture(t);
  f.report('x1c', { gcode_state: 'RUNNING', gcode_file: 'fixture.gcode', mc_percent: 95 });
  await f.step();
  const first = f.store.active('x1c');
  f.live('x1c');
  await f.step();
  f.report('x1c', { gcode_state: 'RUNNING', gcode_file: 'fixture.gcode', mc_percent: 0 });
  assert.notEqual(f.store.active('x1c').id, first.id);
  assert.equal(f.store.job(first.id).outcome, 'Ended · next print detected');
  await f.step();
  await f.step();
  assert.equal(f.store.active('x1c').broadcastId, 'event2');
});

test('one controller holds the data folder and releases it on close', async t => {
  const f = fixture(t);
  assert.throws(() => new Store(f.dir, testVault), /already has this data folder open/);
  await f.restart();
  assert.ok(f.store.get('config'));
});

test('playlist archiving retries after restart without holding up Discord or the next broadcast', async t => {
  const f = fixture(t, { youtubePlaylistId: 'PL-fixture-playlist' });
  let attempts = 0;
  f.youtube.archive = async (job, beforeInsert) => {
    assert.equal(job.youtubePlaylistId, 'PL-fixture-playlist');
    assert.equal(job.broadcastLife, 'complete');
    assert.equal(job.privacy, 'unlisted');
    if (attempts++ === 0) {
      beforeInsert();
      throw new ServiceError('YouTube', 502);
    }
    // The first request succeeded remotely and its response was lost.
    assert.ok(job.playlistAttemptAt);
  };
  f.report('x1c', { gcode_state: 'RUNNING', subtask_id: '123', subtask_name: 'Wall Mount Bracket' });
  await f.step();
  const first = f.store.active('x1c');
  f.live('x1c');
  await f.step();
  await f.step();
  assert.equal(attempts, 0);
  f.report('x1c', { gcode_state: 'FINISH', subtask_id: '123', mc_percent: 100 });
  await f.step();
  await f.step();
  assert.equal(attempts, 1);
  assert.equal(f.store.job(first.id).discordDone, true);
  assert.equal(f.store.job(first.id).settled, false);

  await f.restart();
  f.report('x1c', { gcode_state: 'RUNNING', subtask_id: '456', subtask_name: 'Second print' });
  await f.step();
  await f.step();
  assert.equal(attempts, 2);
  assert.equal(f.store.job(first.id).playlistDone, true);
  assert.equal(f.store.job(first.id).settled, true);
  assert.equal(f.store.active('x1c').broadcastId, 'event2');
});

test('printer errors update and clear the same announcement immediately', async t => {
  const f = fixture(t);
  f.report('h2c', { gcode_state: 'RUNNING', subtask_id: 'alert', subtask_name: 'Bracket' });
  await f.step();
  f.live('h2c');
  await f.step();
  await f.step();
  const messageId = f.store.active('h2c').discordMessageId;
  const baseline = f.counts.edited;
  f.report('h2c', { print_error: 0x07008011 });
  await f.step();
  assert.equal(f.store.active('h2c').discordErrorCode, '07008011');
  f.report('h2c', { mc_percent: 30 });
  await f.step();
  assert.equal(f.counts.edited, baseline + 1);
  f.report('h2c', { print_error: '0700_8012' });
  await f.step();
  assert.equal(f.store.active('h2c').discordErrorCode, '07008012');
  f.report('h2c', { print_error: 0 });
  await f.step();
  assert.equal(f.store.active('h2c').discordErrorCode, null);
  assert.equal(f.counts.edited, baseline + 3);
  assert.equal(f.counts.posted, 1);
  assert.equal(f.store.active('h2c').discordMessageId, messageId);
});

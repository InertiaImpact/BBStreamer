import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants, setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';
import { configured, readConfig, streamProfile } from './config.mjs';
import { YouTube, watchUrl } from './integrations.mjs';
import { Encoders, encode, openOverlay, previewOverlay } from './media.mjs';
import { activeStates, differentJob, PrinterMonitor } from './printer.mjs';
import { readPlannedChanges } from './gcode-stats.mjs';
import { isProfile } from './project-title.mjs';

const staleMs = 90000;
const offlineGraceMs = 90000;
const idleGraceMs = 15000;
const createGraceMs = 120000;

function jobProgress(report, job) {
  return {
    printName: job?.projectTitle ?? report.name ?? job?.printName ?? null,
    printError: report.printError ?? null,
    identity: Object.fromEntries(Object.entries(report.identity).map(([key, value]) => [key, value ?? job?.identity?.[key] ?? null])),
    progress: report.progress ?? job?.progress ?? null,
    remaining: report.remaining ?? job?.remaining ?? null,
    layer: report.layer ?? job?.layer ?? null,
    layers: report.layers ?? job?.layers ?? null,
  };
}

function remoteState(broadcast) {
  return broadcast?.status?.lifeCycleStatus ?? (broadcast ? 'created' : 'removed');
}

const remoteEnded = state => ['complete', 'revoked', 'removed'].includes(state);

export class Controller {
  constructor({ store, youtube, discord, caFile, monitor = options => new PrinterMonitor(options),
    media = { openOverlay, encode, previewOverlay, encoders: new Encoders(), platform: process.platform }, now = Date.now, plannedChanges = readPlannedChanges }) {
    Object.assign(this, { store, youtube, discord, caFile, monitor, media, now, plannedChanges });
    this.views = new Map();
    this.sessions = new Map();
    this.snapshots = new Map();
    this.modelGifs = new Map();
    this.work = new Map();
    this.retries = new Map();
    this.nextYouTubePoll = new Map();
    this.avoidEncoders = new Map();
    this.events = store.activity();
  }

  start() {
    this.applyConfig(readConfig(this.store.get('config')));
    this.automationMode = this.store.get('automationMode') || (this.config.automatic ? 'running' : 'stopped');
    this.timer = setInterval(() => this.tick(), 3000);
  }

  setAutomation(mode) {
    if (!['running', 'paused', 'stopped'].includes(mode)) throw new Error('Choose a valid streaming mode.');
    if (mode === 'running' && !this.store.credentials.google) throw new Error('Connect YouTube in Settings before starting streaming.');
    this.automationMode = mode;
    this.store.set('automationMode', mode);
    if (mode === 'paused') {
      for (const job of this.store.unsettled()) {
        if (!job.endedAt && !job.channelId && !job.ignored) this.store.patchJob(job.id, { queued: true });
      }
    }
    if (mode === 'stopped') {
      for (const job of this.store.unsettled()) {
        if (job.queuedCompletion) this.store.patchJob(job.id, { queuedCompletion: false, settled: true, ignored: true });
        else if (!job.endedAt && (job.channelId || this.sessions.has(job.id))) {
          this.store.patchJob(job.id, { ignored: true });
          this.finish(this.store.job(job.id), 'Streaming stopped');
        } else if (!job.endedAt) this.store.patchJob(job.id, { ignored: true });
      }
    }
    this.log(mode === 'running' ? 'Streaming resumed' : mode === 'paused' ? 'Streaming paused · new prints will be queued' : 'Streaming stopped · queued prints canceled');
    this.tick();
  }

  cancelQueued(id) {
    const job = this.store.job(id);
    if (!job || job.ignored || job.channelId || (!job.queuedCompletion && job.endedAt)) throw new Error('This print is no longer queued.');
    this.store.patchJob(id, { ignored: true, queuedCompletion: false, ...(job.endedAt ? { settled: true } : {}) });
    this.log(`${job.printerName} · Queued stream canceled`);
  }

  log(message, url = null) {
    const at = this.now();
    this.store.addActivity(at, message, url);
    this.events.unshift({ at, message, url });
    this.events.length = Math.min(this.events.length, 100);
  }

  applyConfig(config) {
    this.config = config;
    this.retries.clear();
    this.media.encoders.clear();
    this.avoidEncoders.clear();
    for (const [id, view] of this.views) {
      if (Object.hasOwn(config.printers, id)) continue;
      this.views.delete(id);
      view.monitor?.close();
      const job = this.store.active(id);
      if (job) this.finish(job, 'Printer removed');
      if (this.previewing?.printer === id) this.previewing.abort.abort();
    }
    for (const [id, printer] of Object.entries(config.printers)) {
      const code = this.store.credentials.printers?.[id];
      const key = JSON.stringify([printer.host, printer.port, printer.serial, printer.fingerprint, code]);
      const view = this.views.get(id);
      if (view?.key === key) continue;
      view?.monitor?.close();
      const job = this.store.active(id);
      if (job && (!configured(printer, code) || (job.serial && job.serial !== printer.serial))) {
        this.finish(job, 'Printer configuration changed');
      }
      const next = { key, connection: configured(printer, code) ? 'Connecting' : 'Set up printer', report: null };
      this.views.set(id, next);
      if (!configured(printer, code)) continue;
      next.monitor = this.monitor({
        printer, code,
        onStatus: status => {
          if (this.closed || this.views.get(id) !== next) return;
          if (status === 'Connected') next.offlineAt = null;
          else if (next.connection !== status) next.offlineAt ??= this.now();
          if (next.connection !== status) {
            next.connection = status;
            this.log(`${this.config.printers[id].name} · ${status}`);
          }
        },
        onReport: report => {
          if (!this.closed && this.views.get(id) === next) this.observe(id, report);
        },
      });
    }
  }

  observe(id, report) {
    const view = this.views.get(id);
    view.report = report;
    let job = this.store.active(id);
    if (activeStates.has(report.state)) {
      if (job && (differentJob(job, report) || this.sameFileRestart(job, report, view) || ['Canceled', 'Failed'].includes(view.failed?.report.outcome))) {
        this.store.transaction(() => {
          this.finish(job, view.failed?.report.outcome ?? 'Ended · next print detected', view.failed?.report);
          this.createJob(id, report);
        });
        job = null;
      } else if (!job && (report.name || ['RUNNING', 'PAUSE'].includes(report.state))) {
        this.createJob(id, report);
      }
      view.idleAt = null;
      view.failed = null;
      if (!job) return;
      const fields = jobProgress(report, job);
      if (report.state !== job.printState || fields.printName !== job.printName ||
          fields.printError !== job.printError ||
          Object.keys(fields.identity).some(key => fields.identity[key] !== job.identity?.[key]) ||
          this.now() - job.observedAt >= 10000) {
        this.store.patchJob(job.id, { ...fields, printState: report.state, observedAt: report.observedAt });
      }
      return;
    }
    if (!job) return;
    if (report.outcome && !differentJob(job, report)) {
      if (report.state === 'FAILED') {
        view.failed = { report, at: view.failed?.at ?? this.now() };
      } else {
        this.finish(job, report.outcome, report);
      }
    } else if (report.explicitState === 'IDLE' || (report.outcome && differentJob(job, report))) {
      view.idleAt ??= this.now();
    }
  }

  sameFileRestart(job, report, view) {
    if (report.identity.subtask || report.identity.started || view.failed) return false;
    return report.explicitState === 'PREPARE' && job.printState !== 'PREPARE' &&
      (job.progress ?? 0) >= 10 && report.progress != null && report.progress <= 2;
  }

  createJob(id, report) {
    const printer = this.config.printers[id];
    const previous = this.store.latestForPrinter(id);
    const job = this.store.saveJob({
      id: randomUUID(), printer: id, printerName: printer.name, serial: printer.serial,
      startedAt: this.now(), observedAt: report.observedAt, printState: report.state,
      ...jobProgress(report), previousJobId: previous?.id || null, settled: false, ignored: this.automationMode === 'stopped', queued: this.automationMode === 'paused',
    });
    this.log(`${job.printerName} · Print detected`);
    return job;
  }

  finish(job, outcome, report) {
    const frame = this.sessions.get(job.id)?.media?.snapshot?.();
    if (frame?.length) this.snapshots.set(job.id, frame);
    const queuedCompletion = Boolean(job.queued && !job.ignored && !job.channelId && this.automationMode === 'paused');
    this.store.patchJob(job.id, {
      ...(report ? jobProgress(report, job) : {}),
      endedAt: this.now(), outcome, queuedCompletion, settled: !job.channelId && !queuedCompletion,
    });
    this.nextYouTubePoll.delete(job.id);
    this.retries.delete(`YouTube:${job.id}`);
    this.stopSession(job.id);
    this.log(`${job.printerName} · ${outcome}`);
  }

  fresh(view) {
    return view?.connection === 'Connected' && view.report && this.now() - view.report.observedAt < staleMs;
  }

  refreshPrinters() {
    for (const [id, view] of this.views) {
      if (view.failed && this.now() - view.failed.at >= 2500) {
        const job = this.store.active(id);
        if (job) this.finish(job, view.failed.report.outcome, view.failed.report);
        view.failed = null;
      }
      if (view.idleAt != null && this.fresh(view) && !activeStates.has(view.report.state) &&
          this.now() - view.idleAt >= idleGraceMs) {
        const job = this.store.active(id);
        if (job) this.finish(job, 'Ended · printer reported no active print');
        view.idleAt = null;
      }
      if (view.monitor && this.now() >= (view.nextRefresh ?? 0) && (
        view.idleAt != null || view.connection === 'Waiting for telemetry' ||
        (view.connection === 'Connected' && this.now() - (view.report?.observedAt ?? 0) > 45000)
      )) {
        view.monitor.pushAll();
        view.nextRefresh = this.now() + 20000;
      }
    }
  }

  tick() {
    if (this.closed) return;
    this.refreshPrinters();
    const busy = new Set();
    for (let job of this.store.unsettled()) {
      if (!job.endedAt && !Object.hasOwn(this.config.printers, job.printer)) {
        this.finish(job, 'Printer removed');
        job = this.store.job(job.id);
      }
      if (job.endedAt) {
        if (job.queuedCompletion) {
          if (this.automationMode === 'running') this.run('Discord', job, () => this.announceQueuedCompletion(job));
          continue;
        }
        this.stopSession(job.id);
        if (!job.youtubeDone && job.channelId) {
          busy.add(`${job.printer}:${job.channelId}`);
          if (this.now() >= (this.nextYouTubePoll.get(job.id) ?? 0)) this.run('YouTube', job, () => this.finalize(job));
        }
        if (!job.discordDone && (job.youtubeDone || job.liveAt)) this.run('Discord', job, () => this.announce(job));
        const archivePending = job.youtubeDone && job.broadcastLife === 'complete' && job.liveAt &&
          job.youtubePlaylistId && !job.playlistDone;
        if (archivePending) this.run('Playlist', job, () => this.archive(job));
        if ((!job.channelId || job.youtubeDone) && (!job.discordChannel || job.discordDone) && !archivePending) {
          this.store.patchJob(job.id, { settled: true });
          this.nextYouTubePoll.delete(job.id);
          this.avoidEncoders.delete(job.id);
        }
        continue;
      }

      const view = this.views.get(job.printer);
      const channel = job.channelId || this.store.credentials.google?.channel.id;
      const fresh = this.fresh(view) && activeStates.has(view.report.state);
      if (fresh && !job.ignored && job.discordChannel && !this.modelGifs.has(job.id) && job.identity?.subtask &&
          this.config.printers[job.printer]?.overlay) {
        this.run('Discord model', job, async () => {
          const args = JSON.stringify({ overlay: this.config.printers[job.printer].overlay,
            task: job.identity.task, subtask: job.identity.subtask });
          const child = spawn(process.env.BBSTREAMER_NODE_BIN || process.execPath,
            [fileURLToPath(new URL('./discord-model.mjs', import.meta.url)), args],
            { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
          try { setPriority(child.pid, constants.priority.PRIORITY_LOW); } catch {}
          const chunks = []; let size = 0;
          const timer = setTimeout(() => child.kill(), 120000);
          try {
            for await (const chunk of child.stdout) {
              size += chunk.length;
              if (size > 8 * 1024 * 1024) { child.kill(); throw Error('Model preview is too large'); }
              chunks.push(chunk);
            }
            const code = await new Promise(resolve => child.exitCode !== null ? resolve(child.exitCode) : child.once('close', resolve));
            if (code !== 0 || !size) throw Error('Model preview unavailable');
            const current = this.store.job(job.id);
            if (!current || current.endedAt) return;
            this.modelGifs.set(job.id, Buffer.concat(chunks));
            this.store.patchJob(job.id, { discordUpdatedAt: 0 });
          } finally { clearTimeout(timer); }
        });
      }
      if (fresh && !job.ignored && this.resolveTitle && isProfile(job.printName) &&
          job.identity?.subtask && (view.titleJob !== job.id || view.titleAttempts < 4)) {
        this.run('Project title', job, async () => {
          view.titleAttempts = view.titleJob === job.id ? view.titleAttempts + 1 : 1;
          view.titleJob = job.id;
          let title;
          try { title = await this.resolveTitle(job); }
          catch { throw Error('Could not verify the current 3MF project name.'); }
          const current = this.store.job(job.id);
          if (!current || current.endedAt || current.printName !== job.printName) return;
          if (!title) { view.titleAttempts = 4; return; }
          this.store.patchJob(job.id, { printName: title, projectTitle: title, profileName: job.printName });
          this.log(job.printerName + ' · Project title read from the print file');
        });
      }
      if (job.projectTitle && job.liveAt && job.broadcastId && !job.remoteClosed && !job.titleSynced) {
        this.run('YouTube title', job, async () => {
          await this.youtube.syncTitle(job);
          this.store.patchJob(job.id, { titleSynced: true });
        });
      }
      if (fresh && !job.ignored && !job.plannedChanges && this.config.printers[job.printer]?.overlay) {
        this.run('Print stats', job, async () => {
          const current = this.store.job(job.id);
          if (!current || current.plannedChanges) return;
          const stats = await this.plannedChanges(this.config.printers[job.printer].overlay, current);
          if (this.store.job(job.id)) this.store.patchJob(job.id, { plannedChanges: stats });
        });
      }
      if (!fresh && this.now() - (view?.offlineAt ?? view?.report?.observedAt ?? job.observedAt) >= offlineGraceMs) {
        this.stopSession(job.id);
      }
      if (!job.ignored && (this.automationMode === 'running' || job.channelId) && !job.remoteClosed && !busy.has(`${job.printer}:${channel}`) && !this.previewing && fresh && this.now() - job.startedAt >= 2500) {
        const session = this.sessions.get(job.id);
        if (session?.media && !session.stopping) {
          if (this.now() >= (this.nextYouTubePoll.get(job.id) ?? 0)) {
            this.run('YouTube', job, () => this.checkBroadcast(job));
          }
        } else if (!session && this.config.printers[job.printer].overlay && this.sessions.size < this.config.maxStreams &&
            channel && (job.channelId || this.automationMode === 'running')) {
          this.run('YouTube', job, async () => {
            const latest = this.store.job(job.id);
            if (this.sessions.size >= this.config.maxStreams || this.previewing || latest.endedAt || latest.ignored || (this.automationMode !== 'running' && !latest.channelId)) return;
            if (!job.channelId) {
              job = this.store.patchJob(job.id, {
                channelId: this.store.credentials.google.channel.id, privacy: this.config.privacy,
                youtubePlaylistId: this.config.youtubePlaylistId || null,
                discordChannel: this.config.discordChannel || null,
              });
            }
            await this.startSession(job);
          });
        }
      }
      if (job.liveAt && job.discordChannel) this.run('Discord', job, () => this.announce(job));
    }
  }

  run(lane, job, action) {
    const key = `${lane}:${job.id}`;
    if (this.work.has(key) || this.now() < (this.retries.get(key)?.at ?? 0)) return;
    const promise = Promise.resolve().then(() => {
      if (this.closed) return;
      // The two printers can reach this point in the same tick. startSession rechecks capacity.
      return action();
    }).then(() => this.retries.delete(key)).catch(error => {
      if (!this.closed && error.name !== 'AbortError') this.backoff(lane, job, error);
    }).finally(() => this.work.delete(key));
    this.work.set(key, promise);
  }

  backoff(lane, job, error) {
    const key = `${lane}:${job.id}`;
    const previous = this.retries.get(key);
    const failures = (previous?.failures ?? 0) + 1;
    const delay = Math.min(300000, 3000 * 2 ** Math.min(failures, 7));
    const quota = /quotaExceeded|dailyLimitExceeded/.test(error.reason ?? '') ? 1800000 : 0;
    const message = error.message || 'Connection interrupted.';
    this.retries.set(key, { at: this.now() + Math.max(delay, quota, error.retryMs ?? 0), message, failures });
    if (previous?.message !== message) this.log(`${job.printerName} · ${lane} · ${message}`);
  }

  assertRunning(job, session) {
    if (this.closed || this.store.job(job.id).endedAt || session.abort.signal.aborted) {
      throw new DOMException('Capture stopped.', 'AbortError');
    }
  }

  async startSession(job) {
    const overlay = this.config.printers[job.printer]?.overlay;
    if (this.sessions.size >= this.config.maxStreams || this.sessions.has(job.id) ||
        [...this.sessions.values()].some(session => session.printer === job.printer) ||
        !overlay || this.previewing || this.store.job(job.id).endedAt) return;
    const config = { ...this.config, overlay };
    const profile = streamProfile(config);
    const session = { printer: job.printer, abort: new AbortController() };
    this.sessions.set(job.id, session);
    try {
      const encoder = await this.media.encoders.choose(config, profile, this.avoidEncoders.get(job.id));
      this.assertRunning(job, session);
      const printer = config.printers[job.printer];
      const code = this.store.credentials.printers?.[job.printer];
      const direct = this.media.platform === 'linux' && profile.fps === 30 &&
        job.printer === 'h2c' && overlay === 'http://127.0.0.1:8081/live' &&
        printer.host && code;
      const camera = direct ? { host: printer.host, code } : null;
      session.overlay = await this.media.openOverlay(config, config.overlay, profile, session.abort.signal, camera);
      this.assertRunning(job, session);
      if (camera && !session.overlay.direct) throw new Error('Direct camera overlay is unavailable. Retrying direct capture.');
      const key = `ingest:${job.channelId}:${job.printer}`;
      let installation = this.store.get('installation');
      if (!installation) {
        installation = randomUUID().slice(0, 12);
        this.store.set('installation', installation);
      }
      const stream = await this.youtube.ensureIngest(job.channelId, `BBStreamer ${installation} ${job.printer.toUpperCase()}`, this.store.get(key));
      this.store.set(key, stream.id);
      const destination = YouTube.destination(stream);
      this.assertRunning(job, session);
      job = this.store.patchJob(job.id, { ingestId: stream.id });

      let broadcast = job.broadcastId ? await this.youtube.broadcast(job) : await this.findOrCreate(job, session);
      job = this.saveBroadcast(job, broadcast);
      this.assertRunning(job, session);
      if (job.remoteClosed) return;

      const bound = broadcast?.contentDetails?.boundStreamId;
      if (bound && bound !== job.ingestId && !['created', 'ready'].includes(job.broadcastLife)) {
        throw new Error('The active YouTube broadcast is bound to another ingest stream.');
      }
      if (bound !== job.ingestId) {
        broadcast = await this.youtube.bind(job);
        job = this.saveBroadcast(job, broadcast);
        this.assertRunning(job, session);
      }

      const info = await session.overlay.inspect();
      this.assertRunning(job, session);
      session.media = this.media.encode({
        overlay: session.overlay, config, profile, encoder, destination, caFile: this.caFile, camera,
        isPrinting: () => this.views.get(job.printer)?.report?.state === 'RUNNING',
        onRecovery: reason => {
          const view = this.views.get(job.printer);
          if (view) {
            view.lastRecovery = { at: this.now(), reason };
            view.recoveries = [...(view.recoveries || []).filter(at => this.now() - at < 600000), this.now()];
          }
          this.log(`${job.printerName} · ${reason}`, watchUrl(job.broadcastId));
        },
        onError: error => {
          if (this.closed || this.sessions.get(job.id) !== session || session.stopping) return;
          if (camera) this.log('Direct video interrupted. Reconnecting to the printer camera.');
          const recoveries = this.views.get(job.printer)?.recoveries || [];
          const repeated = recoveries.filter(at => this.now() - at < 600000).length;
          if (repeated >= 3) error.retryMs = Math.min(180000, 15000 * 2 ** Math.min(repeated - 3, 4));
          if (error.fallback && config.encoder === 'auto') {
            const avoid = this.avoidEncoders.get(job.id) ?? new Set();
            avoid.add(encoder);
            this.avoidEncoders.set(job.id, avoid);
          }
          this.backoff('YouTube', job, error);
          this.stopSession(job.id);
        },
      });
      Object.assign(session.media.metrics, { camera: info?.camera, toolpath: info?.toolpath });
      session.startedAt = this.now();
      this.nextYouTubePoll.set(job.id, this.now() + 3000);
      this.log(`${job.printerName} · Encoder started using ${encoder}`);
    } finally {
      if (!session.media) {
        try { await session.overlay?.stop(); }
        finally { if (this.sessions.get(job.id) === session) this.sessions.delete(job.id); }
      }
    }
  }

  async findOrCreate(job, session) {
    if (job.insertAttemptAt) {
      const found = await this.youtube.findBroadcast(job);
      if (found) return found;
      const remaining = createGraceMs - (this.now() - job.insertAttemptAt);
      if (remaining > 0) {
        const error = new Error('Checking whether YouTube created the scheduled broadcast.');
        error.retryMs = remaining;
        throw error;
      }
    }
    this.assertRunning(job, session);
    job = this.store.patchJob(job.id, { insertAttemptAt: this.now() });
    try {
      const broadcast = await this.youtube.insertBroadcast(job);
      if (!broadcast?.id) throw new Error('YouTube returned no broadcast ID. Checking for the scheduled broadcast.');
      return broadcast;
    } catch (error) {
      if (error.uncertain === false) this.store.patchJob(job.id, { insertAttemptAt: null });
      throw error;
    }
  }

  saveBroadcast(job, broadcast) {
    const state = remoteState(broadcast);
    const latest = this.store.job(job.id);
    const actualStart = Date.parse(broadcast?.snippet?.actualStartTime);
    return this.store.patchJob(job.id, {
      broadcastId: broadcast?.id || latest.broadcastId,
      broadcastLife: state,
      liveAt: latest.liveAt || (Number.isFinite(actualStart) ? actualStart : state === 'live' ? this.now() : null),
      remoteClosed: remoteEnded(state),
    });
  }

  async checkBroadcast(job) {
    const broadcast = await this.youtube.broadcast(job);
    const current = this.saveBroadcast(job, broadcast);
    if (current.remoteClosed) {
      this.stopSession(job.id);
      this.log(`${job.printerName} · YouTube broadcast closed`);
      return;
    }
    const live = current.broadcastLife === 'live';
    if (live && !job.liveAt) this.log(`${job.printerName} · Broadcast live on YouTube`, watchUrl(job.broadcastId));
    this.nextYouTubePoll.set(job.id, this.now() + (live ? 60000 : 10000));
    const session = this.sessions.get(job.id);
    if (live && session?.media && !session.stopping && current.ingestId &&
        this.now() - session.startedAt > 90000) {
      let stream;
      try { stream = await this.youtube.stream(current.channelId, current.ingestId); }
      catch (error) { session.youtubeInactiveAt = null; throw error; }
      if (this.sessions.get(job.id) !== session || session.stopping || this.store.job(job.id)?.endedAt) return;
      const state = stream?.status?.streamStatus;
      session.youtubeIngest = { state: state || 'unknown', checkedAt: this.now() };
      if (state === 'inactive' || state === 'error') {
        session.youtubeInactiveAt ??= this.now();
        if (this.now() - session.youtubeInactiveAt >= 60000) {
          this.stopSession(job.id);
          throw new Error('YouTube stopped receiving the stream. Reconnecting the existing broadcast.');
        }
        this.nextYouTubePoll.set(job.id, this.now() + 20000);
      } else session.youtubeInactiveAt = null;
    }
    if (live || !session?.media || this.now() - session.startedAt <= 90000) return;
    if (current.broadcastLife === 'ready') {
      const stream = await this.youtube.stream(job.channelId, current.ingestId);
      if (stream?.status?.streamStatus === 'active' && !this.store.job(job.id).endedAt) {
        this.saveBroadcast(current, await this.youtube.goLive(current));
        return;
      }
    }
    if (this.now() - session.startedAt > 150000) {
      this.stopSession(job.id);
      throw new Error('YouTube did not take the broadcast live. Retrying the existing broadcast.');
    }
  }

  async finalize(job) {
    if (!job.broadcastId && job.insertAttemptAt) {
      const found = await this.youtube.findBroadcast(job);
      if (found) job = this.saveBroadcast(job, found);
      else if (this.now() - job.insertAttemptAt < createGraceMs) {
        const error = new Error('Checking whether YouTube created a broadcast before the print ended.');
        error.retryMs = createGraceMs - (this.now() - job.insertAttemptAt);
        throw error;
      }
    }
    if (!job.broadcastId || job.remoteClosed) {
      this.store.patchJob(job.id, { youtubeDone: true });
      return;
    }
    const remote = await this.youtube.broadcast(job);
    job = this.saveBroadcast(job, remote);
    if (job.remoteClosed) {
      this.store.patchJob(job.id, { youtubeDone: true });
      return;
    }
    if (['live', 'testing'].includes(job.broadcastLife)) {
      const result = await this.youtube.complete(job);
      this.nextYouTubePoll.set(job.id, this.now() + 6000);
      if (result?.status?.lifeCycleStatus === 'complete') {
        this.saveBroadcast(job, result);
        this.store.patchJob(job.id, { youtubeDone: true });
      }
      return;
    }
    if (['liveStarting', 'testStarting'].includes(job.broadcastLife)) {
      this.nextYouTubePoll.set(job.id, this.now() + 6000);
      return;
    }
    if (['created', 'ready'].includes(job.broadcastLife) && !job.liveAt) {
      try { await this.youtube.remove(job); }
      catch (error) { if (error.status !== 404) throw error; }
      this.store.patchJob(job.id, { youtubeDone: true, remoteClosed: true, broadcastLife: 'removed' });
      return;
    }
    throw new Error('YouTube is still changing the broadcast state. Checking again.');
  }

  async archive(job) {
    await this.youtube.archive(job, () => {
      const wait = job.playlistAttemptAt ? 30000 - (this.now() - job.playlistAttemptAt) : 0;
      if (wait > 0) {
        const error = new Error('Checking whether YouTube already added the replay to the playlist.');
        error.retryMs = wait;
        throw error;
      }
      this.store.patchJob(job.id, { playlistAttemptAt: this.now() });
    });
    this.store.patchJob(job.id, { playlistDone: true });
    this.log(`${job.printerName} · Replay added to YouTube playlist`, watchUrl(job.broadcastId));
  }

  async announce(job) {
    job = this.store.job(job.id);
    if (!job.discordChannel || job.discordDone) return;
    if (job.endedAt && this.work.has(`Print stats:${job.id}`)) {
      await this.work.get(`Print stats:${job.id}`);
      job = this.store.job(job.id);
    }
    if (!job.liveAt) {
      if (job.endedAt && job.youtubeDone) this.store.patchJob(job.id, { discordDone: true });
      return;
    }
    const view = this.views.get(job.printer);
    const session = this.sessions.get(job.id);
    const label = job.outcome || (job.remoteClosed ? 'Broadcast ended · print ongoing' :
      !this.fresh(view) ? 'Printer connection interrupted' :
      !session?.media?.metrics.frames || session.stopping ? 'Stream reconnecting' :
      view.report.state === 'PAUSE' ? 'Print paused' : 'Live');
    const discordErrorCode = job.printError ?? null;
    const streamWarning = !job.endedAt && (view?.recoveries || []).filter(at => this.now() - at < 600000).length >= 2;
    const token = this.store.credentials.discordToken;
    const youtubeEmoji = job.broadcastId ? await this.discord.youtubeEmoji?.(token) : null;
    if (job.discordMessageId && job.discordLabel === label && (job.discordErrorCode ?? null) === discordErrorCode && Boolean(job.discordStreamWarning) === streamWarning && !job.endedAt &&
        (!job.projectTitle || job.discordTitle === job.projectTitle) &&
        (!youtubeEmoji || job.discordYoutubeEmoji === youtubeEmoji.id) && this.now() - job.discordUpdatedAt < 600000) return;
    const image = session?.media?.snapshot?.() || this.snapshots.get(job.id);
    if (image?.length) this.snapshots.set(job.id, image);
    const bot = await this.discord.botId(token);
    if (job.discordBotId && job.discordBotId !== bot) throw new Error('Reconnect the Discord bot that owns this print announcement.');
    if (!job.discordMessageId) job = await this.reuseRetryAnnouncement(job, bot, token);
    if (!job.discordMessageId) {
      const found = job.discordAttemptAt ? await this.discord.findMessage(job, token) : null;
      if (found) job = this.store.patchJob(job.id, { discordMessageId: found.id });
      else {
        job = this.store.patchJob(job.id, { discordBotId: bot, discordAttemptAt: job.discordAttemptAt || this.now() });
        const posted = await this.discord.post(job, this.discord.payload({ ...job, streamWarning }, label, Boolean(image), this.modelGifs.has(job.id)), token, image, this.modelGifs.get(job.id));
        if (!posted?.id) throw new Error('Discord returned no message ID. Checking channel history.');
        this.store.patchJob(job.id, {
          discordMessageId: posted.id, discordTitle: job.printName, discordLabel: label, discordErrorCode, discordStreamWarning: streamWarning, discordYoutubeEmoji: youtubeEmoji?.id, discordUpdatedAt: this.now(), discordDone: Boolean(job.endedAt),
        });
        this.log(`${job.printerName} · Discord announcement posted`);
        return;
      }
    }
    try { await this.discord.edit(job, this.discord.payload({ ...job, streamWarning }, label, Boolean(image), this.modelGifs.has(job.id)), token, image, this.modelGifs.get(job.id)); }
    catch (error) {
      if (error.status !== 404) throw error;
      if (job.reusedDiscordFrom) {
        job = this.store.patchJob(job.id, { discordMessageId: null, reusedDiscordFrom: null, discordAttemptAt: this.now() });
        const posted = await this.discord.post(job, this.discord.payload({ ...job, streamWarning }, label, Boolean(image), this.modelGifs.has(job.id)), token, image, this.modelGifs.get(job.id));
        if (!posted?.id) throw new Error('Discord returned no message ID. Checking channel history.');
        job = this.store.patchJob(job.id, { discordMessageId: posted.id });
      }
    }
    this.store.patchJob(job.id, { discordTitle: job.printName, discordLabel: label, discordErrorCode, discordStreamWarning: streamWarning, discordYoutubeEmoji: youtubeEmoji?.id, discordUpdatedAt: this.now(), discordDone: Boolean(job.endedAt) });
    if (job.endedAt) { this.snapshots.delete(job.id); this.modelGifs.delete(job.id); }
  }

  async reuseRetryAnnouncement(job, bot, token) {
    if (!job.previousJobId || !job.printName?.trim()) return job;
    const pending = this.work.get(`Discord:${job.previousJobId}`);
    if (pending) await pending;
    const current = this.store.job(job.id);
    let previous = this.store.job(job.previousJobId);
    if (!current || current.discordMessageId || !previous || !['Canceled', 'Failed'].includes(previous.outcome) ||
        !previous.printName?.trim() || previous.printName.trim() !== current.printName?.trim() ||
        (previous.discordChannel || this.config.discordChannel) !== current.discordChannel ||
        (previous.discordBotId && previous.discordBotId !== bot) || previous.discordSupersededBy) return current || job;
    if (!previous.discordMessageId && previous.discordAttemptAt && previous.discordBotId) {
      const found = await this.discord.findMessage(previous, token);
      if (found?.id) previous = this.store.patchJob(previous.id, { discordMessageId: found.id });
    }
    if (!previous.discordMessageId) {
      this.store.patchJob(previous.id, { discordSupersededBy: current.id, discordDone: true,
        queuedCompletion: false, ...(previous.channelId ? {} : { settled: true }) });
      return current;
    }
    if (previous.discordBotId !== bot) return current;
    this.store.transaction(() => {
      this.store.patchJob(previous.id, { discordSupersededBy: current.id, discordDone: true });
      this.store.patchJob(current.id, { discordMessageId: previous.discordMessageId, discordBotId: bot, reusedDiscordFrom: previous.id, discordLabel: null });
    });
    this.log(`${current.printerName} · Reusing previous print’s Discord announcement`);
    return this.store.job(current.id);
  }

  async announceQueuedCompletion(job) {
    job = this.store.job(job.id);
    if (!job?.queuedCompletion || this.automationMode !== 'running') return;
    if (this.work.has(`Print stats:${job.id}`)) {
      await this.work.get(`Print stats:${job.id}`);
      job = this.store.job(job.id);
      if (!job?.queuedCompletion || this.automationMode !== 'running') return;
    }
    const channel = job.discordChannel || this.config.discordChannel;
    if (!channel || !this.store.credentials.discordToken) {
      this.store.patchJob(job.id, { queuedCompletion: false, settled: true });
      this.log(`${job.printerName} · Queued print finished; Discord is not configured`);
      return;
    }
    job = this.store.patchJob(job.id, { discordChannel: channel });
    const token = this.store.credentials.discordToken;
    if (job.broadcastId) await this.discord.youtubeEmoji?.(token);
    const bot = await this.discord.botId(token);
    if (!job.discordMessageId) job = await this.reuseRetryAnnouncement(job, bot, token);
    if (job.discordMessageId) {
      try {
        await this.discord.edit(job, this.discord.payload(job, job.outcome || 'Completed'), token);
        this.store.patchJob(job.id, { queuedCompletion: false, discordDone: true, settled: true });
        this.log(`${job.printerName} · Queued print update posted to Discord`);
        return;
      } catch (error) {
        if (error.status !== 404 || !job.reusedDiscordFrom) throw error;
        job = this.store.patchJob(job.id, { discordMessageId: null, reusedDiscordFrom: null, discordAttemptAt: null });
      }
    }
    const found = job.discordAttemptAt ? await this.discord.findMessage({ ...job, discordBotId: bot }, token) : null;
    if (!found) {
      job = this.store.patchJob(job.id, { discordBotId: bot, discordAttemptAt: this.now() });
      const sent = await this.discord.post(job, this.discord.payload(job, job.outcome || 'Completed'), token);
      if (!sent?.id) throw new Error('Discord returned no message ID. Checking channel history.');
      job = this.store.patchJob(job.id, { discordMessageId: sent.id });
    }
    this.store.patchJob(job.id, { queuedCompletion: false, discordDone: true, settled: true });
    this.log(`${job.printerName} · Queued print update posted to Discord`);
  }

  stopSession(id) {
    const session = this.sessions.get(id);
    if (!session || session.stopping) return session?.stopping;
    session.abort.abort();
    if (!session.media) return;
    session.stopping = session.media.stop().catch(() => {
      this.log('The capture process reported an error while closing.');
    }).finally(() => {
      if (this.sessions.get(id) === session) this.sessions.delete(id);
    });
    return session.stopping;
  }

  preview(id) {
    const printer = this.config.printers[id];
    if (!printer?.overlay) throw new Error('Enter the BambuBoard /live URL for this printer in Settings.');
    if (this.previewing || this.sessions.size) throw new Error('Preview is available while the encoders are idle.');
    const abort = new AbortController();
    const promise = this.media.previewOverlay(this.config, printer, abort.signal)
      .finally(() => { this.previewing = null; });
    this.previewing = { printer: id, abort, promise };
    return promise;
  }

  snapshot() {
    const printers = Object.fromEntries(Object.entries(this.config.printers).map(([id, printer]) => {
      const view = this.views.get(id);
      const job = this.store.active(id);
      const session = this.sessions.get(job?.id);
      const error = job && this.retries.get(`YouTube:${job.id}`);
      const discordError = job && this.retries.get(`Discord:${job.id}`);
      const phase = !job ? 'Idle' : job.ignored ? 'Not streaming' : !job.channelId && this.automationMode === 'paused' ? 'Queued' : job.remoteClosed ? 'Broadcast ended' :
        session?.media && !session.stopping ? job.broadcastLife === 'live' && session.media.metrics.frames > 0 ? 'On air' : 'Sending to YouTube' :
        session && !session.stopping ? 'Starting' :
        error ? 'Retrying' : printer.overlay && (this.automationMode === 'running' || job.channelId) ? 'Waiting to stream' : 'Monitoring';
      return [id, {
        name: printer.name, overlay: printer.overlay,
        connection: view.connection === 'Connected' && !this.fresh(view) ? 'Telemetry stale' : view.connection,
        observedAt: view.report?.observedAt, report: view.report && job?.projectTitle ?
          { ...view.report, name: job.projectTitle } : view.report, phase, job, metrics: session?.media?.metrics,
        error, discordError, lastRecovery: view.lastRecovery, youtubeIngest: session?.youtubeIngest,
        url: job?.broadcastId ? watchUrl(job.broadcastId) : null,
      }];
    }));
    return {
      printers, events: this.events, channel: this.store.credentials.google?.channel ?? null,
      automatic: this.config.automatic, streamCount: this.sessions.size, maxStreams: this.config.maxStreams,
      automationMode: this.automationMode,
      queue: this.store.unsettled().filter(job => !job.ignored && !job.channelId && (!job.endedAt || job.queuedCompletion)),
      recent: this.store.recent().filter(job => job.endedAt).slice(0, 8).map(job => ({
        ...job, url: job.liveAt && job.broadcastId ? watchUrl(job.broadcastId) : null,
        error: this.retries.get(`YouTube:${job.id}`) ?? this.retries.get(`Discord:${job.id}`) ??
          this.retries.get(`Playlist:${job.id}`),
      })),
    };
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const view of this.views.values()) view.monitor?.close();
    this.previewing?.abort.abort();
    await Promise.allSettled([
      this.previewing?.promise,
      ...[...this.sessions.keys()].map(id => this.stopSession(id)),
      ...this.work.values(),
    ]);
  }
}

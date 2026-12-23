const byId = id => document.getElementById(id);
const form = byId('config');
const fields = form.elements;
const cards = new Map();
const printerFields = new Map();
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
let config, csrf, snapshot, googleSaved, signInOnHost, configRevision, remoteBoard;
let polling = false;
let previewRun = 0;

const names = { SLICING: 'Slicing', PREPARE: 'Preparing', RUNNING: 'Printing', PAUSE: 'Paused' };
const codecs = { h264_nvenc: 'NVENC', h264_qsv: 'Quick Sync', h264_amf: 'AMF', libx264: 'Software' };

function notice(message, error = false) {
  const element = byId('notice');
  element.hidden = !message;
  element.textContent = message;
  element.classList.toggle('error', error);
}

async function api(path, body) {
  const response = await fetch('/api/' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-BB-CSRF': csrf }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function show(page) {
  byId('overview').hidden = page !== 'overview';
  byId('settings').hidden = page !== 'settings';
  for (const id of ['overview', 'settings']) {
    const button = byId('show-' + id);
    if (page === id) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function addCard(id) {
  const card = byId('printer-card').content.firstElementChild.cloneNode(true);
  card.querySelector('.preview-button').addEventListener('click', () => preview(id));
  card.querySelector('.local-overlay').addEventListener('click', () => preview(id));
  card.querySelector('.configure-overlay-on-pc').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await api('overlay/configure-on-pc', { printer: id });
      notice('The BambuBoard layout editor opened on the BBStreamer PC.');
    } catch (error) { notice(error.message, true); }
    finally { button.disabled = false; }
  });
  byId('printer-grid').append(card);
  cards.set(id, card);
  return card;
}

function addPrinterEditor(id, printer = { name: 'New printer', port: 8883 }, saved = false) {
  const editor = byId('printer-form').content.firstElementChild.cloneNode(true);
  const entries = Object.fromEntries([...editor.querySelectorAll('[data-field]')].map(field => [field.dataset.field, field]));
  for (const [key, field] of Object.entries(entries)) field.value = printer[key] ?? '';
  const heading = editor.querySelector('h3');
  const rename = () => { heading.textContent = entries.name.value.trim() || 'New printer'; };
  entries.name.addEventListener('input', rename);
  rename();
  entries.accessCode.placeholder = saved ? 'Saved · leave blank to keep' : '';
  editor.querySelector('.remove-printer').addEventListener('click', () => {
    const job = snapshot?.printers[id]?.job;
    if (job && !window.confirm(`Remove ${heading.textContent}? Saving your changes will end BBStreamer’s tracking of this print.`)) return;
    printerFields.delete(id);
    editor.remove();
  });
  byId('printer-settings').append(editor);
  printerFields.set(id, entries);
  return entries.name;
}

async function settings() {
  const data = await api('config');
  config = data.config;
  csrf = data.csrf;
  configRevision = data.revision;
  signInOnHost = data.signInOnHost;
  remoteBoard = data.remoteBoard;
  googleSaved = data.saved.google;
  byId('board-backup-scope').querySelector('[value="full"]').disabled = signInOnHost;
  if (signInOnHost && byId('board-backup-scope').value === 'full') byId('board-backup-scope').value = 'appearance';
  byId('board-backup-local-note').hidden = !signInOnHost;
  byId('youtube-signin-location').hidden = !data.signInOnHost;
  byId('youtube-connect').textContent = googleSaved ? 'Reconnect YouTube' : 'Connect YouTube';
  for (const key of Object.keys(config)) {
    if (key === 'printers' || !fields[key]) continue;
    if (fields[key].type === 'checkbox') fields[key].checked = config[key];
    else fields[key].value = config[key];
  }
  byId('printer-settings').replaceChildren();
  printerFields.clear();
  for (const [id, printer] of Object.entries(config.printers)) {
    addPrinterEditor(id, printer, data.saved.printers[id]);
  }
  fields.discordToken.value = '';
  fields.discordToken.placeholder = data.saved.discord ? 'Saved · leave blank to keep' : 'Optional';
}

function list(id, items, empty, makeItem) {
  const element = byId(id);
  element.replaceChildren();
  if (!items.length) {
    const row = document.createElement('li');
    row.className = 'empty';
    row.textContent = empty;
    element.append(row);
    return;
  }
  for (const item of items) {
    const row = document.createElement('li');
    makeItem(row, item);
    element.append(row);
  }
}

function draw(state) {
  snapshot = state;
  const activity = state.streamCount ? ` · ${state.streamCount} of ${state.maxStreams} capture slots in use` : '';
  byId('automation-summary').textContent = 'Manage your printers and broadcasts from one place.';
  const mode = state.automationMode;
  byId('automation-title').textContent = mode === 'paused' ? 'Streaming paused' : mode === 'stopped' ? 'Streaming stopped' : 'Streaming is on';
  byId('automation-detail').textContent = (mode === 'paused' ? 'New prints are queued; broadcasts already live keep running.' : mode === 'stopped' ? 'Prints are monitored but ignored for streaming.' : 'New prints start automatically when a slot is available.') + activity;
  byId('automation-run').textContent = mode === 'paused' ? 'Resume streaming' : 'Start streaming';
  byId('automation-run').hidden = mode === 'running';
  byId('automation-pause').hidden = mode !== 'running';
  byId('automation-stop').hidden = mode === 'stopped';
  byId('queue-panel').hidden = !state.queue?.length;
  byId('queue-count').textContent = `${state.queue?.length || 0} queued`;
  list('queue', state.queue || [], '', (row, job) => {
    row.className = 'queue-row';
    const info = document.createElement('div');
    info.textContent = `${job.printerName} · ${job.printName || '3D print'}`;
    const detail = document.createElement('small');
    detail.textContent = `${job.endedAt ? (job.outcome || 'Finished') + ' · ' : ''}${job.progress ?? 0}% · ${job.layer ?? '—'} / ${job.layers ?? '—'} layers`;
    info.append(detail);
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = 'Cancel';
    cancel.setAttribute('aria-label', `Cancel queued stream for ${job.printName || job.printerName}`);
    cancel.addEventListener('click', async () => {
      cancel.disabled = true;
      try { await api('automation/cancel', { id: job.id }); await refresh(); }
      catch (error) { notice(error.message, true); cancel.disabled = false; }
    });
    row.append(info, cancel);
  });
  byId('google-status').textContent = state.channel ? `Connected to ${state.channel.name}` : 'No channel connected';
  for (const [id, card] of cards) {
    if (Object.hasOwn(state.printers, id)) continue;
    card.remove();
    cards.delete(id);
  }
  const printers = Object.entries(state.printers);
  byId('no-printers').hidden = printers.length > 0;
  for (const [id, printer] of printers) {
    const card = cards.get(id) ?? addCard(id);
    const { connection, report, phase, job, metrics, error, discordError, url, overlay, lastRecovery, youtubeIngest } = printer;
    const set = (selector, value) => { card.querySelector(selector).textContent = value; };
    set('h2', printer.name);
    set('.connection', connection);
    set('.pill', phase);
    card.querySelector('.pill').classList.toggle('live', phase === 'On air');
    set('.print-name', job?.printName ?? (job ? '3D print' : 'No active print'));
    set('.print-state', job ? names[report?.state] ?? names[job.printState] ?? 'Print detected' : 'Print progress');
    const percent = job ? report?.progress ?? job.progress : null;
    set('.percent', percent == null ? '—' : `${percent}%`);
    card.querySelector('progress').value = percent ?? 0;
    const layer = job ? report?.layer ?? job.layer : null;
    const layers = job ? report?.layers ?? job.layers : null;
    const remaining = job ? report?.remaining ?? job.remaining : null;
    set('.layer', layer == null ? '—' : layers ? `${layer} / ${layers}` : layer);
    set('.remaining', remaining == null ? '—' : remaining >= 60 ? `${Math.floor(remaining / 60)} h ${remaining % 60} m` : `${remaining} min`);
    set('.encoder', metrics?.encoder ? codecs[metrics.encoder] : '—');
    const health = [metrics?.captureFps ? `${metrics.captureFps} fps ${metrics.direct ? 'overlay' : 'capture'}` : '',
      metrics?.modelFps ? `${metrics.modelFps} fps model` : '',
      metrics?.recentFps != null ? `${metrics.recentFps} fps encoded (10s)` :
        metrics?.fps ? `${Math.round(metrics.fps)} fps encoded` : '',
      metrics?.cameraFrozen ? 'Camera · image unchanged' : metrics?.camera ? `Camera · ${metrics.camera}` : '',
      youtubeIngest ? `YouTube ingest · ${youtubeIngest.state}` : '',
      metrics?.lastOutputFrameAt ? `Last output frame · ${new Date(metrics.lastOutputFrameAt).toLocaleTimeString()}` : '',
      job?.discordChannel ? `Discord · ${discordError ? 'retrying' : job.discordUpdatedAt ? 'updated ' + new Date(job.discordUpdatedAt).toLocaleTimeString() : 'waiting'}` : 'Discord · not configured',
      lastRecovery ? `Last recovery · ${new Date(lastRecovery.at).toLocaleTimeString()} — ${lastRecovery.reason}` : '',
      metrics?.toolpath ? `3D · ${metrics.toolpath}` : ''].filter(Boolean).join('  ·  ');
    set('.card-health', health);
    card.querySelector('.card-health').hidden = !health;
    const errors = [error?.message, discordError?.message].filter(Boolean).join(' ');
    set('.card-error', errors);
    card.querySelector('.card-error').hidden = !errors;
    const watch = card.querySelector('.watch-link');
    watch.hidden = !job?.liveAt || !url;
    if (url) watch.href = url;
    const host = overlay && new URL(overlay).hostname;
    const hostOnly = signInOnHost && !remoteBoard && (['localhost', '[::1]'].includes(host) || /^127\./.test(host));
    const base = '/api/overlay?printer=' + encodeURIComponent(id);
    const openLink = card.querySelector('.overlay-link');
    openLink.href = base + '&action=open';
    openLink.hidden = !overlay || hostOnly;
    const editorLink = card.querySelector('.configure-overlay-link');
    editorLink.href = base + '&action=configure';
    editorLink.hidden = !overlay || hostOnly;
    const localOverlay = card.querySelector('.local-overlay');
    localOverlay.hidden = !hostOnly;
    localOverlay.disabled = state.streamCount > 0;
    card.querySelector('.configure-overlay-on-pc').hidden = !hostOnly;
    const previewButton = card.querySelector('.preview-button');
    previewButton.hidden = !overlay || hostOnly;
    previewButton.disabled = state.streamCount > 0;
  }
  list('recent', state.recent, 'Completed prints will appear here.', (row, job) => {
    row.append(document.createTextNode(`${job.printerName} · ${job.printName || '3D print'}`));
    const detail = document.createElement('small');
    detail.textContent = `${job.outcome}${job.playlistDone ? ' · Added to playlist' : ''}${job.error ? ' · ' + job.error.message : ''}`;
    row.append(detail);
    if (job.url) {
      const link = document.createElement('a');
      Object.assign(link, { href: job.url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open YouTube broadcast' });
      row.append(link);
    }
  });
  list('activity', state.events, 'No activity yet.', (row, event) => {
    const at = document.createElement('time');
    at.dateTime = new Date(event.at).toISOString();
    at.textContent = time.format(event.at);
    row.append(at, document.createTextNode('  ·  ' + event.message));
    if (event.url) {
      const link = document.createElement('a');
      Object.assign(link, { href: event.url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open broadcast' });
      row.append(link);
    }
  });
}

async function refresh() {
  if (polling || document.hidden) return;
  polling = true;
  try { draw(await api('state')); }
  catch { notice('The controller is unreachable. Check that BBStreamer is running.', true); }
  finally { polling = false; }
}

async function preview(id) {
  const run = ++previewRun;
  const dialog = byId('preview');
  byId('preview-title').textContent = `${snapshot?.printers[id]?.name ?? 'Printer'} overlay preview`;
  byId('preview-status').textContent = 'Capturing the published scene…';
  byId('preview-image').hidden = true;
  dialog.showModal();
  try {
    const result = await api('preview', { printer: id });
    if (run !== previewRun || !dialog.open) return;
    byId('preview-image').src = 'data:image/jpeg;base64,' + result.image;
    byId('preview-image').hidden = false;
    byId('preview-status').textContent = `Camera · ${result.camera}     3D · ${result.toolpath}`;
  } catch (error) {
    if (run === previewRun) byId('preview-status').textContent = error.message;
  }
}

byId('show-overview').addEventListener('click', () => show('overview'));
byId('show-settings').addEventListener('click', () => show('settings'));
byId('configure').addEventListener('click', () => show('settings'));
for (const [id, mode] of [['automation-run', 'running'], ['automation-pause', 'paused'], ['automation-stop', 'stopped']]) {
  byId(id).addEventListener('click', async event => {
    const button = event.currentTarget;
    if (mode === 'stopped' && (snapshot?.streamCount || snapshot?.queue?.length) &&
        !window.confirm('Stop streaming? Live broadcasts will end and queued prints will be canceled.')) return;
    button.disabled = true;
    try { await api('automation', { mode }); await refresh(); notice(mode === 'stopped' ? 'Streaming stopped.' : mode === 'paused' ? 'Streaming paused.' : 'Streaming resumed.'); }
    catch (error) { notice(error.message, true); }
    finally { button.disabled = false; }
  });
}
byId('add-printer').addEventListener('click', () => {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  addPrinterEditor(id).focus();
});

byId('board-backup-download').addEventListener('click', async event => {
  const button = event.currentTarget;
  const scope = byId('board-backup-scope').value;
  button.disabled = true;
  try {
    const { backup } = await api('board/backup', { scope });
    const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `BambuBoard-${scope}-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notice(`${scope === 'full' ? 'Full BambuBoard' : 'Overlay appearance'} backup downloaded.`);
  } catch (error) { notice(error.message, true); }
  finally { button.disabled = false; }
});

byId('board-backup-restore').addEventListener('click', async event => {
  const file = byId('board-backup-file').files[0];
  if (!file || file.size > 5 * 1024 * 1024) {
    notice('Choose a BambuBoard backup JSON file under 5 MB.', true);
    return;
  }
  let backup;
  try { backup = JSON.parse(await file.text()); }
  catch { notice('The backup file is not valid JSON.', true); return; }
  if (!['appearance', 'full'].includes(backup?.scope)) {
    notice('Choose a BBStreamer BambuBoard backup file.', true);
    return;
  }
  if (backup.scope === 'full' && signInOnHost) {
    notice('Open the local dashboard or SSH tunnel to restore printer credentials.', true);
    return;
  }
  if (!window.confirm(`Restore ${backup.scope === 'full' ? 'the overlay and BambuBoard printer settings' : 'the overlay appearance'} from ${file.name}? Matching saved scenes and the published layout will be replaced.`)) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await api('board/restore', { backup });
    byId('board-backup-file').value = '';
    notice(`BambuBoard ${result.scope === 'full' ? 'settings and appearance' : 'appearance'} restored. ${result.scenes} saved scenes included.`);
    await refresh();
  } catch (error) { notice(error.message, true); }
  finally { button.disabled = false; }
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  const input = { printers: {}, discordToken: fields.discordToken.value, revision: configRevision };
  for (const key of Object.keys(config).filter(key => key !== 'printers' && fields[key])) {
    const field = fields[key];
    input[key] = field.type === 'checkbox' ? field.checked :
      ['maxStreams', 'captureFps', 'bitrate'].includes(key) ? Number(field.value) : field.value;
  }
  for (const [id, printer] of printerFields) {
    input.printers[id] = Object.fromEntries(Object.entries(printer).map(([key, field]) =>
      [key, field.type === 'number' ? Number(field.value) : field.value]));
  }
  try {
    await api('config', input);
    await settings();
    await refresh();
    notice('Settings saved.');
  } catch (error) { notice(error.message, true); }
  finally { button.disabled = false; }
});

byId('youtube-connect').addEventListener('click', async event => {
  const file = byId('oauth-file').files[0];
  if ((!file && !googleSaved) || file?.size > 16384) {
    notice('Choose the Google OAuth Desktop client JSON file.', true);
    return;
  }
  const button = event.currentTarget;
  button.disabled = true;
  try {
    let client;
    try { if (file) client = JSON.parse(await file.text()); }
    catch { throw new Error('The OAuth client file is not valid JSON.'); }
    const result = await api('youtube/connect', { client });
    byId('youtube-remote-finish').hidden = !result.copyCallback;
    if (result.openedOnHost) notice('Finish Google sign-in in the browser on the BBStreamer PC.');
    else {
      notice('Open Google sign-in in your browser: ');
      const link = document.createElement('a');
      link.href = result.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Continue to Google';
      byId('notice').append(link);
      window.open(result.url, '_blank', 'noopener,noreferrer');
    }
  } catch (error) { notice(error.message, true); }
  finally { button.disabled = false; }
});

byId('youtube-finish').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await api('youtube/finish-remote', { url: byId('youtube-callback-url').value.trim() });
    byId('youtube-callback-url').value = '';
    byId('youtube-remote-finish').hidden = true;
    await settings(); await refresh();
    notice(`YouTube connected to ${result.channel}.`);
  } catch (error) { notice(error.message, true); }
  finally { button.disabled = false; }
});

byId('discord-check').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await api('discord/check', { channel: fields.discordChannel.value.trim(), token: fields.discordToken.value.trim() });
    notice(`Connected as ${result.name} in #${result.channel}.`);
  } catch (error) { notice(error.message, true); }
  finally { button.disabled = false; }
});

try {
  await settings();
  await refresh();
  const outcome = new URLSearchParams(location.search).get('youtube');
  if (outcome) {
    history.replaceState(null, '', '/');
    show('settings');
    if (outcome === 'connected') notice(`YouTube connected${snapshot?.channel ? ' to ' + snapshot.channel.name : ''}.`);
    else notice('YouTube could not connect. Check Activity and try again.', true);
  }
} catch { notice('The controller is unreachable. Check that BBStreamer is running.', true); }
setInterval(refresh, 4000);

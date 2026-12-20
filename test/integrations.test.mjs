import assert from 'node:assert/strict';
import test from 'node:test';
import { parseConfig } from '../src/config.mjs';
import { Discord, GoogleLogin, YouTube, formatRemaining } from '../src/integrations.mjs';

const response = (data, status = 200) => new Response(JSON.stringify(data), { status });
const channel = { id: 'channel', name: 'Fixture Channel' };
test('editing without a new snapshot keeps the existing Discord attachment', async () => {
  const discord = new Discord({}, async url => new Response(Buffer.from(url.pathname.includes('model') ? 'gif' : 'jpg')));
  const calls = [];
  discord.api = async (path, options) => {
    calls.push(options);
    return options.method === 'PATCH' ? {} : { attachments: [{ id: '123', filename: 'snapshot.jpg' }] };
  };
  await discord.edit({ discordChannel: '1', discordMessageId: '2' },
    { flags: 32768, components: [{ type: 17, components: [{ type: 10, content: 'Completed' }] }] }, 'token');
  assert.deepEqual(calls[1].body.attachments, [{ id: '123', filename: 'snapshot.jpg' }]);
  assert.equal(calls[1].body.components[0].components[1].items[0].media.url, 'attachment://snapshot.jpg');
});
test('migrating an existing post preserves its model while replacing the snapshot', async () => {
  const discord = new Discord({});
  const calls = [];
  discord.api = async (path, options) => {
    calls.push(options);
    return options.method === 'PATCH' ? {} : { attachments: [
      { id: '987654321', filename: 'model.gif' }, { id: '987654322', filename: 'snapshot.jpg' },
    ] };
  };
  const job = { ...sampleJob, discordMessageId: '123' };
  await discord.edit(job, discord.payload(job, 'Live', true), 'token', Buffer.from('new image'));
  const form = calls[1].form;
  const body = JSON.parse(form.get('payload_json'));
  assert.equal(body.flags, 32768);
  assert.equal(body.content, null);
  assert.deepEqual(body.embeds, []);
  assert.deepEqual(body.attachments, [{ id: '987654321', filename: 'model.gif' }, { id: 0, filename: 'snapshot.jpg' }]);
  assert.equal(body.components[0].components[0].accessory.media.url, 'attachment://model.gif');
  assert.equal(form.get('files[0]').name, 'snapshot.jpg');
});
test('component media survives an update after Discord resolves the uploaded attachments', async () => {
  const discord = new Discord({}, async url => new Response(Buffer.from(url.pathname.includes('model') ? 'gif' : 'jpg')));
  const calls = [];
  discord.api = async (path, options) => {
    calls.push(options);
    return options.method === 'PATCH' ? {} : { attachments: [], components: [{ components: [
      { type: 9, accessory: { media: { url: 'https://cdn.discordapp.com/model.gif' } } },
      { type: 12, items: [{ media: { url: 'https://cdn.discordapp.com/snapshot.jpg' } }] },
    ] }] };
  };
  await discord.edit({ ...sampleJob, discordMessageId: '123' }, discord.payload(sampleJob, 'Live'), 'token');
  const body = JSON.parse(calls[1].form.get('payload_json'));
  const items = body.components[0].components;
  assert.equal(items[0].accessory.media.url, 'attachment://model.gif');
  assert.equal(items[1].items[0].media.url, 'attachment://snapshot.jpg');
  assert.equal(calls[1].form.get('files[0]').name, 'snapshot.jpg');
  assert.equal(calls[1].form.get('files[1]').name, 'model.gif');
});
test('only change a BBStreamer-owned profile title, preserving other metadata', async () => {
  const yt = new YouTube({});
  const job = { ...sampleJob, profileName: 'Profile', printName: 'Case', broadcastId: 'video' };
  const snippet = { title: 'Profile | H2C', description: yt.marker(job), categoryId: '28', tags: ['print'] };
  yt.byId = async () => ({ snippet });
  const edits = [];
  yt.api = async (...args) => edits.push(args);
  await yt.syncTitle(job);
  assert.deepEqual(edits[0][3].body, { id: 'video', snippet: { ...snippet, title: 'Case | H2C', defaultLanguage: undefined } });
  snippet.title = 'Custom title';
  await yt.syncTitle(job);
  assert.equal(edits.length, 1);
});
const sampleJob = {
  id: 'fe35c2c6-b7ef-475e-a6f8-9cc2e14afcf2', printerName: 'H2C', printName: 'Test @everyone',
  channelId: channel.id, discordChannel: '100000000000000001', privacy: 'unlisted',
  startedAt: Date.now(), broadcastId: 'video01', ingestId: 'ingest01',
};

test('Discord remaining time uses days, hours and minutes and a localized finish timestamp', () => {
  for (const [minutes, expected] of [[0, '0m'], [7, '7m'], [60, '1h'], [61, '1h 1m'],
    [1440, '1d'], [1505, '1d 1h 5m'], [3375, '2d 8h 15m']]) {
    assert.equal(formatRemaining(minutes), expected);
  }
  assert.equal(formatRemaining(null), null);
  const discord = new Discord({});
  const now = 1800000000000;
  const message = discord.payload({ ...sampleJob, remaining: 1505 }, 'Live', false, false, now)
    .components[0].components[0].content;
  assert.match(message, /1d 1h 5m left\n🕒 Estimated finish: <t:1800090300:f>/);
  const paused = discord.payload({ ...sampleJob, remaining: 5 }, 'Print paused', false, false, now)
    .components[0].components[0].content;
  assert.doesNotMatch(paused, /Estimated finish/);
  const ended = discord.payload({ ...sampleJob, remaining: 5, endedAt: now }, 'Completed', false, false, now)
    .components[0].components[0].content;
  assert.doesNotMatch(ended, /Estimated finish|5m left/);
});

test('YouTube button uses a reusable app-owned emoji for live and replay', async () => {
  const api = new Discord({ credentials: { discordToken: 'fixture-token' } });
  api.botId = async () => '123';
  const calls = [];
  api.api = async (path, options) => {
    calls.push({ path, method: options.method, body: options.body });
    return options.method === 'POST' ? { id: '456', name: 'bbstreamer_youtube' } : { items: [] };
  };
  assert.equal((await api.youtubeEmoji('fixture-token')).id, '456');
  assert.equal(calls[1].path, 'applications/123/emojis');
  assert.match(calls[1].body.image, /^data:image\/png;base64,/);
  assert.equal((await api.youtubeEmoji('fixture-token')).id, '456');
  assert.equal(calls.length, 2);
  for (const job of [sampleJob, { ...sampleJob, endedAt: Date.now(), outcome: 'Completed' }]) {
    const button = api.payload(job, 'Live').components[0].components.find(item => item.type === 1).components[0];
    assert.deepEqual(button.emoji, { id: '456', name: 'bbstreamer_youtube' });
  }
});

test('Google desktop login uses PKCE and persists offline authorization after channel selection', async () => {
  const store = { credentials: {}, saveSettings(_config, secrets) { this.credentials = secrets; } };
  let exchanges = 0;
  const login = new GoogleLogin(store, async (url, options) => {
    if (String(url).includes('/token')) {
      exchanges++;
      assert.equal(options.body.get('grant_type'), 'authorization_code');
      assert.ok(options.body.get('code_verifier').length > 43);
      return response({ access_token: 'access-only-in-memory', refresh_token: 'fixture-refresh', expires_in: 3600 });
    }
    assert.equal(options.headers.Authorization, 'Bearer access-only-in-memory');
    return response({ items: [{ id: channel.id, snippet: { title: channel.name } }] });
  });
  const url = new URL(login.start({ id: 'test', secret: 'fixture-client' }, 'http://127.0.0.1:8085/oauth/callback'));
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.ok(!url.href.includes('fixture-client'));
  await assert.rejects(() => login.finish(new URLSearchParams({ state: 'invalid', code: '1' })), /expired/);
  assert.equal(exchanges, 0);
  assert.deepEqual(await login.finish(new URLSearchParams({ state: url.searchParams.get('state'), code: '1' })), channel);
  assert.equal(store.credentials.google.refresh, 'fixture-refresh');
  assert.equal(await login.access(), 'access-only-in-memory');
  assert.equal(exchanges, 1);
});

test('YouTube scopes broadcast recovery to the channel and a unique per-print marker', async () => {
  const login = { store: { credentials: { google: { channel } } }, access: async () => 'fixture-access' };
  const api = new YouTube(login, async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer fixture-access');
    assert.equal(url.pathname, '/youtube/v3/liveBroadcasts');
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      assert.equal(body.snippet.title, 'Test @everyone | H2C');
      assert.equal(body.status.privacyStatus, 'unlisted');
      assert.equal(body.contentDetails.enableAutoStop, false);
      assert.equal(body.contentDetails.enableAutoStart, true);
      assert.ok(body.snippet.description.includes(sampleJob.id));
      return response({ id: sampleJob.broadcastId });
    }
    assert.equal(url.searchParams.get('mine'), 'true');
    if (!url.searchParams.get('pageToken')) return response({ items: [], nextPageToken: 'next' });
    return response({ items: [{ id: sampleJob.broadcastId, snippet: { description: api.marker(sampleJob) } }] });
  });
  assert.equal((await api.insertBroadcast(sampleJob)).id, sampleJob.broadcastId);
  assert.equal((await api.findBroadcast(sampleJob)).id, sampleJob.broadcastId);
  await assert.rejects(() => api.broadcast({ ...sampleJob, channelId: 'other' }), /owns this print/);
  assert.throws(() => YouTube.destination({ cdn: { ingestionInfo: {
    rtmpsIngestionAddress: 'rtmps://fake.invalid/live2', streamName: 'fixture-only',
  } } }), /unexpected ingest address/);
});

test('Discord suppresses mentions and applies the same durable message marker on create and edit', async () => {
  const store = { credentials: { discordToken: 'fixture-token' } };
  const api = new Discord(store, async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bot fixture-token');
    assert.equal(url.pathname, '/api/v10/channels/100000000000000001/messages');
    const body = JSON.parse(options.body);
    assert.equal(body.enforce_nonce, true);
    assert.equal(body.nonce.length, 24);
    assert.deepEqual(body.allowed_mentions, { parse: [] });
    assert.equal(body.flags, 32768);
    assert.equal(body.components[0].components.find(c => c.type === 1).components[0].label, 'Watch live');
    assert.ok(body.components[0].components.some(c => c.content?.includes(api.marker(sampleJob))));
    return response({ id: 'discord1' });
  });
  assert.equal((await api.post(sampleJob, api.payload(sampleJob, 'Live'))).id, 'discord1');
});

test('Discord posts a snapshot and labels completed broadcasts as replays', async () => {
  const job = { ...sampleJob, endedAt: sampleJob.startedAt + 3600000, outcome: 'Completed', layer: 25, layers: 25 };
  const api = new Discord({ credentials: { discordToken: 'fixture-token' } }, async (_url, options) => {
    const body = JSON.parse(options.body.get('payload_json'));
    assert.equal(body.components[0].components.find(c => c.type === 1).components[0].label, 'Watch replay');
    assert.match(body.components[0].components[0].content, /1h 0m/);
    assert.match(body.components[0].components[0].content, /Filament changes \(planned\): unavailable/);
    assert.equal(body.components[0].components.find(c => c.type === 12).items[0].media.url, 'attachment://snapshot.jpg');
    assert.equal(options.body.get('files[0]').name, 'snapshot.jpg');
    return response({ id: 'discord1' });
  });
  await api.post(job, api.payload(job, 'Completed', true), undefined, Buffer.from('fixture'));
});

test('Discord labels sliced-file change counts as planned', () => {
  const api = new Discord({ credentials: {} });
  const body = api.payload({ ...sampleJob, endedAt: sampleJob.startedAt + 1000,
    plannedChanges: { available: true, filament: 12, nozzle: 8 } }, 'Completed');
  assert.match(body.components[0].components[0].content, /Filament changes \(planned\): 12/);
  assert.match(body.components[0].components[0].content, /Nozzle changes \(planned\): 8/);
});

test('Discord honors rate limit delays without sending another request', async () => {
  let calls = 0;
  const api = new Discord({ credentials: { discordToken: 'fixture-token' } }, async () => {
    calls++;
    return response({ retry_after: 5 }, 429);
  });
  await assert.rejects(() => api.botId(), error => error.status === 429 && error.retryMs === 5000);
  await assert.rejects(() => api.botId(), error => error.status === 429);
  assert.equal(calls, 1);
});

test('playlist settings accept a YouTube link or ID', () => {
  const id = 'PL-fixture-playlist';
  assert.equal(parseConfig({ youtubePlaylistId: id }, {}).config.youtubePlaylistId, id);
  const url = 'https://www.youtube.com/playlist?list=' + id;
  assert.equal(parseConfig({ youtubePlaylistId: url }, {}).config.youtubePlaylistId, id);
  assert.throws(() => parseConfig({ youtubePlaylistId: 'https://example.com/playlist?list=' + id }, {}), /playlist link or ID/);
});

test('archive uses the replay video ID and skips re-insertion after a lost response', async () => {
  const job = { ...sampleJob, youtubePlaylistId: 'PL-fixture-playlist' };
  const login = { store: { credentials: { google: { channel } } }, access: async () => 'fixture-access' };
  let exists = false, writes = 0, publicPlaylist = false;
  const api = new YouTube(login, async (url, options) => {
    if (url.pathname.endsWith('/playlists')) {
      return response({ items: [{ snippet: { channelId: channel.id }, status: { privacyStatus: publicPlaylist ? 'public' : 'unlisted' } }] });
    }
    if (options.method === 'POST') {
      writes++;
      assert.deepEqual(JSON.parse(options.body), {
        snippet: { playlistId: job.youtubePlaylistId, resourceId: { kind: 'youtube#video', videoId: job.broadcastId } },
      });
      exists = true;
      return response({}, 502);
    }
    assert.equal(url.searchParams.get('playlistId'), job.youtubePlaylistId);
    assert.equal(url.searchParams.get('videoId'), job.broadcastId);
    return response({ items: exists ? [{ id: 'entry1' }] : [] });
  });
  await assert.rejects(() => api.archive(job, () => {}), { status: 502 });
  await api.archive(job, () => assert.fail('Replay already exists'));
  publicPlaylist = true;
  await assert.rejects(() => api.archive(job, () => assert.fail('Public playlist')), /Unlisted or Private/);
  assert.equal(writes, 1);
});

test('only an active printer fault adds a red card below the Discord snapshot', () => {
  const api = new Discord({ credentials: {} });
  const fault = { ...sampleJob, printError: '07008011' };
  const { components } = api.payload(fault, 'Print paused', true, true);
  assert.equal(components.length, 2);
  assert.equal(components[0].components[0].accessory.media.url, 'attachment://model.gif');
  assert.equal(components[0].components[1].items[0].media.url, 'attachment://snapshot.jpg');
  assert.equal(components[1].accent_color, 0xed4245);
  assert.match(components[1].components[0].content, /0700_8011/);
  assert.equal(api.payload(sampleJob, 'Print paused').components.length, 1);
  assert.equal(api.payload({ ...fault, endedAt: Date.now() }, 'Failed').components.length, 1);
});

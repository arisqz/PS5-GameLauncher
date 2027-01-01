// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';

const stored = new Map();
globalThis.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };
globalThis.document = new EventTarget();

let instance = 0;
async function setup({ initial = [], overlay = false } = {}) {
  const events = {};
  const api = {
    getState: async () => ({ settings: {}, games: [], info: {} }),
    captureLast: async () => null,
    downloadsState: async () => ({ items: initial }),
    on: (name, fn) => { events[name] = fn; },
  };
  globalThis.window = Object.assign(new EventTarget(), { api });
  const { state, on, loadState } = await import('../renderer/js/state.js?downloads=' + ++instance);
  const toasts = [];
  on('toast', n => toasts.push(n));
  await loadState({ overlay });
  return { state, toasts, queue: (...items) => events['downloads:state']({ items }), notify: events.notify };
}

const job = (status, appid = '1') => ({ appid, gameId: 'game-' + appid, name: 'Test ' + appid, status });
const completed = id => ({ completedDownload: id, kind: 'downloads', body: 'Test ' + id, gameId: 'game-' + id, title: 'Download complete' });

test('only a new queue entry triggers an interactive notification', async () => {
  stored.clear();
  const { state, toasts, queue } = await setup();
  for (const status of ['available', 'starting', 'error']) queue(job(status));
  assert.equal(state.recentDownloads, null);
  for (const status of ['queued', 'downloading', 'paused', 'downloading', 'installing']) queue(job(status));
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].downloadId, '1');
  assert.equal(toasts[0].interactive, true);
  assert.equal(toasts[0].title, 'Test 1');
  assert.equal(toasts[0].body, 'Added to [Downloads/Uploads].');
  queue();
  assert.deepEqual(state.recentDownloads, []);
  assert.deepEqual((await setup()).state.recentDownloads, []);
});

test('restart and overlay snapshots do not repeat the toast', async () => {
  stored.clear();
  const main = await setup({ initial: [job('downloading')] });
  assert.equal(main.toasts.length, 0);
  assert.deepEqual(main.state.recentDownloads, []);
  const overlay = await setup({ overlay: true });
  overlay.queue(job('downloading', 'xbox:2'));
  assert.equal(overlay.toasts.length, 0);
  main.queue(job('downloading'), job('downloading', 'xbox:2'));
  assert.deepEqual(main.toasts.map(n => n.downloadId), ['xbox:2']);
});

test('history needs a confirmed completion, in either event order, and survives a restart', async () => {
  stored.clear();
  const { state, queue, notify } = await setup();
  queue(job('downloading', 'epic:1'));
  queue();
  assert.deepEqual(state.recentDownloads, []);
  notify(completed('epic:1'));
  queue(job('installing', '2'));
  notify(completed('2'));
  queue();
  notify(completed('epic:1'));
  assert.deepEqual(state.recentDownloads.map(d => d.appid), ['epic:1', '2']);
  for (let i = 0; i < 25; i++) notify(completed(String(i)));
  const restarted = await setup();
  assert.equal(restarted.state.recentDownloads.length, 20);
  assert.equal(restarted.state.recentDownloads[0].appid, '24');
});

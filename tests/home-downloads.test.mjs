// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { DownloadBatch } from '../renderer/js/ui/downloadBatch.js';

globalThis.window = Object.assign(new EventTarget(), { api: {} });
globalThis.document = new EventTarget();
const { state, homeGames } = await import('../renderer/js/state.js');
const job = (appid, status = 'downloading') => ({ appid, status });

test('Home always fills available slots and retains pins inside and outside the previous cutoff', () => {
  state.settings = { homeCount: 6, homeSort: 'recent' };
  for (let mask = 0; mask < 256; mask++) {
    state.games = Array.from({ length: 8 }, (_, id) => ({
      id: String(id), name: 'Game' + id, addedAt: 100 - id, pinnedHome: !!(mask & (1 << id)),
    }));
    const selected = homeGames('game');
    assert.equal(selected.length, 6);
    assert.equal(new Set(selected).size, 6);
    assert(state.games.filter((g) => g.pinnedHome).slice(0, 5).every((g) => selected.includes(g)));
    assert.deepEqual(selected, state.games.filter((g) => selected.includes(g)));
  }
});

test('recent sort includes installation time while excluding hidden and uninstalled pins', () => {
  state.settings = { homeCount: 6, homeSort: 'recent' };
  state.games = [
    { id: 'hidden', hidden: true, pinnedHome: true },
    { id: 'old', lastPlayed: 100 },
    { id: 'new', addedAt: 120 },
    { id: 'uninstalled', installed: false, pinnedHome: true },
  ];
  assert.deepEqual(homeGames('game').map(g => g.id), ['new', 'old']);
});

test('empty, cancelled, failed and paused queues cannot trigger a scheduled action', () => {
  const b = new DownloadBatch();
  assert.equal(b.update([]), 'empty');
  assert.equal(b.update([job('1', 'paused')]), 'busy');
  assert.equal(b.update([]), 'unconfirmed');
  assert.equal(b.finish('other'), 'unconfirmed');
  assert.equal(b.update([job('1', 'error')]), 'failed');
});

test('every job needs its own success event in either arrival order', () => {
  const b = new DownloadBatch();
  assert.equal(b.update([job('1'), job('legendary:game')]), 'busy');
  assert.equal(b.finish('1'), 'busy');
  assert.equal(b.update([job('legendary:game'), job('xbox:game', 'queued')]), 'busy');
  assert.equal(b.update([job('xbox:game', 'installing')]), 'unconfirmed');
  assert.equal(b.finish('legendary:game'), 'busy');
  assert.equal(b.update([]), 'unconfirmed');
  assert.equal(b.finish('xbox:game'), 'ready');
  assert.equal(b.update([job('1')]), 'busy');
  assert.equal(b.update([]), 'unconfirmed');
});

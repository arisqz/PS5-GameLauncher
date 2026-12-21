// SPDX-License-Identifier: AGPL-3.0-only
// Run with node --test tests/trophies.test.mjs. No local games or assets needed.
import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = Object.assign(new EventTarget(), { api: { on() {} }, appUrl: (url) => url });
globalThis.document = Object.assign(new EventTarget(), {
  hasFocus: () => true,
  getElementById: () => null,
  body: { dataset: {}, classList: { add() {} } },
});
globalThis.location = { href: 'http://app.localhost/ui/index.html' };
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.MutationObserver = globalThis.ResizeObserver;
globalThis.fetch = async () => ({ ok: false });

const {
  gradeOf, rarityInfo, summarizeTrophies, trophyGroups, trophyLevelFromPoints,
  libraryStats, trophyBoxHtml, trophyCardHtml,
} = await import('../renderer/js/ui/achievements.js');

const game = { name: 'Example' };
const steam = {
  source: 'steam', known: true,
  list: [0, 9.9, 10, 29, 30].map((rarity, id) => ({ id, rarity, achieved: id < 4, time: id * 1000 })),
};

test('native grades win and the fallback distinguishes unknown rarity from zero percent', () => {
  assert.equal(gradeOf({ grade: 'Silver', rarity: 1 }), 'silver');
  assert.equal(gradeOf({ points: 25 }), 'gold');
  assert.equal(gradeOf({ points: 10 }), 'silver');
  assert.equal(gradeOf({ rarity: null }), 'bronze');
  assert.equal(rarityInfo(null), null);
  assert.equal(rarityInfo(0).key, 'ultra');
  assert.equal(rarityInfo(6).key, 'very');
  assert.equal(rarityInfo(32).key, 'rare');
  assert.equal(rarityInfo(88).key, 'common');
});

test('native groups keep separate totals and DLC does not block the base Platinum', () => {
  const data = { source: 'shadps4', known: true, list: [
    { group: 2, groupName: 'Expansion', grade: 'bronze' },
    { group: 0, grade: 'platinum' },
    { group: 0, grade: 'gold', achieved: true },
    { group: 0, grade: 'silver' },
  ] };
  const sum = summarizeTrophies(game, data);
  assert.equal(sum.total, 4);
  assert.equal(sum.platLeft, 1);
  assert.equal(sum.percent, 25);
  const groups = trophyGroups(game, data);
  assert.deepEqual(groups.map(g => [g.title, g.sum.total, g.sum.percent]), [['Example', 3, 33], ['Expansion', 1, 0]]);
  assert.equal(groups[1].sum.hasPlat, false);
  assert.equal(summarizeTrophies(game, { ...steam, source: 'rpcs3' }).hasPlat, false);
});

test('the game card and Home agree on progress including the local completion trophy', () => {
  const sum = summarizeTrophies(game, steam);
  assert.equal(sum.platLeft, 1);
  assert.deepEqual(sum.counts, { platinum: 0, gold: 2, silver: 2, bronze: 0 });
  for (const html of [trophyBoxHtml(steam), trophyCardHtml(steam, game)]) {
    assert.match(html, /66%/);
    assert.match(html, /4\/6/);
  }
  const done = { ...steam, list: steam.list.map(a => ({ ...a, achieved: true })) };
  const complete = summarizeTrophies(game, done);
  assert.equal(complete.platEarned, true);
  assert.equal(complete.items[0].time, 4000);
  assert.equal(complete.percent, 100);
  assert.equal(steam.list.length, 5);
  const unknown = summarizeTrophies(game, { ...done, known: false });
  assert.equal(unknown.platEarned, false);
  const stats = libraryStats([{ sum }, { sum: complete }, { sum: unknown }]);
  assert.deepEqual([stats.earned, stats.total, stats.completed, stats.percent], [10, 12, 1, 83]);
});

test('activity cards escape provider strings and keep hidden trophy names private', () => {
  const card = trophyCardHtml({known: true, list: [
    {hidden: true, name: 'Spoiler'},
    {name: '<img onerror=alert(1)>'},
  ]}, game);
  assert.doesNotMatch(card, /Spoiler|<img onerror/);
  assert.match(card, /&lt;img/);
});

test('level badges start at one, advance at level 100 and cap at Platinum', () => {
  assert.deepEqual(trophyLevelFromPoints(0), { level: 1, rank: 1, progress: 0 });
  assert.deepEqual(trophyLevelFromPoints(99 * 60), { level: 100, rank: 2, progress: 0 });
  assert.deepEqual(trophyLevelFromPoints(1e9), { level: 999, rank: 10, progress: 100 });
});

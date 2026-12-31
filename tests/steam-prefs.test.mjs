// Run with Node 22+ using node --test tests/steam-prefs.test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VISITOR, parseUserData, prefsOf, prefsKey, withPrefs, allowedItems } from '../renderer/js/steamPrefs.js';

test('Steam\'s answer is read, and anything else is refused', () => {
  assert.deepEqual(parseUserData({ rgExcludedContentDescriptorIDs: [3, 4], rgExcludedTags: [{ tagid: 1667, name: 'Horror' }], rgIgnoredApps: { 730: 0, 570: 2 } }), {
    descriptors: [3, 4],
    tags: [1667],
    ignored: [570, 730],
  });
  // An account that hides nothing isn't a visitor; empty lists come as [].
  const open = parseUserData({ rgExcludedContentDescriptorIDs: [], rgExcludedTags: [], rgIgnoredApps: [] });
  assert.deepEqual(prefsOf({ ...open, at: 1 }).descriptors, []);
  for (const bad of [null, {}, 'x', { rgExcludedTags: [] }]) assert.equal(parseUserData(bad), null);
});

test('without an account, a visitor\'s preferences apply', () => {
  for (const none of [undefined, null, {}]) assert.equal(prefsOf(none), VISITOR);
  assert.equal(prefsKey(prefsOf({ ...VISITOR, at: 5 })), prefsKey(VISITOR));
});

test('filters go to Steam, keeping the list\'s own', () => {
  const own = { released_only: true };
  assert.deepEqual(withPrefs(own, { descriptors: [3], tags: [9], ignored: [] }), { released_only: true, content_descriptors_excluded: [3], tagids_exclude: [9] });
  assert.deepEqual(withPrefs(own, { descriptors: [], tags: [], ignored: [1] }), own);
});

test('hidden items are left out', () => {
  const items = [{ appid: '1', descriptors: [1, 5], tags: [19] }, { appid: '2', descriptors: [3] }, { appid: '3', tags: [9] }, { appid: '4' }, { appid: '5', descriptors: null, tags: null }];
  const left = (p) => allowedItems(items, { ...VISITOR, ...p }).map((x) => x.appid);
  assert.deepEqual(left({}), ['1', '3', '4', '5']);
  assert.deepEqual(left({ tags: [9], ignored: [4] }), ['1', '5']);
  assert.deepEqual(left({ descriptors: [] }), ['1', '2', '3', '4', '5']);
  assert.deepEqual(allowedItems(undefined, VISITOR), []);
});

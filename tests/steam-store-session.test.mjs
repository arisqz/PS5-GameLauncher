// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import vm from 'node:vm';
import assert from 'node:assert/strict';

globalThis.window = Object.assign(new EventTarget(), {
  api: { on() {}, setSettings: async patch => ({ ...state.settings, ...patch }), scan: async () => null },
});
globalThis.document = Object.assign(new EventTarget(), {
  querySelectorAll: () => [], hasFocus: () => true, getElementById: () => null,
  body: { dataset: {}, classList: { add() {} } },
});
globalThis.location = { href: 'http://app.localhost/ui/index.html' };
globalThis.IntersectionObserver = globalThis.ResizeObserver = class { observe() {} };

const { state } = await import('../renderer/js/state.js');
const { useProfile, updateProfile } = await import('../renderer/js/profiles.js');
const { storePrefs, refreshStorePrefs, disconnectStorePrefs } = await import('../renderer/js/steamStorePrefs.js');
const { VISITOR } = await import('../renderer/js/steamPrefs.js');

let web;
globalThis.Node = class extends EventTarget {
  style = {};
  setAttribute(name, value) { this[name] = value; }
  append(child) { child.parentNode = this; }
  remove() { this.removed = true; }
  getURL() { return this.src; }
};
document.createElement = (name) => {
  const node = new Node();
  if (name === 'webview') web = node;
  return node;
};
document.body.append = () => {};

const prefs = (tag) => ({ descriptors: [], tags: [tag], ignored: [], at: 1 });
function setup() {
  state.settings = {
    notifPopups: false,
    profiles: [{ id: 'p1', name: 'A', steamId64: '1' }, { id: 'p2', name: 'B', steamId64: '1' }],
    profileId: 'p1', profileSteamId64: '1',
    steamStorePrefs: prefs(999),
    steamStorePrefsByAccount: { 'p1-1': prefs(101) },
  };
}

test('preferences follow both profile and Steam account, ignoring unscoped data', async () => {
  setup();
  assert.deepEqual(storePrefs().tags, [101]);
  await useProfile('p2');
  assert.equal(storePrefs(), VISITOR);
  await useProfile('p1');
  await updateProfile('p1', { steamId64: '2' });
  assert.equal(storePrefs(), VISITOR);
  await updateProfile('p1', { steamId64: null });
  assert.equal(storePrefs(), VISITOR);
  await updateProfile('p1', { steamId64: '1' });
  assert.deepEqual(storePrefs().tags, [101]);
});

test('a late refresh cannot overwrite preferences or reuse a webview across profiles', async () => {
  setup();
  state.settings.steamStorePrefsByAccount['p2-1'] = prefs(202);
  const a = refreshStorePrefs({ force: true });
  const first = web;
  await useProfile('p2');
  const b = refreshStorePrefs();
  assert.notEqual(a, b);
  assert.equal(first.partition, 'persist:steamstore-p1-1');
  assert.equal(web.partition, 'persist:steamstore-p2-1');
  for (const guest of [first, web]) {
    guest.executeJavaScript = async () => JSON.stringify({ rgExcludedContentDescriptorIDs: [], rgExcludedTags: [303] });
    guest.dispatchEvent(new Event('dom-ready'));
  }
  assert.equal(await a, false);
  assert.equal(await b, true);
  assert.deepEqual(storePrefs().tags, [303]);
  await useProfile('p1');
  assert.deepEqual(storePrefs().tags, [101]);
});

async function logout(status, redirected, cookie = 'sessionid=test') {
  const result = disconnectStorePrefs();
  await Promise.resolve();
  const guest = web;
  const location = new URL(guest.src);
  class XMLHttpRequest {
    open(method) { this.method = method; }
    setRequestHeader() {}
    send() {
      if (!status) throw Error('offline');
      this.status = this.method === 'POST' ? status : 200;
      this.responseURL = redirected ? location.origin + '/login/' : guest.src;
    }
  }
  guest.executeJavaScript = async code => vm.runInNewContext(code, { URL, location, document: { cookie }, XMLHttpRequest });
  guest.dispatchEvent(new Event('dom-ready'));
  const ok = await result;
  assert.ok(guest.parentNode.removed);
  return ok;
}

test('logout needs a verified sign-out and clears only the current account', async () => {
  setup();
  state.settings.steamStorePrefsByAccount['p2-1'] = prefs(202);
  assert.equal(await logout(0, true), false);
  assert.equal(await logout(503, true), false);
  assert.equal(await logout(200, true, ''), false);
  assert.equal(await logout(200, false), false);
  assert.deepEqual(storePrefs().tags, [101]);
  assert.match(state.notifications[0].body, /try again/i);
  assert.equal(await logout(200, true), true);
  assert.equal(storePrefs(), VISITOR);
  await useProfile('p2');
  assert.deepEqual(storePrefs().tags, [202]);
});

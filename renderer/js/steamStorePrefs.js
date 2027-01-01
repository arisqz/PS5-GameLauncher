// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Following the store preferences of the user's Steam account (steamPrefs.js):
// signing in on Steam's page (Settings › Users and Accounts › Linked Platforms),
// and reading them again from time to time with that sign-in, out of sight.
// Only the preferences are read from the page and saved; the sign-in stays in
// the page's own browser profile.

import { state, setSetting, pushNotification } from './state.js';
import { h, timeAgo } from './util.js';
import { confirmDialog } from './ui/dialogs.js';
import { webSignIn } from './ui/weblogin.js';
import { parseUserData, prefsOf } from './steamPrefs.js';

const PAGE = 'https://store.steampowered.com/account/preferences'; // sends to the sign-in page first when signed out
const REFRESH_EVERY = 60 * 60 * 1000;
const QUIET_FOR = 25000;

// The WebView2 profile and the cached filters must change together, even
// when two launcher profiles use the same Steam account.
function accountKey() {
  const { profileId, profiles, profileSteamId64 } = state.settings;
  const key = (profileId || profiles?.[0]?.id || 'p1') + '-' + (profileSteamId64 || 'none');
  return /^[a-z0-9]+-(?:none|\d+)$/.test(key) && key.length <= 48 ? key : null;
}

const saved = (key) => key && state.settings.steamStorePrefsByAccount?.[key];
export const storePrefs = () => prefsOf(saved(accountKey()));

async function save(key, prefs) {
  const accounts = { ...state.settings.steamStorePrefsByAccount };
  if (prefs) accounts[key] = { ...prefs, at: Date.now() };
  else delete accounts[key];
  await setSetting('steamStorePrefsByAccount', accounts);
}

// Run in Steam's page. (Synchronous: the launcher gets a script's value, not what a promise gives.)
const READ = `(() => {
  if (location.hostname !== 'store.steampowered.com' || !/^\\/account\\//.test(location.pathname)) return null;
  try {
    const x = new XMLHttpRequest();
    x.open('GET', '/dynamicstore/userdata/?t=' + Date.now(), false);
    x.send();
    if (x.status !== 200) return null;
    const d = JSON.parse(x.responseText);
    return JSON.stringify({ rgExcludedContentDescriptorIDs: d.rgExcludedContentDescriptorIDs, rgExcludedTags: d.rgExcludedTags, rgIgnoredApps: d.rgIgnoredApps });
  } catch { return null; }
})()`;
const SIGN_OUT = `(() => {
  try {
    if (location.origin !== 'https://store.steampowered.com' || !location.pathname.startsWith('/account/')) return false;
    const m = document.cookie.match(/(?:^|; *)sessionid=([^;]+)/);
    if (!m) return false;
    const x = new XMLHttpRequest();
    x.open('POST', '/logout/', false);
    x.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded');
    x.send('sessionid=' + encodeURIComponent(m[1]));
    if (x.status < 200 || x.status >= 300) return false;
    // A successful POST can still leave the account signed in.
    x.open('GET', '/account/preferences?t=' + Date.now(), false);
    x.send();
    const url = new URL(x.responseURL);
    return x.status === 200 && url.origin === location.origin && url.pathname.startsWith('/login/');
  } catch { return false; }
})()`;

const parse = (text) => {
  try {
    return parseUserData(JSON.parse(text));
  } catch {
    return null;
  }
};

/** Steam's preferences page out of sight: what the script gives there, or null (signed out, no connection). */
function quietly(key, script) {
  return new Promise((resolve) => {
    const web = document.createElement('webview');
    web.setAttribute('partition', 'persist:steamstore-' + key);
    web.setAttribute('useragent', navigator.userAgent.replace(/ (?:Electron|ps5[\w-]*)\/\S+/gi, ''));
    web.setAttribute('src', PAGE);
    // (Not opaque, so the page never comes on screen: bridge.js follow().)
    const box = h('div', { style: { position: 'fixed', left: '0', top: '0', width: '64rem', height: '48rem', opacity: '0', pointerEvents: 'none' } }, web);
    let running = false;
    let timer = 0;
    const done = (v) => {
      clearTimeout(timer);
      box.remove();
      resolve(v);
    };
    timer = setTimeout(() => done(null), QUIET_FOR);
    web.addEventListener('did-fail-load', (e) => e.isMainFrame !== false && done(null));
    web.addEventListener('dom-ready', async () => {
      if (running) return;
      let url = '';
      try {
        url = web.getURL();
      } catch {}
      if (/^https:\/\/store\.steampowered\.com\/login(?:[/?]|$)/i.test(url)) return done(script === SIGN_OUT);
      if (!/^https:\/\/store\.steampowered\.com\/account\//i.test(url)) return;
      running = true;
      done(await web.executeJavaScript(script).catch(() => null));
    });
    document.body.append(box);
  });
}

const reading = new Map();
const triedAt = new Map();
const disconnecting = new Set();

export function refreshStorePrefs({ force = false } = {}) {
  const key = accountKey();
  const current = saved(key);
  if (!current || disconnecting.has(key)) return Promise.resolve(false);
  if (reading.has(key)) return reading.get(key);
  const now = Date.now();
  if (!force && now - Math.max(triedAt.get(key) || 0, current.at || 0) < REFRESH_EVERY) return Promise.resolve(false);
  triedAt.set(key, now);
  const pending = quietly(key, READ)
    .then(async (text) => {
      const prefs = parse(text);
      if (!prefs || key !== accountKey() || disconnecting.has(key) || !saved(key)) return false;
      await save(key, prefs);
      return true;
    })
    .finally(() => reading.delete(key));
  reading.set(key, pending);
  return pending;
}

async function follow(key) {
  if (key !== accountKey() || disconnecting.has(key)) return;
  const text = await webSignIn({
    title: 'Sign In to Steam',
    sub: 'Sign in on Steam’s page below. The launcher only reads your store preferences.',
    partition: 'persist:steamstore-' + key,
    start: PAGE,
    check: async (url, web) => {
      const found = /^https:\/\/store\.steampowered\.com\/account\//i.test(url) ? await web.executeJavaScript(READ) : null;
      return parse(found) ? found : null;
    },
  });
  if (!text || key !== accountKey() || disconnecting.has(key)) return;
  await save(key, parse(text));
  pushNotification({ icon: 'steam', title: 'Steam Store', body: 'The store now follows your Steam preferences.' });
}

async function stopFollowing(key) {
  const ok = await confirmDialog({
    title: 'Stop Following Steam?',
    message: 'The store goes back to what Steam hides for visitors, and the launcher signs out of the Steam Store.',
    confirmLabel: 'Stop Following',
  });
  if (ok && key === accountKey()) await disconnectStorePrefs();
}

export async function disconnectStorePrefs() {
  const key = accountKey();
  if (!saved(key) || disconnecting.has(key)) return false;
  disconnecting.add(key);
  try {
    await reading.get(key);
    if ((await quietly(key, SIGN_OUT)) !== true) {
      pushNotification({ icon: 'steam', title: 'Steam Store', body: 'Could not verify sign-out. Steam preferences are still linked. Please try again.' });
      return false;
    }
    triedAt.delete(key);
    await save(key, null);
    return true;
  } finally {
    disconnecting.delete(key);
  }
}

/** Settings › Users and Accounts › Linked Platforms. */
export function storePrefsItems() {
  const key = accountKey();
  if (!key) return [];
  if (!saved(key)) {
    return [
      { type: 'action', icon: 'user', label: 'Follow Your Steam Store Preferences', run: () => follow(key) },
      {
        type: 'note',
        label: 'Sign in to Steam once and the Steam Store here leaves out what your account hides: mature content, excluded tags and ignored games. Until then it hides adult-only content, as Steam does for visitors.',
      },
    ];
  }
  return [
    {
      type: 'action',
      icon: 'refresh',
      label: 'Refresh Steam Store Preferences',
      value: timeAgo(saved(key).at),
      run: async () => {
        if (key === accountKey() && !(await refreshStorePrefs({ force: true })) && saved(key)) await follow(key);
      },
    },
    { type: 'action', icon: 'exit', label: 'Stop Following Steam Store Preferences', run: () => stopFollowing(key) },
  ];
}

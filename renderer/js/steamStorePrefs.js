// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Following the store preferences of the user's Steam account (steamPrefs.js):
// signing in on Steam's page (Settings › Users and Accounts › Linked Platforms),
// and reading them again from time to time with that sign-in, out of sight.
// Only the preferences are read from the page and saved; the sign-in stays in
// the page's own browser profile.

import { api, state, setSetting, pushNotification } from './state.js';
import { h, timeAgo } from './util.js';
import { confirmDialog } from './ui/dialogs.js';
import { webSignIn } from './ui/weblogin.js';
import { parseUserData, prefsOf } from './steamPrefs.js';

const PARTITION = 'persist:steamstore';
const PAGE = 'https://store.steampowered.com/account/preferences'; // sends to the sign-in page first when signed out
const REFRESH_EVERY = 60 * 60 * 1000;
const QUIET_FOR = 25000;

/** The preferences in use now. */
export const storePrefs = () => prefsOf(state.settings.steamStorePrefs);
const linked = () => !!state.settings.steamStorePrefs;

// Run in Steam's page. (Synchronous: the launcher gets a script's value, not what a promise gives.)
const READ = `(() => {
  if (location.hostname !== 'store.steampowered.com' || !/^\\/account\\//.test(location.pathname)) return null;
  try {
    const x = new XMLHttpRequest();
    x.open('GET', '/dynamicstore/userdata/?t=' + Date.now(), false);
    x.send();
    const d = JSON.parse(x.responseText);
    return JSON.stringify({ rgExcludedContentDescriptorIDs: d.rgExcludedContentDescriptorIDs, rgExcludedTags: d.rgExcludedTags, rgIgnoredApps: d.rgIgnoredApps });
  } catch { return null; }
})()`;
const SIGN_OUT = `(() => {
  try {
    const m = document.cookie.match(/(?:^|; )sessionid=([^;]+)/);
    const x = new XMLHttpRequest();
    x.open('POST', '/logout/', false);
    x.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded');
    x.send('sessionid=' + (m ? m[1] : ''));
  } catch {}
  return true;
})()`;

const parse = (text) => {
  try {
    return parseUserData(JSON.parse(text));
  } catch {
    return null;
  }
};
const save = (prefs) => setSetting('steamStorePrefs', { ...prefs, at: Date.now() });

/** Steam's preferences page out of sight: what the script gives there, or null (signed out, no connection). */
function quietly(script) {
  return new Promise((resolve) => {
    const web = document.createElement('webview');
    web.setAttribute('partition', PARTITION);
    web.setAttribute('useragent', navigator.userAgent.replace(/ (?:Electron|ps5[\w-]*)\/\S+/gi, ''));
    web.setAttribute('src', PAGE);
    // (Not opaque, so the page never comes on screen: bridge.js follow().)
    const box = h('div', { style: { position: 'fixed', left: '0', top: '0', width: '64rem', height: '48rem', opacity: '0', pointerEvents: 'none' } }, web);
    let timer = 0;
    const done = (v) => {
      clearTimeout(timer);
      box.remove();
      resolve(v);
    };
    timer = setTimeout(() => done(null), QUIET_FOR);
    web.addEventListener('did-fail-load', (e) => e.isMainFrame !== false && done(null));
    web.addEventListener('dom-ready', async () => {
      let url = '';
      try {
        url = web.getURL();
      } catch {}
      if (/^https:\/\/store\.steampowered\.com\/login/i.test(url)) return done(null);
      if (!/^https:\/\/store\.steampowered\.com\/account\//i.test(url)) return;
      done(await web.executeJavaScript(script).catch(() => null));
    });
    document.body.append(box);
  });
}

let reading = null;
let triedAt = 0;
/** Read them again (force: now; otherwise when it's been a while). True when they were read. */
export function refreshStorePrefs({ force = false } = {}) {
  if (!linked()) return Promise.resolve(false);
  if (reading) return reading;
  const now = Date.now();
  if (!force && now - Math.max(triedAt, state.settings.steamStorePrefs.at || 0) < REFRESH_EVERY) return Promise.resolve(false);
  triedAt = now;
  reading = quietly(READ)
    .then(async (text) => {
      const prefs = parse(text);
      // Signed out meanwhile, or no answer: the ones read last stay. Not when following stopped meanwhile.
      if (!prefs || !linked()) return false;
      await save(prefs);
      return true;
    })
    .finally(() => (reading = null));
  return reading;
}

async function follow() {
  const text = await webSignIn({
    title: 'Sign In to Steam',
    sub: 'Sign in on Steam’s page below. The launcher only reads your store preferences.',
    partition: PARTITION,
    start: PAGE,
    check: async (url, web) => {
      const found = /^https:\/\/store\.steampowered\.com\/account\//i.test(url) ? await web.executeJavaScript(READ) : null;
      return parse(found) ? found : null;
    },
  });
  if (!text) return;
  await save(parse(text));
  pushNotification({ icon: 'steam', title: 'Steam Store', body: 'The store now follows your Steam preferences.' });
}

async function stopFollowing() {
  const ok = await confirmDialog({
    title: 'Stop Following Steam?',
    message: 'The store goes back to what Steam hides for visitors, and the launcher signs out of the Steam Store.',
    confirmLabel: 'Stop Following',
  });
  if (!ok) return;
  await setSetting('steamStorePrefs', null);
  if (reading) await reading;
  await quietly(SIGN_OUT);
}

/** Settings › Users and Accounts › Linked Platforms. */
export function storePrefsItems() {
  if (!linked()) {
    return [
      { type: 'action', icon: 'user', label: 'Follow Your Steam Store Preferences', run: () => follow() },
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
      value: timeAgo(state.settings.steamStorePrefs.at),
      run: async () => {
        // The sign-in ran out: Steam's page again.
        if (!(await refreshStorePrefs({ force: true })) && linked()) await follow();
      },
    },
    { type: 'action', icon: 'exit', label: 'Stop Following Steam Store Preferences', run: () => stopFollowing() },
  ];
}

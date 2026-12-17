// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// A service's own sign-in page, in the launcher: Epic Games (epic.js) and
// Microsoft for the Xbox library (xbox.js). The user signs in there as on
// the service's site; the page it ends on carries a one-time code, which is
// read from it and handed to the launcher (src-tauri/src/legendary.rs,
// xboxlive.rs). Each page keeps to its service's sites and the accounts it
// lets people sign in with (src-tauri/src/webview.rs); the right stick moves a
// pointer over it (ui/webpointer.js), and text fields get the keyboard.

import { h } from '../util.js';
import { sfx } from '../sound.js';
import { mountOverlay } from './overlay.js';
import { renderHints } from './glyphs.js';
import { WebPointer } from './webpointer.js';
import { t } from '../i18n.js';

/**
 * @param {{ title: string, sub: string, partition: string, start: string,
 *   check: (url: string, web: any) => Promise<string|false|null> }} opts
 *   check, about every 0.7 s: the code once the page has it (the sign-in is
 *   done), false to start over on the sign-in page, null to keep waiting.
 * Resolves with the code, or null when the user backs out.
 */
export function webSignIn({ title, sub, partition, start, check }) {
  return new Promise((resolve) => {
    const box = h('div', { class: 'el-web loading' }, h('div', { class: 'su-web-load', html: '<span class="spinner"></span>' }));
    let web = null;
    let timer = 0;
    let checking = false;
    let finished = false;

    const mount = (url) => {
      if (web) web.remove();
      const w = document.createElement('webview');
      w.className = 'su-webview';
      w.setAttribute('partition', partition);
      // Sign-in pop-ups (another account's sign-in) open in this same view.
      w.setAttribute('allowpopups', '');
      w.setAttribute('useragent', navigator.userAgent.replace(/ (?:Electron|ps5[\w-]*)\/\S+/gi, ''));
      w.setAttribute('src', url);
      web = w;
      box.prepend(w);
      const busy = (on) => {
        clearTimeout(box._busy);
        box.classList.toggle('loading', on);
        if (on) box._busy = setTimeout(() => box.classList.remove('loading'), 6000);
      };
      w.addEventListener('did-start-navigation', (e) => e.isMainFrame && !e.isInPlace && busy(true));
      w.addEventListener('dom-ready', () => {
        w._ready = true;
        busy(false);
        // About 900 CSS pixels across, whatever the screen.
        try {
          w.setZoomFactor(Math.max(0.6, Math.min(1.6, (box.clientWidth || 900) / 900)));
        } catch {}
      });
      w.addEventListener('did-fail-load', (e) => e.isMainFrame && busy(false));
      // The page closed itself: start again.
      w.addEventListener('close', () => web === w && !finished && setTimeout(() => web === w && !finished && mount(start), 300));
    };
    mount(start);

    const hints = h('div', { class: 'dlg-hints' });
    renderHints(hints, [
      ['rstick', 'Move'],
      ['confirm', 'Click'],
      ['back', 'Cancel'],
    ]);
    const root = h(
      'div',
      { class: 'overlay dialog-overlay web-login-overlay' },
      h('div', { class: 'dialog web-login' }, h('div', { class: 'dlg-title', text: t(title) }), h('div', { class: 'el-sub', text: t(sub) }), box, hints)
    );
    const pointer = new WebPointer(box, { getWeb: () => web, onWake: () => pointer.show() });

    timer = setInterval(async () => {
      if (finished || checking || !web || !web.isConnected) return;
      let url = '';
      try {
        url = web.getURL();
      } catch {
        return;
      }
      checking = true;
      let r = null;
      try {
        r = await check(url, web);
      } catch {}
      checking = false;
      if (finished) return;
      if (r) done(r);
      else if (r === false && web._ready) web.loadURL(start).catch(() => {});
    }, 700);

    const ctl = mountOverlay(
      root,
      (action) => {
        switch (action) {
          case 'confirm':
            pointer.click();
            break;
          case 'up':
          case 'down':
            pointer.scroll(action === 'up' ? -1 : 1);
            break;
          case 'back':
            sfx.back();
            done(null);
            break;
          default:
            sfx.bump();
        }
        return true;
      },
      { dimApp: true, onClose: () => done(null) }
    );
    sfx.open();
    // The pointer out in the middle of the page, once the dialog has its size.
    requestAnimationFrame(() => requestAnimationFrame(() => !finished && pointer.show()));

    function done(code) {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      clearTimeout(box._busy);
      if (code) sfx.select();
      pointer.destroy();
      ctl.close();
      // The page goes with the dialog (after its closing animation).
      setTimeout(() => web && web.remove(), 400);
      resolve(code);
    }
  });
}

/* Epic Games -------------------------------------------------------- */

// Epic's sign-in, ending on the page that shows the code for Legendary's client.
const EPIC_REDIRECT = 'https://www.epicgames.com/id/api/redirect?clientId=34a02cf8f4414e29b15921876da36f9a&responseType=code';
export const EPIC_LOGIN = `https://www.epicgames.com/id/login?redirectUrl=${encodeURIComponent(EPIC_REDIRECT)}`;

/**
 * Where Epic's sign-in is at (also the setup's page, views/setup.js): the
 * code once it shows it, false when it ended without one (not signed in
 * after all), null while it's still going.
 */
export async function epicCodeOn(url, web) {
  if (!/^https:\/\/www\.epicgames\.com\/id\/api\/redirect/i.test(url)) return null;
  // A small page of JSON: the code, or null when not signed in after all.
  const code = await web.executeJavaScript(`(() => {
    try { const j = JSON.parse(document.body ? document.body.innerText : ''); return j && j.authorizationCode || null; } catch { return null; }
  })()`);
  return code || false;
}

/** Epic's sign-in: resolves with the authorization code, or null. */
export function epicLoginPage() {
  return webSignIn({
    title: 'Sign In to Epic Games',
    sub: 'Sign in on Epic’s page below. The launcher takes it from there.',
    partition: 'persist:epic',
    start: EPIC_LOGIN,
    check: epicCodeOn,
  });
}

/* Microsoft (Xbox) --------------------------------------------------- */

/**
 * Microsoft's sign-in for the user's own app ID: resolves with { code, state }
 * from the page it ends on (the app registration's redirect URI), or null.
 * An error Microsoft reports there comes back as { error }.
 */
export async function xboxLoginPage({ url, redirect }) {
  const r = await webSignIn({
    title: 'Sign In to Xbox',
    sub: 'Sign in with the Microsoft account of your Xbox profile. The launcher takes it from there.',
    partition: 'persist:xbox',
    start: url,
    async check(now) {
      const r = xboxResultOn(now, redirect);
      return r ? JSON.stringify(r) : null;
    },
  });
  return r ? JSON.parse(r) : null;
}

/**
 * Microsoft's sign-in once it's on the redirect URI (also the setup's page):
 * { code, state }, or { error } when Microsoft reports one; null before.
 */
export function xboxResultOn(url, redirect) {
  if (!url || !redirect || !url.toLowerCase().startsWith(redirect.toLowerCase())) return null;
  const q = new URL(url).searchParams;
  if (q.get('code')) return { code: q.get('code'), state: q.get('state') || '' };
  return { error: q.get('error_description') || q.get('error') || 'Microsoft didn’t sign you in.' };
}

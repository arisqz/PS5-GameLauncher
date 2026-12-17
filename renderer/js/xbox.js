// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The Xbox library through Microsoft sign-in (src-tauri/src/xboxlive.rs):
// controller-friendly QR / Device Code sign-in (plus browser fallback),
// signed-in gamertag, signing in and out (Settings › Users and Accounts › Linked Platforms).

import { api, emit, pushNotification } from './state.js';
import { h, escapeHtml } from './util.js';
import { sfx } from './sound.js';
import { mouseActive } from './input.js';
import { mountOverlay, FocusList } from './ui/overlay.js';
import { renderHints } from './ui/glyphs.js';
import { confirmDialog } from './ui/dialogs.js';
import { xboxLoginPage } from './ui/weblogin.js';
import { qrSvg } from './ui/qrcode.js';
import { t } from './i18n.js';

/** { configured, hasBuiltin, account, signingIn, refreshing, games, error, redirect } */
export const xbox = { state: null };

api.on('xbox:state', (s) => {
  xbox.state = s;
  emit('xbox');
});

export async function loadXbox() {
  try {
    xbox.state = await api.xboxState();
  } catch {}
  emit('xbox');
}

const clean = (err) => String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** Controller-friendly Device Code + QR code sign-in overlay (scan on phone at microsoft.com/link). */
export function xboxDeviceSignIn() {
  const duringSetup = document.body.classList.contains('in-setup');
  return new Promise((resolve) => {
    sfx.select();
    let settled = false;
    let unsub = null;

    const qrSlot = h('div', { class: 'xq-qr loading' }, h('span', { class: 'xq-spin' }));
    const urlEl = h('div', { class: 'xq-url', text: t('Getting a sign-in code…') });
    const codeEl = h('div', { class: 'xq-code' });
    const statusEl = h('div', { class: 'xq-status', text: t('On your phone or browser, scan the QR code and enter the code shown here.') });
    const actionsEl = h('div', { class: 'dlg-actions xq-actions' });
    const hints = h('div', { class: 'dlg-hints' });
    renderHints(hints, [
      ['confirm', 'Select'],
      ['back', 'Cancel'],
    ]);

    const root = h(
      'div',
      { class: 'overlay dialog-overlay' },
      h(
        'div',
        { class: 'dialog xbox-qr-dialog' },
        h('div', { class: 'dlg-title', text: t('Sign In to Xbox') }),
        h('div', { class: 'xq-body' }, qrSlot, h('div', { class: 'xq-info' }, urlEl, codeEl, statusEl)),
        actionsEl,
        hints
      )
    );

    let nav = new FocusList([]);
    const setButtons = (defs) => {
      const els = defs.map((d, i) => {
        const b = h('button', {
          class: `dlg-btn fx${d.primary ? ' primary' : ''}`,
          text: t(d.label),
          onmouseenter: () => mouseActive() && nav.set(i),
          onclick: () => d.run(),
        });
        b._run = d.run;
        return b;
      });
      actionsEl.replaceChildren(...els);
      nav = new FocusList(els, { index: 0 });
    };

    const done = (ok) => {
      if (settled) return;
      settled = true;
      if (unsub) unsub();
      if (!ok) api.xboxDeviceCancel().catch(() => {});
      ctl.close();
      loadXbox();
      resolve(ok);
    };

    const start = async () => {
      qrSlot.className = 'xq-qr loading';
      qrSlot.replaceChildren(h('span', { class: 'xq-spin' }));
      urlEl.textContent = t('Getting a sign-in code…');
      codeEl.textContent = '';
      statusEl.classList.remove('err');
      statusEl.textContent = t('Connecting to Microsoft…');
      setButtons([{ label: 'Cancel', run: () => { sfx.back(); done(false); } }]);
      try {
        const res = await api.xboxDeviceStart();
        if (settled) return;
        const shortUrl = String(res.verificationUri || 'https://www.microsoft.com/link').replace(/^https?:\/\//i, '');
        urlEl.textContent = shortUrl;
        codeEl.textContent = res.userCode || '';
        statusEl.textContent = t('Scan the QR code on your phone or open {url}, enter this code, and approve access.', { url: shortUrl });
        qrSlot.className = 'xq-qr';
        try {
          qrSlot.innerHTML = qrSvg(res.verificationUri || 'https://www.microsoft.com/link');
        } catch {
          qrSlot.replaceChildren();
        }
        setButtons([
          { label: 'Open in Browser', run: () => { sfx.select(); api.openExternal(res.verificationUri || 'https://www.microsoft.com/link'); } },
          { label: 'Cancel', run: () => { sfx.back(); done(false); } },
        ]);
      } catch (err) {
        if (settled) return;
        sfx.error();
        qrSlot.className = 'xq-qr empty';
        qrSlot.replaceChildren();
        urlEl.textContent = t('Can’t sign in to Xbox');
        codeEl.textContent = '';
        statusEl.classList.add('err');
        statusEl.textContent = clean(err);
        setButtons([
          { label: 'Try Again', primary: true, run: () => { sfx.select(); start(); } },
          { label: 'Sign In in Browser', run: async () => { done(false); await xboxSignIn(); } },
          { label: 'Cancel', run: () => { sfx.back(); done(false); } },
        ]);
      }
    };

    unsub = api.on('xbox:device', (ev) => {
      if (settled || !ev) return;
      if (ev.status === 'done') {
        sfx.confirm();
        pushNotification({
          title: t('Signed in to Xbox as {name}', { name: ev.account || 'Xbox' }),
          body: t('Your Xbox games are coming to the Game Library.'),
          icon: 'user',
          kind: 'system',
          duringSetup,
        });
        done(true);
      } else if (ev.status === 'error') {
        sfx.error();
        qrSlot.className = 'xq-qr empty';
        qrSlot.replaceChildren();
        codeEl.textContent = '';
        statusEl.classList.add('err');
        statusEl.textContent = ev.error || t('Sign-in failed. Try again.');
        setButtons([
          { label: 'Try Again', primary: true, run: () => { sfx.select(); start(); } },
          { label: 'Sign In in Browser', run: async () => { done(false); await xboxSignIn(); } },
          { label: 'Cancel', run: () => { sfx.back(); done(false); } },
        ]);
      }
    });

    const ctl = mountOverlay(
      root,
      (action) => {
        if (action === 'back') {
          sfx.back();
          done(false);
          return true;
        }
        if (action === 'left' || action === 'right') {
          nav.move(action === 'left' ? -1 : 1) ? sfx.move() : sfx.bump();
          return true;
        }
        if (action === 'confirm' && nav.current && nav.current._run) {
          nav.current._run();
          return true;
        }
        return true;
      },
      {
        dimApp: true,
        onClose: () => {
          if (!settled) {
            settled = true;
            if (unsub) unsub();
            api.xboxDeviceCancel().catch(() => {});
            resolve(false);
          }
        },
      }
    );

    start();
  });
}

export async function xboxSignIn() {
  let start;
  try {
    start = await api.xboxLoginUrl();
  } catch (err) {
    pushNotification({ error: true, title: 'Can’t sign in to Xbox', body: clean(err), icon: 'info', kind: 'system', template: 'A' });
    return false;
  }
  const r = await xboxLoginPage(start);
  if (!r) return false;
  return xboxLoginWith(r);
}

/**
 * Finish signing in with what Microsoft's page ended on ({ code, state } or
 * { error }). Also the setup's Xbox step.
 */
export async function xboxLoginWith(r) {
  // (The setup holds back pop-ups: not these.)
  const duringSetup = document.body.classList.contains('in-setup');
  if (r.error) {
    pushNotification({ error: true, title: 'Can’t sign in to Xbox', body: r.error, icon: 'info', kind: 'system', template: 'A', duringSetup });
    return false;
  }
  try {
    const res = await api.xboxLogin(r.code, r.state);
    pushNotification({ title: t('Signed in to Xbox as {name}', { name: res.account }), body: t('Your Xbox games are coming to the Game Library.'), icon: 'user', kind: 'system', duringSetup });
    return true;
  } catch (err) {
    pushNotification({ error: true, title: 'Can’t sign in to Xbox', body: clean(err), icon: 'info', kind: 'system', template: 'A', duringSetup });
    return false;
  } finally {
    loadXbox();
  }
}

export async function xboxSignOut() {
  const ok = await confirmDialog({
    title: 'Sign out of Xbox?',
    message: 'Xbox games you haven’t installed leave the Game Library. Installed ones stay.',
    confirmLabel: 'Sign Out',
    danger: true,
  });
  if (!ok) return;
  try {
    xbox.state = await api.xboxLogout();
    emit('xbox');
  } catch (err) {
    pushNotification({ error: true, title: 'Can’t sign out of Xbox', body: clean(err), icon: 'info', kind: 'system', template: 'A' });
  }
}

/** The row for the app ID the user registered (Settings and the setup). */
export function xboxAppIdRow() {
  return {
    type: 'text',
    key: 'xboxClientId',
    label: 'Xbox App ID',
    placeholder: '00000000-0000-0000-0000-000000000000',
    after: () => loadXbox(),
  };
}

/** Settings › Users and Accounts › Linked Platforms: the Xbox rows. */
export function xboxItems() {
  const s = xbox.state;
  if (!s) return [];
  const appId = xboxAppIdRow();
  if (s.signingIn) return [{ type: 'info', label: 'Xbox', value: 'Signing in…' }];
  if (!s.account) {
    return [
      s.configured ? { type: 'action', icon: 'user', label: 'Sign In to Xbox (Phone / QR)', run: () => xboxDeviceSignIn() } : null,
      s.configured ? { type: 'action', icon: 'external', label: 'Sign In to Xbox (Browser)', run: () => xboxSignIn() } : null,
      appId,
      {
        type: 'note',
        label: s.hasBuiltin
          ? t('PC Game Pass games can be browsed and downloaded directly in the Store without signing in. Sign in to Xbox to also show your played Xbox PC games in the Game Library. Custom Xbox App ID is optional.')
          : t(
              'PC Game Pass games can be browsed and downloaded directly in the Store without signing in. To also list your played Xbox PC games in the Game Library, enter an Entra App ID (portal.azure.com › App registrations › Personal Microsoft accounts only, “Allow public client flows” enabled, redirect URI {uri}).',
              { uri: s.redirect }
            ),
      },
    ].filter(Boolean);
  }
  return [
    { type: 'info', label: 'Xbox', value: s.account },
    {
      type: 'action',
      icon: 'refresh',
      label: 'Refresh Xbox Library',
      value: s.refreshing ? 'Refreshing…' : s.error || t('{n} games', { n: s.games || 0 }),
      run: () => api.xboxRefresh(),
    },
    { type: 'action', icon: 'exit', label: 'Sign Out of Xbox', run: () => xboxSignOut() },
    appId,
    { type: 'note', label: 'Xbox Live lists the PC games you’ve played, not every game you own: a game appears once you’ve started it. Browse and download PC Game Pass titles anytime in the Store.' },
  ];
}

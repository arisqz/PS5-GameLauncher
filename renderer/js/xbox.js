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

/** Controller-friendly PS5-style full-screen Device Code + QR sign-in (scan on phone at microsoft.com/link). */
export function xboxDeviceSignIn() {
  const duringSetup = document.body.classList.contains('in-setup');
  return new Promise((resolve) => {
    sfx.select();
    let settled = false;
    let unsub = null;

    const qrSlot = h('div', { class: 'psl-qr loading' }, h('span', { class: 'xq-spin' }));
    const step1El = h('div', { class: 'psl-step', text: t('1. Getting a sign-in code…') });
    const step2El = h('div', { class: 'psl-step', text: t('2. Enter this code. You’ll soon move to the next screen.') });
    const codeEl = h('div', { class: 'psl-code' });
    const statusEl = h('div', { class: 'psl-sub', text: t('Connecting to Microsoft…') });
    const actionsEl = h('div', { class: 'psl-actions' });

    const xboxBadge =
      '<span class="lp-badge lp-xbox lg"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M4.102 21.033C6.211 22.881 8.977 24 12 24c3.026 0 5.789-1.119 7.902-2.967 1.877-1.912-4.316-8.709-7.902-11.417-3.582 2.708-9.779 9.505-7.898 11.417zm11.16-14.406c2.5 2.961 7.484 10.313 6.076 12.912C23.002 17.48 24 14.861 24 12.004c0-3.34-1.365-6.362-3.57-8.536 0 0-.027-.022-.082-.042-.063-.022-.152-.045-.281-.045-.592 0-1.985.446-4.805 3.246zM3.654 3.426c-.057.02-.082.041-.086.042C1.365 5.642 0 8.664 0 12.004c0 2.854.998 5.473 2.661 7.533-1.401-2.605 3.579-9.951 6.08-12.91-2.82-2.8-4.213-3.246-4.805-3.246-.13 0-.219.023-.282.045zM12 3.551S9.055 1.828 6.755 1.746c-.903-.033-1.454.295-1.521.339C7.379.718 9.607 0 12 0c2.393 0 4.621.718 6.766 2.085-.067-.044-.618-.372-1.521-.339C14.945 1.828 12 3.551 12 3.551z"/></svg></span>';

    const root = h(
      'div',
      { class: 'overlay sel-overlay ga-overlay psl-overlay' },
      h(
        'div',
        { class: 'ga-body psl-body' },
        h('div', { class: 'psl-head', html: `${xboxBadge}<span>${escapeHtml(t('Link with Xbox'))}</span>` }),
        h(
          'div',
          { class: 'psl-grid' },
          h('div', { class: 'psl-col psl-left' }, step1El, qrSlot),
          h('div', { class: 'psl-col psl-right' }, step2El, codeEl, statusEl)
        ),
        h(
          'div',
          { class: 'psl-foot' },
          h('div', { class: 'psl-alt', text: t("Alternatively, you can sign in to Xbox using this launcher's built-in browser.") }),
          actionsEl
        )
      )
    );
    const parentHidden = document.querySelector('.lp-overlay');
    if (parentHidden) parentHidden.classList.add('sub-hidden');

    let nav = new FocusList([]);
    const setButtons = (defs) => {
      const els = defs.map((d, i) => {
        const b = h('button', {
          class: `psl-btn fx${d.primary ? ' primary' : ''}`,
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
      if (parentHidden) parentHidden.classList.remove('sub-hidden');
      if (unsub) unsub();
      if (!ok) api.xboxDeviceCancel().catch(() => {});
      ctl.close();
      loadXbox();
      resolve(ok);
    };

    const start = async () => {
      qrSlot.className = 'psl-qr loading';
      qrSlot.replaceChildren(h('span', { class: 'xq-spin' }));
      step1El.textContent = t('1. Getting a sign-in code…');
      codeEl.textContent = '';
      statusEl.classList.remove('err');
      statusEl.textContent = t('Connecting to Microsoft…');
      setButtons([{ label: 'Cancel', run: () => { sfx.back(); done(false); } }]);
      try {
        const res = await api.xboxDeviceStart();
        if (settled) return;
        const uri = res.verificationUri || 'https://www.microsoft.com/link';
        const shortUrl = String(uri).replace(/^https?:\/\//i, '');
        step1El.textContent = t('1. Scan this QR code or go to {url}.', { url: shortUrl });
        codeEl.textContent = res.userCode || '';
        statusEl.textContent = t('Waiting for approval on your phone or browser…');
        qrSlot.className = 'psl-qr';
        try {
          qrSlot.innerHTML = qrSvg(uri);
        } catch {
          qrSlot.replaceChildren();
        }
        setButtons([
          { label: 'Use Browser', primary: true, run: async () => { sfx.select(); done(false); await xboxSignIn(); } },
          { label: 'Cancel', run: () => { sfx.back(); done(false); } },
        ]);
      } catch (err) {
        if (settled) return;
        sfx.error();
        qrSlot.className = 'psl-qr empty';
        qrSlot.replaceChildren();
        step1El.textContent = t('Can’t sign in to Xbox');
        codeEl.textContent = '';
        statusEl.classList.add('err');
        statusEl.textContent = clean(err);
        setButtons([
          { label: 'Try Again', primary: true, run: () => { sfx.select(); start(); } },
          { label: 'Use Browser', run: async () => { sfx.select(); done(false); await xboxSignIn(); } },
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
        qrSlot.className = 'psl-qr empty';
        qrSlot.replaceChildren();
        codeEl.textContent = '';
        statusEl.classList.add('err');
        statusEl.textContent = ev.error || t('Sign-in failed. Try again.');
        setButtons([
          { label: 'Try Again', primary: true, run: () => { sfx.select(); start(); } },
          { label: 'Use Browser', run: async () => { sfx.select(); done(false); await xboxSignIn(); } },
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
        onClose: () => {
          if (parentHidden) parentHidden.classList.remove('sub-hidden');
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

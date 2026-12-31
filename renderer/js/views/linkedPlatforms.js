// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Settings › Users and Accounts › Linked Platforms: PS5-style Linked Services
// list with brand logos (Steam, Epic Games, Xbox, Spotify, Discord), dedicated
// Settings sub-pages using the same PS5 light background, and a PS5-style QR +
// "Use Browser" linking screen.

import { h, escapeHtml } from '../util.js';
import { api, state, on, pushNotification } from '../state.js';
import { sfx } from '../sound.js';
import { mouseActive } from '../input.js';
import { mountOverlay, FocusList } from '../ui/overlay.js';
import { confirmDialog, infoDialog } from '../ui/dialogs.js';
import { openBrowser } from '../ui/browser.js';
import { rowHtml, activateRow } from '../ui/rows.js';
import { qrSvg } from '../ui/qrcode.js';
import { epic, loadEpic, epicSignIn, epicSignOut } from '../epic.js';
import { xbox, loadXbox, xboxDeviceSignIn, xboxSignIn, xboxSignOut, xboxAppIdRow } from '../xbox.js';
import { party, loadDiscord, discordSetup, discordConnect, discordDisconnect, discordForget, statusText as discordStatusText } from '../discord.js';
import { spotify, spotifyMark, loadSpotify, spotifySetup, spotifyConnect, spotifyDisconnect, spotifyForget, spotifyStatusText } from '../spotify.js';
import { steam, loadFriends, setFriendsKey, forgetFriendsKey } from '../steamfriends.js';
import { t } from '../i18n.js';

const BRAND_SVGS = {
  steam:
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.605 0 11.979 0zM7.54 18.21l-1.473-.61c.262.543.714.999 1.314 1.25 1.297.539 2.793-.076 3.332-1.375.263-.63.264-1.319.005-1.949s-.75-1.121-1.377-1.383c-.624-.26-1.29-.249-1.878-.03l1.523.63c.956.4 1.409 1.5 1.009 2.455-.397.957-1.497 1.41-2.454 1.012H7.54zm11.415-9.303c0-1.662-1.353-3.015-3.015-3.015-1.665 0-3.015 1.353-3.015 3.015 0 1.665 1.35 3.015 3.015 3.015 1.663 0 3.015-1.35 3.015-3.015zm-5.273-.005c0-1.252 1.013-2.266 2.265-2.266 1.249 0 2.266 1.014 2.266 2.266 0 1.251-1.017 2.265-2.266 2.265-1.253 0-2.265-1.014-2.265-2.265z"/></svg>',
  // Authentic Epic Games shield with all four letters (E P I C) + bottom crest.
  epic:
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
    '<path fill-rule="evenodd" d="M3.5 1.2C2.3 1.2 1.7 1.8 1.7 3v14.8c0 1 .5 1.7 1.4 2.1l8.2 3.3c.45.18.95.18 1.4 0l8.2-3.3c.9-.4 1.4-1.1 1.4-2.1V3c0-1.2-.6-1.8-1.8-1.8H3.5zm-.1 1.7h17.2v14.7l-8.6 3.5-8.6-3.5V2.9z"/>' +
    '<path d="M4.8 5.2h3.1v1.25H6.2v1.6h1.5v1.2H6.2v1.8h1.75v1.25H4.8V5.2zm4.05 0h2.05c1.1 0 1.75.62 1.75 1.75v1.05c0 1.13-.65 1.75-1.75 1.75h-.65v2.55h-1.4V5.2zm1.4 1.22v2.1h.55c.35 0 .52-.2.52-.62v-.86c0-.42-.17-.62-.52-.62h-.55zm3.3-1.22h1.4v7.1h-1.4V5.2zm4.2 0c1.05 0 1.65.56 1.65 1.65v.78h-1.35v-.72c0-.32-.14-.46-.4-.46s-.4.14-.4.46v3.7c0 .32.14.46.4.46s.4-.14.4-.46v-.82h1.35v.86c0 1.09-.6 1.65-1.65 1.65s-1.7-.56-1.7-1.65V6.85c0-1.09.65-1.65 1.7-1.65z"/>' +
    '<path d="M9.1 14.3h5.8v1.15L12 16.7l-2.9-1.25V14.3z"/>' +
    '</svg>',
  xbox:
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M4.102 21.033C6.211 22.881 8.977 24 12 24c3.026 0 5.789-1.119 7.902-2.967 1.877-1.912-4.316-8.709-7.902-11.417-3.582 2.708-9.779 9.505-7.898 11.417zm11.16-14.406c2.5 2.961 7.484 10.313 6.076 12.912C23.002 17.48 24 14.861 24 12.004c0-3.34-1.365-6.362-3.57-8.536 0 0-.027-.022-.082-.042-.063-.022-.152-.045-.281-.045-.592 0-1.985.446-4.805 3.246zM3.654 3.426c-.057.02-.082.041-.086.042C1.365 5.642 0 8.664 0 12.004c0 2.854.998 5.473 2.661 7.533-1.401-2.605 3.579-9.951 6.08-12.91-2.82-2.8-4.213-3.246-4.805-3.246-.13 0-.219.023-.282.045zM12 3.551S9.055 1.828 6.755 1.746c-.903-.033-1.454.295-1.521.339C7.379.718 9.607 0 12 0c2.393 0 4.621.718 6.766 2.085-.067-.044-.618-.372-1.521-.339C14.945 1.828 12 3.551 12 3.551z"/></svg>',
  spotify: spotifyMark,
  discord:
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994.021-.041.001-.09-.041-.106a13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/></svg>',
};

export function platformBadgeHtml(id, cls = '') {
  return `<span class="lp-badge lp-${id}${cls ? ` ${cls}` : ''}">${BRAND_SVGS[id] || ''}</span>`;
}

/** Load live connection state for every linked platform. */
export function loadLinkedPlatforms() {
  const linux = state.info.platform === 'linux';
  loadFriends();
  loadDiscord();
  if (!linux) {
    loadEpic();
    loadXbox();
    loadSpotify();
  }
}

function steamStatus() {
  const sf = steam.state;
  const persona = state.info.steam?.persona || sf?.self?.name;
  if (sf?.status === 'ready' && !sf.error) return { value: persona || 'Linked', ok: true };
  if (state.info.steam) return { value: persona || 'Detected', ok: true };
  return { value: 'Not linked', ok: false };
}

function epicStatus() {
  const s = epic.state;
  if (s?.installing) return { value: t('Downloading Legendary… {p}%', { p: Math.round((s.progress || 0) * 100) }), ok: false };
  if (s?.signingIn) return { value: 'Signing in…', ok: false };
  if (s?.account) return { value: s.account, ok: true };
  if (state.info.epic) return { value: 'Launcher detected', ok: false };
  return { value: 'Not linked', ok: false };
}

function xboxStatus() {
  const s = xbox.state;
  if (s?.signingIn) return { value: 'Signing in…', ok: false };
  if (s?.account) return { value: s.account, ok: true };
  return { value: 'Not linked', ok: false };
}

function spotifyStatus() {
  const s = spotify.state;
  if (s?.status === 'ready') return { value: s.user?.name || 'Linked', ok: true };
  if (s?.status === 'connecting' || s?.status === 'authorizing') return { value: 'Connecting…', ok: false };
  return { value: 'Not linked', ok: false };
}

function discordStatus() {
  const s = party.state;
  if (s?.status === 'ready') return { value: s.user?.name || 'Linked', ok: true };
  if (s?.status === 'connecting' || s?.status === 'authorizing') return { value: 'Connecting…', ok: false };
  if (s?.configured) return { value: discordStatusText(s), ok: false };
  return { value: 'Not linked', ok: false };
}

const PLATFORMS = [
  { id: 'steam', name: 'Steam', status: steamStatus },
  { id: 'epic', name: 'Epic Games', status: epicStatus, windowsOnly: true },
  { id: 'xbox', name: 'Xbox', status: xboxStatus, windowsOnly: true },
  { id: 'spotify', name: 'Spotify', status: spotifyStatus, windowsOnly: true },
  { id: 'discord', name: 'Discord', status: discordStatus },
];

/** Settings › Users and Accounts › Linked Platforms rows (PS5 Linked Services style). */
export function linkedPlatformItems(linux = state.info.platform === 'linux') {
  return [
    { type: 'note', label: 'Linked platforms can be connected with your account for additional features and benefits.' },
    ...PLATFORMS.filter((p) => !linux || !p.windowsOnly).map((p) => {
      const st = p.status();
      return {
        type: 'service',
        label: p.name,
        badgeHtml: platformBadgeHtml(p.id),
        value: st.value,
        valueClass: st.ok ? 'ok' : 'dim',
        run: () => openPlatformPage(p.id),
      };
    }),
  ];
}

/* ------------------------------------------------------------------ */
/* PS5-style Full-Screen QR + "Use Browser" Linking Screen             */
/* ------------------------------------------------------------------ */

/**
 * Full-screen PS5 "Link with <Platform>" screen using the Settings light-gray
 * background (no bottom-right hints, matching the rest of Settings).
 */
export function openLinkQrScreen({
  platform,
  title,
  url,
  step1,
  step2,
  code = '',
  subText = '',
  browserLabel = 'Use Browser',
  altNote = "Alternatively, you can sign in using this launcher's built-in browser.",
  extraAction = null,
  onBrowser = null,
}) {
  return new Promise((resolve) => {
    sfx.open();
    let settled = false;
    const shortUrl = String(url || '').replace(/^https?:\/\//i, '');
    const qrWrap = h('div', { class: 'psl-qr' });
    try {
      qrWrap.innerHTML = qrSvg(url);
    } catch {
      qrWrap.textContent = shortUrl;
    }
    const rightCol = h(
      'div',
      { class: 'psl-col psl-right' },
      h('div', { class: 'psl-step', text: t(step2) }),
      code ? h('div', { class: 'psl-code', text: code }) : null,
      subText ? h('div', { class: 'psl-sub', text: t(subText) }) : null
    );
    const btnDefs = [];
    if (extraAction) btnDefs.push(extraAction);
    if (onBrowser) btnDefs.push({ label: browserLabel, run: onBrowser });
    if (!btnDefs.length) btnDefs.push({ label: 'Back', run: () => close(false) });

    let nav;
    const btns = btnDefs.map((d, i) => {
      const el = h('button', {
        class: 'psl-btn fx',
        text: t(d.label),
        onmouseenter: () => mouseActive() && nav.set(i),
        onclick: () => {
          nav.set(i);
          activate(d);
        },
      });
      el._def = d;
      return el;
    });
    nav = new FocusList(btns, { index: btns.length - 1 });

    const body = h(
      'div',
      { class: 'ga-body psl-body' },
      h('div', { class: 'psl-head', html: `${platformBadgeHtml(platform, 'lg')}<span>${escapeHtml(t(title))}</span>` }),
      h(
        'div',
        { class: 'psl-grid' },
        h('div', { class: 'psl-col psl-left' }, h('div', { class: 'psl-step', text: t(step1, { url: shortUrl }) }), qrWrap),
        rightCol
      ),
      h(
        'div',
        { class: 'psl-foot' },
        h('div', { class: 'psl-alt', text: t(altNote) }),
        h('div', { class: 'psl-actions' }, ...btns)
      )
    );
    const root = h('div', { class: 'overlay sel-overlay ga-overlay psl-overlay' }, body);

    const parentHidden = document.querySelector('.lp-overlay');
    if (parentHidden) parentHidden.classList.add('sub-hidden');

    async function activate(def) {
      sfx.select();
      const res = await def.run?.();
      if (res !== false) close(true);
    }

    function cleanup() {
      if (parentHidden) parentHidden.classList.remove('sub-hidden');
    }

    function close(v = false) {
      if (settled) return;
      settled = true;
      cleanup();
      ctl.close();
      resolve(v);
    }

    const ctl = mountOverlay(
      root,
      (action) => {
        if (action === 'back') {
          sfx.back();
          close(false);
          return true;
        }
        if (action === 'left' || action === 'right' || action === 'up' || action === 'down') {
          const d = action === 'left' || action === 'up' ? -1 : 1;
          nav.move(d) ? sfx.move() : sfx.bump();
          return true;
        }
        if (action === 'confirm') {
          const cur = nav.current;
          if (cur?._def) activate(cur._def);
          return true;
        }
        return true;
      },
      {
        onClose: () => {
          cleanup();
          if (!settled) {
            settled = true;
            resolve(false);
          }
        },
      }
    );
  });
}

/* ------------------------------------------------------------------ */
/* Per-Platform Detail Sub-Pages (lean, PS5 Settings-aligned)          */
/* ------------------------------------------------------------------ */

function buildSteamRows() {
  const st = steam.state;
  const acct = state.info.steam ? state.info.steam.persona || 'Signed in' : 'Not detected';
  const items = [
    { type: 'info', label: 'Account', value: acct, valueClass: state.info.steam ? 'ok' : '' },
    {
      type: 'action',
      icon: 'link',
      label: st?.configured ? 'Update Steam Web API Key' : 'Link Steam Friends',
      value: st?.status === 'ready' && !st.error ? t('{n} friends', { n: st.friends.length }) : st?.configured ? st.error || 'Loading…' : undefined,
      valueClass: st?.status === 'ready' && !st.error ? 'ok' : '',
      run: () =>
        openLinkQrScreen({
          platform: 'steam',
          title: 'Link with Steam',
          url: 'https://steamcommunity.com/dev/apikey',
          step1: '1. Scan this QR code or go to {url}.',
          step2: '2. Sign in to Steam, register a key for localhost, copy it, and paste it here.',
          extraAction: {
            label: 'Paste Key',
            run: async () => {
              await setFriendsKey({ fromClipboard: true });
              return true;
            },
          },
          onBrowser: async () => {
            await openBrowser('https://steamcommunity.com/dev/apikey', { title: 'Steam Web API Key' });
            return false;
          },
        }),
    },
    {
      type: 'text',
      label: 'Steam Web API Key',
      secret: true,
      placeholder: '32 letters and numbers',
      get: () => (steam.state && steam.state.configured ? 'saved-key' : ''),
      set: (v) => (v ? setFriendsKey({ key: v }) : null),
    },
  ];
  if (st && st.configured) {
    items.push(
      { type: 'action', icon: 'refresh', label: 'Refresh Friends', run: () => loadFriends({ refresh: true }) },
      {
        type: 'action',
        icon: 'trash',
        label: 'Remove API Key',
        danger: true,
        run: async () => {
          if (await confirmDialog({ title: 'Remove Steam Friends?', message: 'The Steam Web API key is deleted from this PC.', confirmLabel: 'Remove', danger: true })) await forgetFriendsKey();
        },
      }
    );
  }
  items.push({
    type: 'note',
    label: 'Steam games, downloads and local trophies work automatically. A Steam Web API key adds online Friends and trophies for games not played on this PC.',
  });
  return items;
}

function buildEpicRows() {
  const s = epic.state;
  if (!s) return [{ type: 'info', label: 'Status', value: state.info.epic ? 'Launcher detected' : 'Not linked' }];
  if (s.installing) return [{ type: 'info', label: 'Status', value: t('Downloading Legendary… {p}%', { p: Math.round((s.progress || 0) * 100) }) }];
  if (s.signingIn) return [{ type: 'info', label: 'Status', value: 'Signing in…' }];
  if (!s.account) {
    return [
      { type: 'info', label: 'Status', value: s.error || 'Not linked' },
      { type: 'action', icon: 'link', label: 'Sign In to Epic Games', run: () => epicSignIn() },
      { type: 'note', label: 'Sign in once to show your Epic Games library, download in the background via Legendary, and view Epic Games trophies.' },
    ];
  }
  return [
    { type: 'info', label: 'Account', value: s.account, valueClass: 'ok' },
    {
      type: 'action',
      icon: 'refresh',
      label: 'Refresh Library',
      value: s.refreshing ? 'Refreshing…' : t('{n} games', { n: s.games || 0 }),
      run: () => api.legendaryRefresh(),
    },
    { type: 'action', icon: 'exit', label: 'Sign Out', danger: true, run: () => epicSignOut() },
    { type: 'note', label: t('Downloads use Legendary {v}.', { v: s.version || '' }) },
  ];
}

function buildXboxRows() {
  const s = xbox.state;
  const appId = xboxAppIdRow();
  if (!s) return [{ type: 'info', label: 'Status', value: 'Loading…' }];
  if (s.signingIn) return [{ type: 'info', label: 'Status', value: 'Signing in…' }];
  if (!s.account) {
    return [
      { type: 'info', label: 'Status', value: s.error || 'Not linked' },
      s.configured ? { type: 'action', icon: 'link', label: 'Link with Xbox', run: () => xboxDeviceSignIn() } : null,
      appId,
      {
        type: 'note',
        label: s.hasBuiltin
          ? 'Scan a QR code on your phone to link Xbox automatically. PC Game Pass games can also be browsed and downloaded in the Store without signing in.'
          : t('Enter a Microsoft Entra public App ID (Personal accounts, public client flows enabled, redirect {uri}) to link Xbox via QR code.', { uri: s.redirect }),
      },
    ].filter(Boolean);
  }
  return [
    { type: 'info', label: 'Gamertag', value: s.account, valueClass: 'ok' },
    {
      type: 'action',
      icon: 'refresh',
      label: 'Refresh Library',
      value: s.refreshing ? 'Refreshing…' : s.error || t('{n} games', { n: s.games || 0 }),
      run: () => api.xboxRefresh(),
    },
    { type: 'action', icon: 'exit', label: 'Sign Out', danger: true, run: () => xboxSignOut() },
    appId,
  ];
}

function buildSpotifyRows() {
  const st = spotify.state;
  const pasteId = async () => {
    const clip = String((await api.clipboardText?.().catch(() => '')) || '').trim();
    if (!clip) {
      await infoDialog({ title: 'Spotify', html: escapeHtml(t('Your clipboard is empty. Copy your Client ID from the Spotify Developer Dashboard first.')) });
      return false;
    }
    try {
      await spotifySetup(clip);
      pushNotification({ template: 'A', title: 'Spotify', body: t('Client ID pasted from clipboard.'), icon: 'music', kind: 'system' });
      return true;
    } catch (e) {
      await infoDialog({ title: 'Spotify', html: escapeHtml(String(e?.message || e)) });
      return false;
    }
  };
  const items = [{ type: 'info', label: 'Status', value: spotifyStatusText(st), valueClass: st && st.status === 'ready' ? 'ok' : '' }];
  if (st && st.configured) {
    if (st.status === 'ready') items.push({ type: 'action', icon: 'close', label: 'Disconnect', run: () => spotifyDisconnect() });
    else if (st.status === 'connecting') items.push({ type: 'action', icon: 'music', label: 'Connecting…', disabled: true });
    else items.push({ type: 'action', icon: 'link', label: st.status === 'authorizing' ? 'Retry Sign-In' : st.authorized ? 'Reconnect to Spotify' : 'Connect to Spotify', run: () => spotifyConnect() });
  }
  items.push(
    {
      type: 'action',
      icon: 'link',
      label: 'Link with Spotify',
      run: () =>
        openLinkQrScreen({
          platform: 'spotify',
          title: 'Link with Spotify',
          url: 'https://developer.spotify.com/dashboard',
          step1: '1. Scan this QR code or go to {url}.',
          step2: '2. Create an app (Web API), add redirect http://127.0.0.1:43821/callback, copy the Client ID, and paste it here.',
          extraAction: { label: 'Paste Client ID', run: pasteId },
          onBrowser: async () => {
            await openBrowser('https://developer.spotify.com/dashboard', { title: 'Spotify Developer Dashboard' });
            return false;
          },
        }),
    },
    {
      type: 'text',
      label: 'Client ID',
      placeholder: 'From the Spotify Developer Dashboard',
      get: () => (st && st.clientId) || '',
      set: async (v) => {
        try {
          await spotifySetup(v);
        } catch (e) {
          await infoDialog({ title: 'Spotify', html: escapeHtml(String(e?.message || e)) });
        }
      },
    }
  );
  if (st && st.configured) {
    items.push({
      type: 'action',
      icon: 'trash',
      label: 'Remove Setup',
      danger: true,
      run: async () => {
        if (await confirmDialog({ title: 'Remove the Spotify setup?', message: 'The Client ID and sign-in tokens are deleted from this PC.', confirmLabel: 'Remove', danger: true })) await spotifyForget();
      },
    });
  }
  items.push({ type: 'note', label: 'Browsing playlists works on Free and Premium; Spotify Connect playback requires Premium.' });
  return items;
}

function buildDiscordRows() {
  const st = party.state;
  const items = [{ type: 'info', label: 'Status', value: discordStatusText(st), valueClass: st && st.status === 'ready' ? 'ok' : '' }];
  if (st && st.configured) {
    if (st.status === 'ready') items.push({ type: 'action', icon: 'close', label: 'Disconnect', run: () => discordDisconnect() });
    else if (st.status === 'connecting' || st.status === 'authorizing') items.push({ type: 'action', icon: 'party', label: 'Connecting…', disabled: true });
    else items.push({ type: 'action', icon: 'link', label: 'Connect to Discord', run: () => discordConnect() });
  }
  items.push(
    {
      type: 'action',
      icon: 'link',
      label: 'Link with Discord',
      run: () =>
        openLinkQrScreen({
          platform: 'discord',
          title: 'Link with Discord',
          url: 'https://discord.com/developers/applications',
          step1: '1. Scan this QR code or go to {url}.',
          step2: '2. Create an app with redirect http://localhost under OAuth2, then enter its Client ID and Secret.',
          onBrowser: async () => {
            await openBrowser('https://discord.com/developers/applications', { title: 'Discord Developer Portal' });
            return false;
          },
        }),
    },
    {
      type: 'text',
      label: 'Client ID',
      placeholder: 'From the Discord Developer Portal',
      get: () => (party.state && party.state.clientId) || '',
      set: (v) => discordSetup({ clientId: v }),
    },
    {
      type: 'text',
      label: 'Client Secret',
      secret: true,
      placeholder: 'From the Discord Developer Portal',
      get: () => (party.state && party.state.configured ? 'saved-secret' : ''),
      set: (v) => (v ? discordSetup({ secret: v }) : null),
    }
  );
  if (st && st.configured) {
    items.push({
      type: 'action',
      icon: 'trash',
      label: 'Remove Setup',
      danger: true,
      run: async () => {
        if (await confirmDialog({ title: 'Remove the Discord setup?', message: 'The Client ID, secret and sign-in are deleted from this PC.', confirmLabel: 'Remove', danger: true })) await discordForget();
      },
    });
  }
  items.push({ type: 'note', label: 'Discord restricts voice-control RPC scopes to an app owned by your own Discord account.' });
  return items;
}

const ROW_BUILDERS = {
  steam: { title: 'Steam', load: () => loadFriends(), events: ['steamfriends'], rows: buildSteamRows },
  epic: { title: 'Epic Games', load: () => loadEpic(), events: ['epic'], rows: buildEpicRows },
  xbox: { title: 'Xbox', load: () => loadXbox(), events: ['xbox'], rows: buildXboxRows },
  spotify: { title: 'Spotify', load: () => loadSpotify(), events: ['spotify'], rows: buildSpotifyRows },
  discord: { title: 'Discord', load: () => loadDiscord(), events: ['discord'], rows: buildDiscordRows },
};

/** Open a dedicated PS5 Settings sub-page for one linked platform (inherits Settings light background, no bottom hints). */
export function openPlatformPage(id) {
  const cfg = ROW_BUILDERS[id];
  if (!cfg) return;
  cfg.load();

  let done = false;
  let listNav = new FocusList([]);
  let rowEls = [];
  let sig = '';

  const head = h('div', { class: 'sel-title lp-page-head', html: `${platformBadgeHtml(id, 'lg')}<span>${escapeHtml(t(cfg.title))}</span>` });
  const list = h('div', { class: 'set-list lp-page-list' });
  const listWrap = h('div', { class: 'set-list-wrap lp-page-wrap' }, list);
  const body = h('div', { class: 'ga-body' }, listWrap);
  const root = h('div', { class: 'overlay sel-overlay ga-overlay lp-overlay' }, head, body);

  listWrap.addEventListener(
    'wheel',
    (e) => {
      const now = performance.now();
      if (now - (listWrap._w || 0) < 70) return;
      listWrap._w = now;
      listNav.move(e.deltaY > 0 ? 1 : -1) && sfx.move();
    },
    { passive: true }
  );

  function itemHtml(d) {
    const desc = typeof d.desc === 'function' ? d.desc() : d.desc;
    return desc ? `<span class="si-head">${rowHtml(d)}</span><span class="si-desc"><span>${escapeHtml(t(desc))}</span></span>` : rowHtml(d);
  }

  function scroll(instant = false) {
    const el = rowEls[listNav.index];
    if (!el) return;
    const wrapH = listWrap.clientHeight;
    const max = Math.max(0, list.scrollHeight - wrapH + 40);
    const y = Math.max(0, Math.min(max, el.offsetTop - wrapH * 0.35));
    list.style.transition = instant ? 'none' : '';
    list.style.transform = `translateY(${-y}px)`;
  }

  function render(keep = false) {
    if (done) return;
    const next = cfg.rows().filter(Boolean);
    const nextSig = next.map((d) => `${d.type}|${d.label}|${d.disabled || ''}|${d.valueClass || ''}|${itemHtml(d)}`).join('\n');
    if (keep && nextSig === sig) return;
    sig = nextSig;
    const prev = keep ? listNav.index : 0;
    list.innerHTML = '';
    const focusables = [];
    for (const d of next) {
      let el;
      if (d.type === 'header') el = h('div', { class: 'set-header', text: t(d.label) });
      else if (d.type === 'note') el = h('div', { class: 'set-note', text: t(d.label) });
      else {
        el = h('button', { class: `set-item fx fx-in t-${d.type}${d.danger ? ' danger' : ''}${d.disabled ? ' disabled' : ''}`, html: itemHtml(d) });
        const idx = focusables.length;
        el._def = d;
        el.addEventListener('mouseenter', () => mouseActive() && !el._def.disabled && listNav.set(idx));
        el.addEventListener('click', () => {
          if (el._def.disabled) return;
          listNav.set(idx);
          press();
        });
        focusables.push(el);
      }
      list.append(el);
    }
    rowEls = focusables;
    let start = Math.max(0, Math.min(prev, focusables.length - 1));
    while (focusables[start] && focusables[start].classList.contains('disabled') && start < focusables.length - 1) start++;
    listNav = new FocusList(focusables, { index: start, onChange: () => scroll() });
    scroll(!keep);
  }

  async function press() {
    const el = rowEls[listNav.index];
    if (!el) return sfx.bump();
    await activateRow(el._def, el, () => !done && render(true));
  }

  const unsubs = [...cfg.events, 'settings'].map((ev) => on(ev, () => render(true)));

  function cleanup() {
    if (done) return;
    done = true;
    unsubs.forEach((u) => u && u());
    document.body.classList.remove('ga-open');
    document.body.classList.add('ga-back');
    setTimeout(() => document.body.classList.remove('ga-back'), 500);
  }

  document.body.classList.add('ga-open');
  render();

  const ctl = mountOverlay(
    root,
    (action) => {
      if (action === 'back' || action === 'left') {
        sfx.back();
        cleanup();
        ctl.close();
        return true;
      }
      if (action === 'up' || action === 'down') {
        listNav.move(action === 'up' ? -1 : 1) ? sfx.move() : sfx.bump();
        return true;
      }
      if (action === 'confirm') {
        press();
        return true;
      }
      return true;
    },
    { onClose: cleanup }
  );
}

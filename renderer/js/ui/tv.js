// SPDX-License-Identifier: AGPL-3.0-only
// YouTube provides the TV interface. Keep its native child window at a stable
// size for the entire session, including sign-in and the first video.
import { h, clamp } from '../util.js';
import { api, state, emit, on, setSetting } from '../state.js';
import { sfx } from '../sound.js';
import { mountOverlay } from './overlay.js';
import { renderHints } from './glyphs.js';
import { youtubeMark } from './tiles.js';
import { t } from '../i18n.js';

const keys = {
  left: 'ArrowLeft',
  right: 'ArrowRight',
  up: 'ArrowUp',
  down: 'ArrowDown',
  confirm: 'Enter',
  back: 'Escape',
  l1: 'MediaTrackPrevious',
  r1: 'MediaTrackNext',
  l2: 'MediaRewind',
  r2: 'MediaFastForward',
};
let session = null;
let volSaveTimer = 0;
export const youtubeOpen = () => !!session;
export const youtubeVisible = () => !!(session && !session.parked);
export const closeYouTube = () => session?.ctl.close();

export function getYouTubeVolume() {
  const v = Number(state.settings.youtubeVolume);
  return Number.isFinite(v) ? clamp(Math.round(v), 0, 100) : 100;
}

function applyVolume(web, vol) {
  if (!web?._ready) return;
  const v = clamp(Math.round(vol), 0, 100);
  web.executeJavaScript(`(() => {
    const vol = ${v};
    window.__psglVol = vol;
    function sync() {
      const p = Array.from(document.querySelectorAll('div,ytlr-player,ytlr-watch-page')).find(e => e.setVolume);
      if (p) {
        try {
          p.setVolume(vol);
          if (vol === 0) p.mute?.();
          else p.unMute?.();
        } catch {}
      }
      document.querySelectorAll('video,audio').forEach(m => {
        try {
          m.volume = vol / 100;
          m.muted = vol === 0;
        } catch {}
      });
    }
    sync();
    if (!window.__psglVolBound) {
      window.__psglVolBound = true;
      const keep = (e) => {
        const m = e.target;
        if (!(m instanceof HTMLMediaElement)) return;
        const target = typeof window.__psglVol === 'number' ? window.__psglVol : 100;
        if (Math.abs(m.volume - target / 100) > 0.015) m.volume = target / 100;
        if (m.muted !== (target === 0)) m.muted = target === 0;
      };
      document.addEventListener('loadedmetadata', keep, true);
      document.addEventListener('play', keep, true);
    }
  })()`).catch(() => {});
}

export function setYouTubeVolume(vol) {
  const v = clamp(Math.round(vol), 0, 100);
  state.settings = { ...state.settings, youtubeVolume: v };
  if (session?.web) applyVolume(session.web, v);
  clearTimeout(volSaveTimer);
  volSaveTimer = setTimeout(() => setSetting('youtubeVolume', v).catch(() => {}), 180);
}

export async function prepareYouTubeForOverlay() {
  if (!session || session.parked || !session.web?.freezeForOverlay) return;
  await Promise.race([
    session.web.freezeForOverlay().catch(() => {}),
    new Promise((r) => setTimeout(r, 220)),
  ]);
}

function publish(open) {
  api.tvState?.(open).catch(() => {});
  emit('youtube', open);
}

export function parkYouTube() {
  if (!session || session.parked) return;
  const { web, ctl } = session;
  session.parked = true;
  web.blur();
  ctl.suspend();
  web.setParked?.(true);
  pausePlayer(web);
  emit('trailer-audio', false);
}

function pausePlayer(web) {
  if (!web._ready) return;
  // Only resume media which was playing when the user left. A play event
  // can arrive after Home if the player was still buffering.
  web.executeJavaScript(`(() => {
    if (window.__psglResume) return;
    const playing = new Set();
    function pause({ target: m }) {
      if (!(m instanceof HTMLMediaElement) || m.paused || m.ended) return;
      playing.add(m);
      m.pause();
    }
    document.addEventListener('play', pause, true);
    document.querySelectorAll('video,audio').forEach(target => pause({ target }));
    window.__psglResume = () => {
      delete window.__psglResume;
      document.removeEventListener('play', pause, true);
      for (const m of playing) if (m.isConnected) m.play().catch(() => {});
    };
  })()`).catch(() => {});
}

export function openYouTube() {
  if (session) {
    if (session.parked) {
      session.parked = false;
      session.ctl.resume();
      session.web.setParked?.(false);
      if (session.web._ready) session.web.executeJavaScript('window.__psglResume?.()').catch(() => {});
      emit('trailer-audio', true);
    }
    return;
  }
  const user = (state.settings.profileId || 'p1').replace(/[^a-z0-9]/gi, '').slice(0, 24);
  const web = document.createElement('webview');
  web.className = 'su-webview';
  web.setAttribute('partition', 'persist:tv-' + user);
  web.setAttribute('src', 'https://www.youtube.com/tv');

  const status = h('div', { class: 'yt-status' });
  const hints = h('div', { class: 'yt-hints' });
  renderHints(hints, [['confirm', 'Select'], ['back', 'Back'], ['options', 'Exit']]);
  const exit = h('button', { class: 'yt-close', text: '×', title: t('Close'), onclick: () => ctl.close() });
  const root = h('div', { class: 'overlay yt-page loading' }, web, youtubeMark(), status, hints, exit);
  let warningUntil = 0;
  let reveal = 0;
  let failed = false;
  const fail = () => {
    clearTimeout(reveal);
    failed = true;
    root.classList.add('loading');
    status.textContent = t('Could not load YouTube. Close it and try again.');
  };
  const timeout = setTimeout(fail, 45000);
  const off = on('sleep', asleep => { if (asleep) parkYouTube(); });
  const offProfile = on('settings', (k) => {
    if ((state.settings.profileId || 'p1').replace(/[^a-z0-9]/gi, '').slice(0, 24) !== user) ctl.close();
    else if ((k === 'youtubeVolume' || k === null) && session?.web) applyVolume(session.web, getYouTubeVolume());
  });
  const ctl = mountOverlay(root, (action, meta) => {
    if (meta?.repeat && (action === 'back' || action === 'options')) return true;
    if (action === 'options' || (action === 'back' && root.classList.contains('loading'))) {
      sfx.back();
      ctl.close();
    } else if (keys[action] && !root.classList.contains('loading') && !(meta?.repeat && ['confirm', 'back', 'l1', 'r1'].includes(action))) {
      for (const type of ['keyDown', 'keyUp']) web.sendInputEvent({ type, key: keys[action] });
    }
    return true;
  }, { dimApp: true, onClose: () => {
    clearTimeout(timeout);
    clearTimeout(reveal);
    off();
    offProfile();
    web.remove();
    web.disposeGuest?.();
    if (!session?.parked) emit('trailer-audio', false);
    session = null;
    publish(false);
  } });
  session = { ctl, web, parked: false };
  publish(true);
  web.addEventListener('filter-unavailable', () => {
    warningUntil = performance.now() + 2600;
    status.textContent = t('uBlock Origin Lite unavailable');
  });
  web.addEventListener('did-fail-load', fail);
  web.addEventListener('dom-ready', () => {
    if (!web.isConnected) return;
    clearTimeout(timeout);
    clearTimeout(reveal);
    if (failed) status.textContent = '';
    failed = false;
    web._ready = true;
    applyVolume(web, getYouTubeVolume());
    if (session?.parked) pausePlayer(web);
    reveal = setTimeout(() => root.classList.remove('loading'), Math.max(0, warningUntil - performance.now()));
  });
  web.addEventListener('close', () => ctl.close());
  emit('trailer-audio', true);
  sfx.open();
}

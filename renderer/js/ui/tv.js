// SPDX-License-Identifier: AGPL-3.0-only
// YouTube provides the TV interface. Keep its native child window at a stable
// size for the entire session, including sign-in and the first video.
import { h } from '../util.js';
import { state, emit, on } from '../state.js';
import { sfx } from '../sound.js';
import { mountOverlay } from './overlay.js';
import { renderHints } from './glyphs.js';
import { youtubeMark } from './tiles.js';
import { t } from '../i18n.js';

const keys = { left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown', confirm: 'Enter', back: 'Escape' };
let active = false;

export function openYouTube() {
  if (active) return;
  active = true;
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
  const exitKey = e => {
    if (e.key !== 'Escape' || e.repeat) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    ctl.close();
  };
  const off = on('sleep', () => { if (state.asleep) ctl.close(); });
  const ctl = mountOverlay(root, (action, meta) => {
    if (action === 'options' || (action === 'back' && root.classList.contains('loading'))) {
      sfx.back();
      ctl.close();
    } else if (keys[action] && !root.classList.contains('loading') && !(meta?.repeat && ['confirm', 'back'].includes(action))) {
      for (const type of ['keyDown', 'keyUp']) web.sendInputEvent({ type, key: keys[action] });
    }
    return true;
  }, { dimApp: true, onClose: () => {
    clearTimeout(timeout);
    clearTimeout(reveal);
    window.removeEventListener('keydown', exitKey, true);
    off();
    web.remove();
    active = false;
    emit('trailer-audio', false);
  } });
  window.addEventListener('keydown', exitKey, true);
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
    reveal = setTimeout(() => root.classList.remove('loading'), Math.max(0, warningUntil - performance.now()));
  });
  web.addEventListener('close', () => ctl.close());
  emit('trailer-audio', true);
  sfx.open();
}

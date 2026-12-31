// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Square game tile artwork, shared by the home carousel, library and search.

import { h, escapeHtml, hashHue } from '../util.js';
import { icon } from '../icons.js';
import { artUrl, state } from '../state.js';
import { t } from '../i18n.js';
import { fillPicture, picturesSupported } from './pictures.js';

// Watch visible artwork only; detached/offscreen tiles must not keep retrying.
const imageLoaders = new WeakMap();
const artworkObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) imageLoaders.get(entry.target)?.visible(entry.isIntersecting);
}, { rootMargin: '200px' });

function img(src, cls) {
  // Attach handlers before assigning src, including for cached local artwork.
  const el = h('img', { class: cls, alt: '', decoding: 'async', loading: 'lazy' });
  let visible = false;
  let failed = false;
  let finished = false;
  let retries = 0;
  let timer;
  const clear = () => { clearTimeout(timer); timer = null; };
  const updateBroken = () => {
    const art = el.closest('.tile-art');
    if (art) art.classList.toggle('broken', [...art.querySelectorAll('img')].some((image) => image.dataset.artFailed === 'true'));
  };
  const stop = () => {
    clear();
    finished = true;
    artworkObserver.unobserve(el);
    imageLoaders.delete(el);
  };
  const schedule = () => {
    clear();
    if (!visible || finished) return;
    // Give an in-flight request time to finish; back off after explicit errors.
    timer = setTimeout(retry, failed ? 500 * (2 ** retries) : 12000);
  };
  const retry = () => {
    timer = null;
    if (!el.isConnected) { stop(); return; }
    if (!visible || finished) return;
    if (el.complete && el.naturalWidth > 0) { loaded(); return; }
    if (retries >= 3) {
      el.dataset.artFailed = 'true';
      updateBroken();
      stop();
      return;
    }
    retries++;
    failed = false;
    const url = new URL(src, document.baseURI);
    // Keep artVersion and bypass a cached failed response for this attempt.
    url.searchParams.set('artRetry', String(retries));
    el.loading = 'eager';
    el.src = url.href;
    schedule();
  };
  const loaded = () => {
    if (!el.naturalWidth) return;
    delete el.dataset.artFailed;
    updateBroken();
    stop();
  };
  el.addEventListener('load', loaded);
  el.addEventListener('error', () => {
    if (finished) return;
    failed = true;
    el.dataset.artFailed = 'true';
    updateBroken();
    schedule();
  });
  imageLoaders.set(el, {
    visible(value) {
      if (!el.isConnected) { stop(); return; }
      visible = value;
      if (value && el.complete && el.naturalWidth > 0) loaded();
      else if (value) schedule();
      else clear();
    },
  });
  el.src = src;
  artworkObserver.observe(el);
  return el;
}

/*
 * Tile art as a canvas filled from a worker (ui/pictures.js), scaled to the
 * tile: a hero is 3840 × 1240 and a logo 1280 × 720, and as <img> Chromium
 * decoded each at full size (~17 MB a tile) and parked their data on disk when
 * unused. Scrolling the library through 59 games then waited on that, up to
 * 1.2 s at a time (debug mode). `margin`: art shown scaled up (focus, the
 * composite's zoom) keeps its sharpness. Without workers, the <img> above.
 */
function art(src, cls, { fit = 'cover', margin = 1.1, lazy = true } = {}) {
  if (!picturesSupported()) return img(src, cls);
  const c = h('canvas', { class: cls });
  fillPicture(c, src, { lazy, fit, margin, tile: true, fallback: () => c.parentNode && c.replaceWith(img(src, cls)) });
  return c;
}

export function placeholder(game) {
  const hue = hashHue(game.name);
  const iconUrl = artUrl(game, 'icon');
  return h(
    'div',
    {
      class: 'tile-art placeholder',
      style: { background: `linear-gradient(140deg, hsl(${hue} 55% 36%), hsl(${(hue + 50) % 360} 60% 16%))` },
    },
    iconUrl ? img(iconUrl, 'ph-icon') : null,
    h('div', { class: 'ph-name', html: escapeHtml(game.name) })
  );
}

/** Build the artwork element for a game tile according to the tile style. */
export function tileArt(game, style = state.settings.tileStyle || 'auto', lazy = true) {
  const grid = artUrl(game, 'grid');
  const hero = artUrl(game, 'hero');
  const logo = artUrl(game, 'logo');
  const capsule = artUrl(game, 'capsule');
  const banner = artUrl(game, 'banner');

  // The Linux tile's 15% crop is already included in its measured width.
  const margin = state.info.platform === 'linux' ? 1.1 : 1.27;
  const composite = () =>
    hero && logo ? h('div', { class: 'tile-art composite' }, art(hero, 'ta-bg', { margin, lazy }), h('div', { class: 'ta-shade' }), art(logo, 'ta-logo', { fit: 'contain', lazy })) : null;
  const cover = (src, pos = 'center') => (src ? h('div', { class: `tile-art cover pos-${pos}` }, art(src, 'ta-img', { lazy })) : null);

  const orders = {
    auto: [() => (grid ? cover(grid) : null), composite, () => cover(capsule, 'top'), () => cover(banner), () => cover(hero)],
    hero: [composite, () => cover(capsule, 'top'), () => cover(banner), () => (grid ? cover(grid) : null)],
    capsule: [() => cover(capsule, 'top'), composite, () => cover(banner)],
    banner: [() => cover(banner), composite, () => cover(capsule, 'top')],
    grid: [() => (grid ? cover(grid) : null), composite, () => cover(capsule, 'top'), () => cover(banner)],
  };
  for (const make of orders[style] || orders.auto) {
    const el = make();
    if (el) return el;
  }
  return placeholder(game);
}

export function youtubeMark() {
  return h('span', { class: 'yt-mark', 'aria-hidden': 'true',
    html: '<svg viewBox="0 0 90 64"><path fill="#ff0033" d="M88.1 10.1a11.5 11.5 0 0 0-8-8.1C73 0 45 0 45 0S17 0 9.9 2a11.5 11.5 0 0 0-8 8.1C0 17.2 0 32 0 32s0 14.8 1.9 21.9a11.5 11.5 0 0 0 8 8.1C17 64 45 64 45 64s28 0 35.1-2a11.5 11.5 0 0 0 8-8.1C90 46.8 90 32 90 32s0-14.8-1.9-21.9Z"/><path fill="#fff" d="m36 18 24 14-24 14Z"/></svg>' });
}

export function specialArt(kind) {
  if (kind === 'youtube') return h('div', { class: 'tile-art special youtube-art', 'aria-label':'YouTube' }, youtubeMark());
  if (kind === 'library') {
    return h('div', { class: 'tile-art special library-art', html: icon('psLibrary') });
  }
  if (kind === 'explore') {
    return h('div', { class: 'tile-art special explore-art', html: icon('explore') });
  }
  if (kind === 'store') {
    return h('div', { class: 'tile-art special store-art', html: icon('bag') });
  }
  if (kind === 'media') {
    return h('div', { class: 'tile-art special media-art', html: icon('music') });
  }
  if (kind === 'add') {
    return h('div', { class: 'tile-art special add-art', html: icon('plus') });
  }
  return h('div', { class: 'tile-art special' });
}

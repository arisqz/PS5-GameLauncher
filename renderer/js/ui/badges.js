// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

import { h, escapeHtml } from '../util.js';
import { sourceLabel } from '../state.js';

const EMULATOR_KEYS = new Set(['switch', 'switch2', 'ps1', 'ps2', 'ps3', 'ps4', 'ps5', 'vita', '3ds', 'gc', 'wii', 'wiiu']);
const STORE_KEYS = new Set(['steam', 'epic', 'xbox', 'ubisoft', 'lutris', 'gog']);
const LIGHT_KEYS = new Set(['ps5', 'steam', 'switch2', 'xbox', 'epic', 'gog', 'ubisoft', 'lutris']);
const EXTERNAL_BADGES = {
  ps3: 'media/ps5badges/ps3.png',
  ps4: 'media/ps5badges/ps4.png',
  ps5: 'media/ps5badges/ps5.png',
};

// Custom extended geometric glyphs on a 19-unit cap height (~2px horizontals, ~4px uprights, ~5px elbows).
const GLYPHS = {
  A: [28, 'M11 0H17C18.8 0 20 1 20.8 2.8L28 19H23.6L21.4 14H6.6L4.4 19H0L7.2 2.8C8 1 9.2 0 11 0ZM12 2.2C11.1 2.2 10.6 2.7 10.2 3.8L7.5 12H20.5L17.8 3.8C17.4 2.7 16.9 2.2 16 2.2Z'],
  B: [27, 'M0 0H19.5C24 0 25.8 2 25.8 4.8C25.8 7 24.4 8.5 22.2 9.1C25 9.7 27 11.4 27 14C27 17 25 19 20.5 19H0ZM4 2V8.5H19.2C21.2 8.5 22 7.2 22 5.2C22 3.2 21.2 2 19.2 2ZM4 10.5V17H20.2C22.2 17 23 15.8 23 14C23 12 22.2 10.5 20.2 10.5Z'],
  C: [26, 'M7.5 0H26V2H8C5.2 2 4 3.6 4 7.2V11.8C4 15.4 5.2 17 8 17H26V19H7.5C2.5 19 0 16.2 0 11.5V7.5C0 2.8 2.5 0 7.5 0Z'],
  D: [27, 'M0 0H19.5C24.5 0 27 2.8 27 7.5V11.5C27 16.2 24.5 19 19.5 19H0ZM4 2V17H19C21.8 17 23 15.4 23 11.8V7.2C23 3.6 21.8 2 19 2Z'],
  E: [25, 'M7.5 0H25V2H8C5.2 2 4 3.6 4 7.2V11.8C4 15.4 5.2 17 8 17H25V19H7.5C2.5 19 0 16.2 0 11.5V7.5C0 2.8 2.5 0 7.5 0ZM7 8.5H22.5V10.5H7Z'],
  F: [24, 'M7.5 0H24V2H8C5.2 2 4 3.6 4 7.2V19H0V7.5C0 2.8 2.5 0 7.5 0ZM7 8.5H21.5V10.5H7Z'],
  G: [28, 'M7.5 0H27V2H8C5.2 2 4 3.6 4 7.2V11.8C4 15.4 5.2 17 8 17H20.5C23 17 24 15.6 24 12.8V11H14.5V9H28V12.5C28 16.8 25.5 19 20.5 19H7.5C2.5 19 0 16.2 0 11.5V7.5C0 2.8 2.5 0 7.5 0Z'],
  H: [27, 'M0 0H4V8.5H23V0H27V19H23V10.5H4V19H0Z'],
  I: [6, 'M1 0H5V19H1Z'],
  L: [23, 'M0 0H4V11.8C4 15.4 5.2 17 8 17H23V19H7.5C2.5 19 0 16.2 0 11.5Z'],
  M: [32, 'M0 5C0 1.4 2 0 5.5 0H7.2C9.2 0 10.5 1 11.5 2.8L16 11.8L20.5 2.8C21.5 1 22.8 0 24.8 0H26.5C30 0 32 1.4 32 5V19H28V5.2C28 3.2 27.2 2.2 25.5 2.2H24.8C23.8 2.2 23.2 2.8 22.7 3.8L17.4 14.8H14.6L9.3 3.8C8.8 2.8 8.2 2.2 7.2 2.2H6.5C4.8 2.2 4 3.2 4 5.2V19H0Z'],
  O: [28, 'M7.5 0H20.5C25.5 0 28 2.8 28 7.5V11.5C28 16.2 25.5 19 20.5 19H7.5C2.5 19 0 16.2 0 11.5V7.5C0 2.8 2.5 0 7.5 0ZM8 2C5.2 2 4 3.6 4 7.2V11.8C4 15.4 5.2 17 8 17H20C22.8 17 24 15.4 24 11.8V7.2C24 3.6 22.8 2 20 2Z'],
  P: [28, 'M0 0H21.5C26.2 0 28 2.2 28 5C28 7.8 26.2 10 21.5 10H8C5.2 10 4 11.2 4 13.8V19H0V13.5C0 9.6 2.5 8 7.2 8H21.2C23.2 8 24 6.8 24 5C24 3.2 23.2 2 21.2 2H0Z'],
  R: [27, 'M0 0H20.5C25.2 0 27 2.2 27 5C27 7.8 25.2 10 20.5 10H18.2L27 19H22L13.8 10H8C5.2 10 4 11.2 4 13.8V19H0V13.5C0 9.6 2.5 8 7.2 8H20.2C22.2 8 23 6.8 23 5C23 3.2 22.2 2 20.2 2H0Z'],
  S: [28, 'M0 17H9.2C11.2 17 12 15.8 12 13.5V5.5C12 1.6 14.5 0 19.2 0H28V2H19.5C17 2 16 3.2 16 5.5V13.5C16 17.4 13.5 19 8.8 19H0Z'],
  T: [25, 'M0 0H25V2H16.5C15 2 14.5 2.8 14.5 4.2V19H10.5V4.2C10.5 2.8 10 2 8.5 2H0Z'],
  U: [27, 'M0 0H4V11.8C4 15.4 5.2 17 8 17H19C21.8 17 23 15.4 23 11.8V0H27V11.5C27 16.2 24.5 19 19.5 19H7.5C2.5 19 0 16.2 0 11.5Z'],
  V: [27, 'M0 0H4.5L13.5 15.8L22.5 0H27L16.2 19H10.8Z'],
  W: [34, 'M0 0H4.2L7.2 14.2C7.6 16.2 8.4 16.8 9.8 16.8H10.4C11.4 16.8 12.1 16.2 12.6 15L15.6 5.2H18.4L21.4 15C21.9 16.2 22.6 16.8 23.6 16.8H24.2C25.6 16.8 26.4 16.2 26.8 14.2L29.8 0H34L30.4 14.8C29.6 17.8 27.8 19 24.6 19H23.2C20.8 19 19.4 17.8 18.6 15.6L17 10.2L15.4 15.6C14.6 17.8 13.2 19 10.8 19H9.4C6.2 19 4.4 17.8 3.6 14.8Z'],
  X: [27, 'M0 0H5.2L13.5 8.1L21.8 0H27L16.2 9.5L27 19H21.8L13.5 10.9L5.2 19H0L10.8 9.5Z'],
  1: [15, 'M1 0H10.5C12.5 0 13.5 1.2 13.5 3.5V19H9.5V3.5C9.5 2.4 8.9 2 7.5 2H1Z'],
  2: [27, 'M0 0H20.5C25.2 0 27 2.2 27 5.2C27 8.2 25.2 10.5 20.5 10.5H7.2C5 10.5 4 11.6 4 13.8V17H27V19H0V13.5C0 9.8 2.4 8.5 7 8.5H20.2C22.2 8.5 23 7.2 23 5.2C23 3.2 22.2 2 20.2 2H0Z'],
  3: [27, 'M0 0H20.5C25 0 27 2.1 27 5C27 7.2 25.6 8.8 23.2 9.4C25.8 10 27 11.7 27 14C27 16.9 25 19 20.5 19H0V17H20.2C22.2 17 23 15.8 23 14C23 12 22.1 10.5 19.8 10.5H0V8.5H19.8C22.1 8.5 23 7 23 5C23 3.2 22.2 2 20.2 2H0Z'],
  4: [28, 'M20.5 0H24V14H28V16H24V19H20V16H0V14L20.5 0ZM20 3.2L4.8 14H20Z'],
  5: [27, 'M0 0H27V2H4V6.2C4 7.4 4.8 8 6.8 8H20.5C25.2 8 27 10.4 27 13.5C27 16.6 25.2 19 20.5 19H0V17H20.2C22.2 17 23 15.6 23 13.5C23 11.4 22.2 10 20.2 10H6.5C2.2 10 0 8.5 0 5.5Z'],
};

const SVG_CACHE = new Map();
let probed = false;

export function probePlatformBadgeAssets({ force = false } = {}) {
  if (probed && !force) return false;
  if (typeof Image !== 'function' || typeof document === 'undefined' || !document.documentElement?.classList) return false;
  probed = true;
  const root = document.documentElement.classList;
  for (const [key, rel] of Object.entries(EXTERNAL_BADGES)) {
    const img = new Image();
    img.onload = () => {
      if ((img.naturalWidth ?? 1) > 0) root.add(`plat-art-${key}`);
    };
    img.onerror = () => {};
    img.src = rel;
  }
  return true;
}

probePlatformBadgeAssets();

function renderBadgeSvg(label, isLight) {
  const cacheKey = `${label}|${isLight ? 1 : 0}`;
  const cached = SVG_CACHE.get(cacheKey);
  if (cached) return cached;

  const text = String(label || 'PC').toUpperCase();
  const len = text.length;
  const gap = len <= 4 ? 3 : len <= 6 ? 2.5 : 2;
  const space = len <= 6 ? 11 : 10.5;
  const items = [];
  let cursor = 0;

  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (ch === ' ') {
      if (cursor > 0) cursor += space;
      continue;
    }
    const g = GLYPHS[ch];
    if (!g) continue;
    if (items.length && text[i - 1] !== ' ') cursor += gap;
    items.push({ x: cursor, d: g[1] });
    cursor += g[0];
  }

  const rawW = cursor || 28;
  const sx = rawW > 150 ? Math.max(0.84, 150 / rawW) : 1;
  const inkW = rawW * sx;
  const pad = len <= 2 ? 56 : len <= 4 ? 62 : 52;
  const W = len === 3 && rawW >= 70 ? 153 : Math.max(114, Math.min(236, Math.round(inkW + pad)));
  const ox = +((W - inkW) / 2).toFixed(2);
  const plate = isLight
    ? `<rect class="pb-plate" x="5" y="2" width="${W - 10}" height="60" rx="7" fill="#fcfcfc"/>`
    : `<rect class="pb-plate" x="5" y="2" width="${W - 10}" height="60" rx="7" fill="#000" stroke="#fff" stroke-width="2"/>`;
  const transform = sx < 1 ? `translate(${ox},22.5) scale(${sx.toFixed(3)},1)` : `translate(${ox},22.5)`;
  const paths = items.map(({ x, d }) => `<path d="${d}"${x ? ` transform="translate(${+x.toFixed(2)},0)"` : ''}/>`).join('');
  const svg =
    `<svg class="pb-svg" viewBox="0 0 ${W} 64" aria-hidden="true" focusable="false">` +
    plate +
    `<g class="pb-ink" fill="${isLight ? '#000' : '#fff'}" fill-rule="evenodd" transform="${transform}">${paths}</g>` +
    '</svg>';

  SVG_CACHE.set(cacheKey, svg);
  return svg;
}

export function platformKey(game) {
  if (!game) return 'pc';
  if (STORE_KEYS.has(game.source)) return game.source;
  if (game.source === 'emulator') return EMULATOR_KEYS.has(game.platform) ? game.platform : 'emulator';
  if (game.launch && /^steam:/.test(game.launch.target || '')) return 'steam';
  return 'pc';
}

function badgeMeta(game, { compact = false, extraClass = '' } = {}) {
  const key = platformKey(game);
  const label = sourceLabel(game || {});
  const isLight = LIGHT_KEYS.has(key);
  const tone = isLight ? 'plat-light' : 'plat-dark';
  const cls = `badge plat-badge ${tone} plat-${key}${compact ? ' compact' : ''}${extraClass ? ` ${extraClass}` : ''}`;
  const inner = renderBadgeSvg(label, isLight);
  return { key, label, cls, inner };
}

export function platformBadgeHtml(game, opts) {
  const { key, label, cls, inner } = badgeMeta(game, opts);
  return `<span class="${escapeHtml(cls)}" data-platform="${escapeHtml(key)}" aria-label="${escapeHtml(label)}">${inner}</span>`;
}

export function platformBadgeEl(game, opts) {
  const { key, label, cls, inner } = badgeMeta(game, opts);
  const el = h('span', { class: cls, html: inner });
  el.setAttribute?.('data-platform', key);
  el.setAttribute?.('aria-label', label);
  return el;
}

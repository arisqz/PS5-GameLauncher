// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Controller button prompts that follow the last-used input device.

import { getPromptStyle } from '../input.js';
import { state, on } from '../state.js';
import { icon, ps5Icon, hasPs5Icons } from '../icons.js';
import { t } from '../i18n.js';

const PS_SHAPES = {
  cross: '<svg viewBox="0 0 24 24" fill="none" stroke="#3b6fd6" stroke-width="2.6" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>',
  circle: '<svg viewBox="0 0 24 24" fill="none" stroke="#e0464f" stroke-width="2.4"><circle cx="12" cy="12" r="6.5"/></svg>',
  square: '<svg viewBox="0 0 24 24" fill="none" stroke="#d26fb6" stroke-width="2.4"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>',
  triangle: '<svg viewBox="0 0 24 24" fill="none" stroke="#2bb39c" stroke-width="2.4" stroke-linejoin="round"><path d="M12 5.5l7 12H5z"/></svg>',
};

const ARROWS = `<span class="arrows">${icon('chevronLeft')}${icon('chevronRight')}</span>`;
const DPAD = `<span class="arrows">${icon('chevronLeft')}${icon('chevronRight')}</span>`;


const MAP = {
  xbox: {
    confirm: ['A', 'round xa'],
    back: ['B', 'round xb'],
    x: ['X', 'round xx'],
    y: ['Y', 'round xy'],
    options: [icon('menu'), 'round'],
    guide: [icon('gamepad'), 'round'],
    select: [icon('grid'), 'round'],
    l1: ['LB', ''],
    r1: ['RB', ''],
    l2: ['LT', ''],
    r2: ['RT', ''],
    l3: ['LS', 'round'],
    r3: ['RS', 'round'],
    zoom: ['LS / RS', ''],
    adjust: [DPAD, 'kb'],
    scroll: ['LS', 'round scroll-stick'],
    rstick: ['RS', 'round scroll-stick'],
  },
  ps: {
    confirm: [PS_SHAPES.cross, 'round'],
    back: [PS_SHAPES.circle, 'round'],
    x: [PS_SHAPES.square, 'round'],
    y: [PS_SHAPES.triangle, 'round'],
    options: [icon('menu'), 'round'],
    guide: ['PS', ''],
    select: [icon('grid'), 'round'],
    l1: ['L1', ''],
    r1: ['R1', ''],
    l2: ['L2', ''],
    r2: ['R2', ''],
    l3: ['L3', ''],
    r3: ['R3', ''],
    zoom: ['L3 / R3', ''],
    adjust: [DPAD, 'kb'],
    scroll: ['L', 'round scroll-stick'],
    rstick: ['R', 'round scroll-stick'],
  },
  keyboard: {
    confirm: ['Enter', 'kb'],
    back: ['Esc', 'kb'],
    x: ['X', 'kb'],
    y: ['F', 'kb'],
    options: ['O', 'kb'],
    guide: ['Home', 'kb'],
    select: ['Tab', 'kb'],
    l1: ['Q', 'kb'],
    r1: ['E', 'kb'],
    l2: ['PgUp', 'kb'],
    r2: ['PgDn', 'kb'],
    l3: ['-', 'kb'],
    r3: ['+', 'kb'],
    zoom: ['- / +', 'kb'],
    adjust: [ARROWS, 'kb'],
    scroll: ['↑ ↓', 'kb'],
    rstick: ['Mouse', 'kb'],
  },
};

// The PS5's own button glyphs, when its icons are in (icons.js).
if (hasPs5Icons) {
  const g = (...names) => [names.map((n) => ps5Icon(n)).join(''), 'p5'];
  Object.assign(MAP.ps, {
    confirm: g('psCross'),
    back: g('psCircle'),
    x: g('psSquare'),
    y: g('psTriangle'),
    options: g('psOptions'),
    guide: g('psButton'),
    select: g('psCreate'),
    l1: g('psL1'),
    r1: g('psR1'),
    l2: g('psL2'),
    r2: g('psR2'),
    l3: g('psL3'),
    r3: g('psR3'),
    zoom: [`${ps5Icon('psL3')}<span class="g-slash">/</span>${ps5Icon('psR3')}`, 'p5'],
    adjust: g('psLeft', 'psRight'),
    scroll: g('psStickL'),
    rstick: g('psStickR'),
  });
}

export function glyph(action) {
  const pref = state.settings.prompts;
  const style = getPromptStyle(pref);
  // Up / down with the left stick, or with the right one.
  if (action === 'scroll' || action === 'rscroll') {
    if (style !== 'ps' && style !== 'xbox') {
      return '<span class="scroll-prompt"><span class="glyph kb scroll-key">↑</span><span class="glyph kb scroll-key">↓</span></span>';
    }
    const [label, cls] = MAP[style][action === 'rscroll' ? 'rstick' : 'scroll'];
    return `<span class="scroll-prompt"><span class="glyph ${cls}">${label}</span><span class="scroll-direction">↕</span></span>`;
  }
  const [content, cls] = (MAP[style] || MAP.keyboard)[action] || ['?', 'kb'];
  return `<span class="glyph ${cls}">${content}</span>`;
}

export function renderHints(el, list) {
  el._hints = list;
  el.classList.add('hints');
  el.innerHTML = list.map(([action, label]) => `<span class="hint">${Array.isArray(action) ? action.map(glyph).join('') : glyph(action)}<span>${t(label)}</span></span>`).join('');
}

function refreshAll() {
  document.querySelectorAll('.hints').forEach((el) => {
    if (el._hints) renderHints(el, el._hints);
  });
  document.querySelectorAll('[data-glyph]').forEach((el) => {
    el.innerHTML = glyph(el.dataset.glyph);
  });
}

on('device', refreshAll);
on('settings', (k) => {
  if (k === 'prompts' || k === null) refreshAll();
});

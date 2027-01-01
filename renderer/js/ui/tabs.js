// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The tabs along the top of the Library, the Media Gallery and the stores
// (.lib-tab, css/library.css); Home's Games / Media switch the same way (.tb-tab).

import { escapeHtml } from '../util.js';

/** A tab's inside: its name, plain and as when selected (they cross-fade). */
export function tabHtml(label) {
  const name = escapeHtml(label);
  return `<span class="lib-tab-name">${name}</span><span class="lib-tab-name sel" aria-hidden="true">${name}</span>`;
}

/** Mark the selected tab. isActive(i): whether the i-th is. */
export function markTabs(els, isActive) {
  // How wide each name is plain, by when selected, for the two to line up while
  // they cross-fade. (All measured first, so the page is laid out once.)
  const names = els.map((el) => [...el.querySelectorAll('.lib-tab-name, .tb-tab-name')]);
  const ratios = names.map(([plain, sel]) => (sel.offsetWidth ? (plain.offsetWidth / sel.offsetWidth).toFixed(4) : ''));
  const fresh = els.map((_, i) => i).filter((i) => ratios[i] && els[i].style.getPropertyValue('--name-k') !== ratios[i]);
  if (fresh.length) {
    // New ones (first shown, another font) take effect at once, not as part of the switch.
    const all = fresh.flatMap((i) => names[i]);
    for (const n of all) n.style.transition = 'none';
    for (const i of fresh) els[i].style.setProperty('--name-k', ratios[i]);
    for (const n of all) void getComputedStyle(n).transform;
    for (const n of all) n.style.transition = '';
  }
  els.forEach((el, i) => el.classList.toggle('active', !!isActive(i)));
}

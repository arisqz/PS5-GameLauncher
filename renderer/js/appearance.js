// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// System › Appearance: the PS5's own design, or one of the designs its 30th
// Anniversary update brought after the earlier PlayStations (PS1-PS4). As on
// the PS5, a design changes
//   - the background light's colours (ui/ps5light.js has the PS5's table),
//   - the colours of switches, sliders and progress bars (the PS5's design
//     tokens: html[data-appearance] in css/base.css),
//   - the login screen's particles: the PlayStation symbols' colours
//     (ui/ps5particles.js),
//   - and, where scripts/ps5-themes.js has made it from a firmware dump, its
//     art: a band across the top of Home (designBanner can hide it) and the
//     quick menu's two pieces.
// The focus (ring and glint) and the menus stay as in the PS5's design, as on
// the PS5; designFocus colours those too.
// Interface sounds stay as chosen in Sound › Sound Effects.

import { state, emit } from './state.js';
import { designColors } from './ui/designColors.js';
import { setLightTheme } from './ui/ps5light.js';

// In the PS5's order, oldest first; the value is the light's theme number.
export const APPEARANCES = [
  { value: 'ps1', label: 'PlayStation', light: 1 },
  { value: 'ps2', label: 'PlayStation 2', light: 2 },
  { value: 'ps3', label: 'PlayStation 3', light: 3 },
  { value: 'ps4', label: 'PlayStation 4', light: 4 },
  { value: 'ps5', label: 'PlayStation 5', light: 0 },
  { value: 'custom', label: 'Custom', light: 5 },
];

/** The chosen design's id (ps1-ps5 or custom). */
export function appearance() {
  const v = state.settings && state.settings.appearance;
  return APPEARANCES.some((a) => a.value === v) ? v : 'ps5';
}

// The art, from media/ps5theme/manifest.json: { ps1: { header, top, bottom }, … }.
let art = {};
fetch('media/ps5theme/manifest.json')
  .then((r) => (r.ok ? r.json() : null))
  .then((m) => {
    art = (m && m.themes) || {};
    if (Object.keys(art).length) emit('appearance-art');
  })
  .catch(() => {});

/** Whether the design's band across the top of Home is shown (System › Appearance). */
export function designBannerOn() {
  return !state.settings || state.settings.designBanner !== false;
}

/**
 * A part of a design's art ('header', 'top' or 'bottom') as { url, w, h }, its
 * size in rem on the PS5's 1080p layout; null when there is none.
 */
export function designArt(part, id = appearance()) {
  const a = art[id] && art[id][part];
  return a ? { url: `media/ps5theme/${a.file}`, w: a.w, h: a.h } : null;
}

/** The PS5's own preview of a design (its quick menu over the design), or null. */
export function designPreview(id = appearance()) {
  const a = art[id] && art[id].preview;
  return a ? `media/ps5theme/${a.file}` : null;
}

/** Put the chosen design on (at start, and when the setting changes). */
export function applyAppearance() {
  const id = appearance();
  const root = document.documentElement;
  if (id === 'ps5') delete root.dataset.appearance;
  else root.dataset.appearance = id;
  // The PS5 leaves the focus and the menus alone; this colours them too.
  if (state.settings && state.settings.designFocus) root.dataset.designUi = '';
  else delete root.dataset.designUi;
  setLightTheme(APPEARANCES.find((a) => a.value === id).light, id === 'custom' ? designColors(state.settings) : null);
}

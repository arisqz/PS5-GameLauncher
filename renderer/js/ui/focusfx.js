// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The PS5's focus ring. base.css draws the ring (::before) and the area
// (::after); this lights and moves them.
//
// The light, from the PS5's own code (its firmware dump, read 2026-12-03: PUI
// UI3 FocusRenderWidget / LineFocusElement / AreaFocusElement and their
// shaders, libScePsm focus_ui3_line_p and focus_ui3_area_p, disassembled). Both
// read the same noise: the 64 x 64 texture image_focus_noise
// (media/ps5focus/noise.r8, made on this PC by scripts/ps5-focus.js; a noise of
// our own otherwise) at uv = 0.5 + 0.1 p + 0.5 (sin 0.25t, cos 0.25t), p
// running -1..1 across the focus rectangle (y up), t the app's clock. With
// x = noise^1.5:
//  - the ring (line): the colour table at x (or the design's own colour, the
//    30th Anniversary ones), opacity 0.065 + 0.935 tone(x), tone a spline
//    through (0.2, 0.25) and (0.9, 0.9). Drawn as one conic gradient round
//    the ring (points evenly along it), so it has no seams;
//  - the area: value V, colour table(V), opacity V^1.25. V: the shimmer, every
//    5 s a raised-cosine pulse across the diagonal from the top-left corner
//    (0.5 s ahead) to the bottom-right one, at most half its value; pressing, a
//    flat 0.15. Times the area's opacity by size, max(1 - 30 (w/1920)(h/1080),
//    0.5) of the half sizes.
// The colour table (FocusRenderManager.DefaultColorTable): 7 colours from cyan
// to rose.
//
// Motion. The PS5's curves are 1 - (1 - t/2)^p over 0.3 s (p 10 for showing,
// hiding and pressing, 5 for moving).
//  - Moving with the controller or the arrow keys: the ring left behind goes
//    at once; the new one comes in over the last quarter of the move
//    (1 - 4 x Moving). The light crossing the new element is the focus wave
//    (ui/overlay.js playWave), on its own layer: the shimmer goes on under it.
//    The keyboard's keys (--flash-amp, osk.css) also get the arrival flash, measured from the PS5's videos: a flash
//    with a tail shoots towards the far edge in the direction of the move,
//    slowing all the way, and fades (0.3 s). (Not list rows: it takes the area's
//    place, cutting the shimmer off.) The shimmer on what the focus leaves
//    fades out in 0.2 s. The keyboard brings its ring in
//    by its own timing (--ring-in / --ring-in-for, osk.css).
//  - Showing (a screen or page coming in): after 0.1 s its opacity comes up on
//    the c10 curve in 0.3 s, with the page (its size doesn't change: the PS5's
//    own video of a settings page coming in, measured frame by frame).
//  - Coming back from behind a menu (showRing): after 0.1 s from 1.04x in
//    0.18 s, as the PS5's videos show.
//  - Pressing ✕: the line goes in by 0.6rem in 0.3 s and back out in 0.6 s
//    (base.css .fx-press); the area lights a flat 0.15.
//  - Pressing ✕ on something that takes the focus away (into a settings page,
//    onto another screen): 33 ms after the press the ring stretches out and
//    fades, as in the PS5's video: it grows to 1 + 80 px / its larger side
//    (1080p px; at most 1.2x) on the c10 curve in 0.3 s while its opacity goes 1 - c10, and
//    the press goes on under it (a ghost of it here, .fx-ghost).

import { recentMove } from '../input.js';
import { topOverlay } from './overlay.js';

const ACTIVE = '.fx.focused, .focused > .fx, .fx.sel:not(.tile), .qm.customizing .qm-btn.fx.press';

/* ---- The PS5's numbers ------------------------------------------------ */
const TABLE = [
  [204, 255, 255],
  [199, 227, 255],
  [229, 229, 255],
  [187, 196, 237],
  [235, 199, 223],
  [255, 223, 191],
  [255, 204, 204],
];
// The line's tone curve: a natural spline through (0, 0), (0.2, 0.25), (0.9, 0.9), (1, 1).
const TONE = [
  [0, 0, 1.297221, 0, -1.180514],
  [0.2, 0.25, 1.155559, -0.708308, 0.548629],
  [0.9, 0.9, 0.970412, 0.443814, -1.479378],
];
const NOISE_FREQ = 0.25;
const SHIMMER_EVERY = 5;
const DUR = 0.3;
const IN_DELAY = 0.1; // the PS5's InMotionDelay
const BACK_FOR = 0.18;
const BACK_FROM = 1.04;
const PRESS_IN = 0.3;
const PRESS_OUT = 0.6;
const PRESS_AREA = 0.15;
const HIDE_AFTER = 0.033; // the stretch starts this long after the press (the PS5's video)
const HIDE_GROW = 8; // rem (80 px at 1080p) on the larger side, at most 1.2x (its code's cap)
const HIDE_MAX = 1.2;
const PRESS_LEAVE = 0.15; // a press this recent takes its ring away with the stretch

const curve = (p) => (x) => (x <= 0 ? 0 : x >= 1 ? 1 : 1 - Math.pow(1 - x / 2, p));
const C10 = curve(10);
const C5 = curve(5);
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smooth = (x) => x * x * (3 - 2 * x);
const lineAfterMove = (t) => clamp01(1 - 4 * (1 - C5(t / DUR)));

const RING_FPS = 20; // the light drifts slowly
const LIVE_FPS = 60; // the flash, the shimmer, the press and the stretch

/* ---- The arrival flash (from the PS5's videos) ------------------------- */
// The distance its head has left to the far edge (a fraction of the element
// along the move) is a quick jump plus a long glide, each shrinking by e every
// tau seconds; it adds light (the PS5's adds ~50 of 255, whatever it's on),
// fading by e every 0.14 s. Only elements with a --flash-amp have it (the
// keyboard's keys), with their own --flash-fade (s), and --flash-rise (s) to
// light up over instead of at once.
const FLASH_FADE = 0.14;
const FLASH_END = 0.3;
const AREA_OUT = 0.2; // the shimmer left behind, fading
const ACROSS = { jump: [0.6, 0.012], glide: [0.25, 0.06] };
const DOWN = { jump: [0.4, 0.012], glide: [0.5, 0.09] };
const MOVE = { left: ACROSS, right: ACROSS, up: DOWN, down: DOWN };
// The flash: a soft capsule, bright at its head, fading along its tail.
const comet = (vertical, reverse) => {
  const [x1, y1, x2, y2] = vertical ? (reverse ? [0, 1, 0, 0] : [0, 0, 0, 1]) : reverse ? [1, 0, 0, 0] : [0, 0, 1, 0];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" preserveAspectRatio="none"><defs><linearGradient id="g" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.8" stop-color="#fff" stop-opacity="0.75"/><stop offset="1" stop-color="#fff"/></linearGradient><filter id="b" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${vertical ? '10 8' : '8 14'}"/></filter></defs><rect x="${vertical ? 12 : 6}" y="${vertical ? 6 : 40}" width="${vertical ? 176 : 188}" height="${vertical ? 188 : 120}" rx="${vertical ? 60 : 50}" fill="url(#g)" filter="url(#b)"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
};
const COMETS = { right: comet(false, false), left: comet(false, true), down: comet(true, false), up: comet(true, true) };
const FLASH_PROPS = ['background-image', 'background-size', 'background-position', 'opacity', 'mix-blend-mode'];

/* ---- The noise -------------------------------------------------------- */
const N = 64;
let noise = makeNoise();
fetch('media/ps5focus/noise.r8')
  .then((r) => (r.ok ? r.arrayBuffer() : null))
  .then((buf) => {
    if (buf && buf.byteLength === N * N) noise = Float32Array.from(new Uint8Array(buf), (v) => v / 255);
  })
  .catch(() => {});

/** Without the PS5's texture: a smooth noise of the same spread (its mean 0.495, deviation 0.236, blobs ~10 texels). */
function makeNoise() {
  let seed = 0x2b3c;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const layer = (g) => {
    const lat = Array.from({ length: g * g }, rnd);
    const at = (x, y) => lat[(((y % g) + g) % g) * g + (((x % g) + g) % g)];
    return (x, y) => {
      const gx = (x / N) * g;
      const gy = (y / N) * g;
      const ix = Math.floor(gx);
      const iy = Math.floor(gy);
      const fx = smooth(gx - ix);
      const fy = smooth(gy - iy);
      const top = at(ix, iy) + (at(ix + 1, iy) - at(ix, iy)) * fx;
      const bottom = at(ix, iy + 1) + (at(ix + 1, iy + 1) - at(ix, iy + 1)) * fx;
      return top + (bottom - top) * fy;
    };
  };
  const a = layer(6);
  const b = layer(12);
  const out = new Float32Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) out[y * N + x] = a(x, y) + 0.35 * b(x, y);
  let mean = 0;
  for (const v of out) mean += v;
  mean /= out.length;
  let sd = 0;
  for (const v of out) sd += (v - mean) ** 2;
  sd = Math.sqrt(sd / out.length);
  return out.map((v) => Math.min(0.98, Math.max(0.012, 0.495 + ((v - mean) / sd) * 0.236)));
}

/** The noise at uv (repeating, smoothly between texels). */
function sample(u, v) {
  const x = u * N - 0.5;
  const y = v * N - 0.5;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const at = (i, j) => noise[(((j % N) + N) % N) * N + (((i % N) + N) % N)];
  const top = at(ix, iy) + (at(ix + 1, iy) - at(ix, iy)) * fx;
  const bottom = at(ix, iy + 1) + (at(ix + 1, iy + 1) - at(ix, iy + 1)) * fx;
  return top + (bottom - top) * fy;
}

/** The noise at a point of the focus rectangle (x, y: -1..1, y up) at time t (s). */
const noiseAt = (x, y, t) => sample(0.5 + 0.1 * x + 0.5 * Math.sin(NOISE_FREQ * t), 0.5 + 0.1 * y + 0.5 * Math.cos(NOISE_FREQ * t));

/* ---- Colours ---------------------------------------------------------- */
// The design's own focus colour (the 30th Anniversary ones; appearance.js sets
// --focus-theme to "r, g, b"), or none: the colour table.
let theme = null;
let themeRead = -1;
function themeColor(now) {
  if (now - themeRead > 1000) {
    themeRead = now;
    const v = getComputedStyle(document.documentElement).getPropertyValue('--focus-theme').trim();
    theme = v ? v.split(',').map((c) => Math.round(parseFloat(c))) : null;
  }
  return theme;
}
function tableAt(x) {
  const p = Math.min(6, Math.max(0, x * 7 - 0.5));
  const i = Math.min(5, Math.floor(p));
  const f = p - i;
  const a = TABLE[i];
  const b = TABLE[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}
function tone(x) {
  const s = x <= 0.2 ? TONE[0] : x <= 0.9 ? TONE[1] : TONE[2];
  const t = x - s[0];
  return s[1] + t * (s[2] + t * (s[3] + t * s[4]));
}
const rgba = (c, a) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a.toFixed(3)})`;
/** The ring's colour where the noise is n. */
function lineColor(n, th) {
  const x = Math.pow(clamp01(n), 1.5);
  return rgba(th || tableAt(x), 0.065 + 0.935 * clamp01(tone(x)));
}
/** The area's colour for value v. */
function areaColor(v, th) {
  return v > 0 ? rgba(th || tableAt(v), Math.pow(v, 1.25)) : 'rgba(0,0,0,0)';
}

/** The shimmer's two ends at time t: the pulse at the bottom-right corner side (sx) and 0.5 s ahead of it (sy). */
function shimmer(t) {
  const a = Math.max(-1, (t % SHIMMER_EVERY) - SHIMMER_EVERY + 1);
  const b = Math.max(-1, ((t + 0.5) % SHIMMER_EVERY) - SHIMMER_EVERY + 1);
  return [Math.cos(Math.PI * a), Math.cos(Math.PI * b)];
}
/** The shimmer at a point (d: 0.5 + 0.354 (y - x), the diagonal from bottom-right to top-left). */
const shimmerAt = (s, d) => Math.max(0, (s[0] + d * (s[1] - s[0])) / 2);

/* ---- Sizes ------------------------------------------------------------ */
const remPx = () => window.innerWidth / 192;
const px1080 = (v) => (v / remPx()) * 10; // screen px -> the PS5's 1080p px
/** The area's opacity by size (the focus rectangle's half sizes). */
const areaOpacity = (w, h) => Math.max(1 - 30 * (px1080(w / 2) / 1920) * (px1080(h / 2) / 1080), 0.5);

/* ---- The ring's geometry ---------------------------------------------- */
/**
 * The ring's box (its ::before) against the element, unscaled: its insets, size,
 * corner radius and line width. (Pseudo-elements keep content-box sizing, so
 * the size comes from the insets.)
 */
function ringBox(el) {
  const cs = getComputedStyle(el, '::before');
  const l = parseFloat(cs.left) || 0;
  const r = parseFloat(cs.right) || 0;
  const t = parseFloat(cs.top) || 0;
  const b = parseFloat(cs.bottom) || 0;
  const W = el.offsetWidth - l - r;
  const H = el.offsetHeight - t - b;
  return { l, t, W, H, radius: Math.min(parseFloat(cs.borderTopLeftRadius) || 0, W / 2, H / 2), line: parseFloat(cs.paddingTop) || 0 };
}

/** A point on a rounded rectangle's outline (half sizes a, b, radius r), s along it clockwise from the top centre (y down). */
function outlineAt(a, b, r, s) {
  const ex = a - r;
  const ey = b - r;
  const q = (Math.PI * r) / 2;
  const arc = (cx, cy, th) => [cx + r * Math.cos(th), cy + r * Math.sin(th)];
  const segs = [
    [ex, (d) => [d, -b]],
    [q, (d) => arc(ex, -ey, -Math.PI / 2 + d / r)],
    [2 * ey, (d) => [a, -ey + d]],
    [q, (d) => arc(ex, ey, d / r)],
    [2 * ex, (d) => [ex - d, b]],
    [q, (d) => arc(-ex, ey, Math.PI / 2 + d / r)],
    [2 * ey, (d) => [-a, ey - d]],
    [q, (d) => arc(-ex, -ey, Math.PI + d / r)],
    [ex, (d) => [-ex + d, -b]],
  ];
  for (const [len, at] of segs) {
    if (s <= len && len > 0) return at(s);
    s -= len;
  }
  return [0, -b];
}

/**
 * The points the ring's light is sampled at, evenly along its line: each with
 * its place in the focus rectangle (-1..1, y up) and its angle from the centre
 * (the conic gradient's, 0 at the top, clockwise).
 */
function ringPoints(el, st) {
  // (Its size comes from the ResizeObserver below: read here each time, it laid
  // the page out again whenever something before it in the frame had changed it.)
  if (st.pts) return st.pts;
  if (!st.w) {
    st.w = el.offsetWidth;
    st.h = el.offsetHeight;
  }
  const box = ringBox(el);
  const a = Math.max(1, (box.W - box.line) / 2);
  const b = Math.max(1, (box.H - box.line) / 2);
  const r = Math.max(0, Math.min(box.radius - box.line / 2, a, b));
  const len = 4 * (a - r) + 4 * (b - r) + 2 * Math.PI * r;
  const k = Math.max(16, Math.min(40, Math.round(len / (3 * remPx()))));
  st.pts = [];
  for (let i = 0; i < k; i++) {
    const [x, y] = outlineAt(a, b, r, (len * i) / k);
    const deg = ((Math.atan2(x, -y) * 180) / Math.PI + 360) % 360;
    st.pts.push([x / a, -y / b, i ? deg : 0]);
  }
  return st.pts;
}

/** The ring's light at time t: a conic gradient round it. */
function ringImage(pts, t, th) {
  const stops = pts.map(([x, y, deg]) => `${lineColor(noiseAt(x, y, t), th)} ${deg.toFixed(2)}deg`);
  stops.push(`${lineColor(noiseAt(pts[0][0], pts[0][1], t), th)} 360deg`);
  return `conic-gradient(${stops.join(',')})`;
}

/* ---- State ------------------------------------------------------------ */
const active = new Map(); // element -> state (see start)
let raf = 0;
let timer = 0;
let ticking = false;
let soon = false; // kicked during the tick: its next step comes at the smooth rate
let seq = 0;
// The focused elements' sizes, as they change (the ring's points are made for one).
const sizes = new ResizeObserver((entries) => {
  for (const e of entries) {
    const st = active.get(e.target);
    if (!st) continue;
    const b = e.borderBoxSize && e.borderBoxSize[0];
    const w = b ? b.inlineSize : e.target.offsetWidth;
    const h = b ? b.blockSize : e.target.offsetHeight;
    if (st.w && Math.abs(w - st.w) < 0.5 && Math.abs(h - st.h) < 0.5) continue;
    if (st.w) st.pts = null;
    st.w = w;
    st.h = h;
  }
});
// The ring's light and the area go to the element's own ::before / ::after
// through a small pool of reusable rules: set on the element, they'd restyle
// all inside it; inserting/deleting rules on every move rebuilt the stylesheet.
let sheet = null;
const rulePool = [];
function rulesFor(el) {
  if (!sheet) {
    const style = document.createElement('style');
    style.id = 'fx-live';
    document.head.append(style);
    sheet = style.sheet;
  }
  let slot = rulePool.pop();
  if (!slot) {
    const id = String(++seq);
    const add = (pseudo) => sheet.cssRules[sheet.insertRule(`[data-fx="${id}"]${pseudo}{}`, sheet.cssRules.length)];
    slot = { id, ring: add('::before'), area: add('::after') };
  }
  el.dataset.fx = slot.id;
  return slot;
}
function dropRules(el, rules) {
  rules.ring.style.cssText = '';
  rules.area.style.cssText = '';
  if (el.dataset.fx) delete el.dataset.fx;
  rulePool.push(rules);
}

/* ---- Press ------------------------------------------------------------ */
/** The PS5's press effect on what's focused (the line: base.css .fx-press, 0.3 s in, 0.6 s out; the area here). */
export function pressRing() {
  const now = performance.now();
  // With a menu open, only what's focused in it: the page under it keeps its
  // own focus, which isn't what was pressed (a trophy under its Sort by menu
  // stretched away with the choice).
  const all = [...document.querySelectorAll(ACTIVE)];
  const top = topOverlay()?.el;
  const inTop = top ? all.filter((el) => top.contains(el)) : [];
  for (const el of inTop.length ? inTop : all) {
    const st = active.get(el);
    // Where its ring is, before it moves (a stretch may take it from there).
    if (st && !st.hidden) st.box = screenBox(el);
    el.classList.remove('fx-press');
    void el.offsetWidth;
    el.classList.add('fx-press');
    clearTimeout(el._fxPress);
    el._fxPress = setTimeout(() => el.classList.remove('fx-press'), (PRESS_IN + PRESS_OUT) * 1000 + 50);
    if (st) st.press = now;
  }
  kick();
}
function pressing(st, now) {
  if (st.press == null) return 0;
  const t = (now - st.press) / 1000;
  if (t < PRESS_IN) return C10(t / PRESS_IN);
  if (t < PRESS_IN + PRESS_OUT) return 1 - C10((t - PRESS_IN) / PRESS_OUT);
  st.press = null;
  return 0;
}

/* ---- Showing and hiding ----------------------------------------------- */
/**
 * The ring comes (back) in. kind 'back' (a menu over it closed): from 1.04x in
 * 0.18 s; 'show' (its page coming in): its opacity on the c10 curve in 0.3 s.
 */
export function showRing(el, kind = 'back') {
  const st = el && active.get(el);
  if (!st) return;
  st.hidden = false;
  if (st.away) return; // (its screen isn't showing: it comes in with it)
  if (document.body.classList.contains('reduce-motion')) {
    st.rules.ring.style.removeProperty('opacity');
    return;
  }
  st.line = kind;
  st.lineStart = performance.now();
  st.rules.ring.style.setProperty('opacity', '0', 'important');
  kick();
}

/**
 * Its page is going (a settings page opening over it, or closing): the ring
 * stretches out and fades, and stays off until showRing.
 */
export function hideRing(el) {
  const st = el && active.get(el);
  if (!st || st.hidden) return;
  // Only a ring that shows (a press just now, or fully in).
  if (!st.away && !el.closest('.view:not(.active)') && (st.line == null || recentPress(st))) ghost(el, st);
  st.hidden = true;
  blank(st);
}
/**
 * Chosen from a menu that closes with it: a ring just pressed stretches away
 * now, with its panel, not once the menu's elements are taken out of the page.
 */
export function releaseRing(el) {
  const st = el && active.get(el);
  if (!st || st.hidden || !recentPress(st)) return;
  ghost(el, st);
  st.hidden = true;
  blank(st);
}
/** Its ring and area off (hidden, or its screen not showing). */
function blank(st) {
  st.line = null;
  st.flash = null;
  st.rules.ring.style.setProperty('opacity', '0', 'important');
  st.rules.ring.style.removeProperty('transform');
  for (const p of FLASH_PROPS) st.rules.area.style.removeProperty(p);
  st.area = false;
}
const recentPress = (st, within = PRESS_LEAVE) => st.press != null && performance.now() - st.press < within * 1000;

/** The ring's box on screen (with the element's own scale, a tile's say) and its press depth. */
function screenBox(el) {
  const r = el.getBoundingClientRect();
  const k = el.offsetWidth ? r.width / el.offsetWidth : 1;
  const box = ringBox(el);
  // The press takes the line onto the element's edge: 0.6rem in from its rest
  // (the PS5's video: 7.8 px at 1440p), less where the ring sits closer.
  const pressIn = el.classList.contains('fx-in') ? 0.45 * remPx() + box.line / 2 : -box.l - box.line / 2;
  return { x: r.left + box.l * k, y: r.top + box.t * k, w: box.W * k, h: box.H * k, radius: box.radius * k, line: box.line * k, pressIn: Math.max(0, pressIn) * k };
}

/* ---- The stretch (a ghost of the ring, as it goes) ---------------------- */
const ghosts = new Set();
function ghost(el, st) {
  if (document.body.classList.contains('reduce-motion')) return;
  const box = st.box && recentPress(st, 1) ? st.box : screenBox(el);
  if (!(box.w > 0 && box.h > 0)) return;
  const pts = ringPoints(el, st);
  const div = document.createElement('div');
  div.className = 'fx-ghost';
  div.style.background = ringImage(pts, performance.now() / 1000, themeColor(performance.now()));
  div.style.padding = `${box.line}px`;
  div.style.borderRadius = `${box.radius}px`;
  document.body.append(div);
  const now = performance.now();
  const press = st.press != null ? st.press : null;
  const g = { div, box, press, start: Math.max(now, press != null ? press + HIDE_AFTER * 1000 : now) };
  ghosts.add(g);
  drawGhost(g, now); // in its place at once: the ring it stands for is off now
  kick();
}
function drawGhost(g, now) {
  const tau = (now - g.start) / 1000;
  if (tau >= DUR) {
    g.div.remove();
    return false;
  }
  const { box } = g;
  const s0 = Math.min(HIDE_MAX, 1 + (HIDE_GROW * remPx()) / Math.max(box.w, box.h, 1));
  const s = 1 + (s0 - 1) * C10(tau / DUR);
  const tp = g.press != null ? (now - g.press) / 1000 : 0;
  const inset = g.press != null ? box.pressIn * C10(tp / PRESS_IN) : 0;
  const w = Math.max(0, box.w * s - 2 * inset);
  const h = Math.max(0, box.h * s - 2 * inset);
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const st = g.div.style;
  st.width = `${w.toFixed(1)}px`;
  st.height = `${h.toFixed(1)}px`;
  st.transform = `translate(${(cx - w / 2).toFixed(1)}px, ${(cy - h / 2).toFixed(1)}px)`;
  st.opacity = (1 - C10(Math.max(0, tau) / DUR)).toFixed(3);
  return true;
}

/* ---- Drawing ---------------------------------------------------------- */
function drawRing(el, st, t, th) {
  st.rules.ring.style.setProperty('background', ringImage(ringPoints(el, st), t, th), 'important');
}

/** One frame of the arrival flash (false once it's over). */
function drawFlash(st, t) {
  const { dir, w, h, amp, fade, rise } = st.flash;
  const area = st.rules.area.style;
  if (t >= FLASH_END) {
    for (const p of FLASH_PROPS) area.removeProperty(p);
    st.area = false;
    return false;
  }
  const { jump, glide } = MOVE[dir];
  const left = jump[0] * Math.exp(-t / jump[1]) + glide[0] * Math.exp(-t / glide[1]); // of the way still to go
  const vertical = dir === 'up' || dir === 'down';
  // the flash: half the element long along the move (its tail), most of it across
  const along = (vertical ? h : w) * (vertical ? 0.55 : 0.5);
  const across = (vertical ? w : h) * 0.9;
  const span = vertical ? h : w;
  const head = dir === 'right' || dir === 'down' ? span * (1 - left) : span * left;
  const start = dir === 'right' || dir === 'down' ? head - along : head;
  const sw = vertical ? across : along;
  const sh = vertical ? along : across;
  const x = vertical ? (w - across) / 2 : start;
  const y = vertical ? start : (h - across) / 2;
  area.setProperty('background-image', COMETS[dir], 'important');
  area.setProperty('background-size', `${sw.toFixed(1)}px ${sh.toFixed(1)}px`, 'important');
  area.setProperty('background-position', `${x.toFixed(1)}px ${y.toFixed(1)}px`, 'important');
  area.setProperty('opacity', (amp * (rise > 0 ? smooth(clamp01(t / rise)) : 1) * Math.exp(-t / fade)).toFixed(3), 'important');
  area.setProperty('mix-blend-mode', 'plus-lighter', 'important');
  return true;
}

/** The line coming in (false once it's in): after a move, showing, or back from behind a menu. */
function drawLine(st, now) {
  const ring = st.rules.ring.style;
  const t = (now - st.lineStart) / 1000;
  let done;
  if (st.line === 'move') {
    const a = st.ringIn != null ? smooth(clamp01((t - st.ringIn) / st.ringFor)) : lineAfterMove(t);
    ring.setProperty('opacity', a.toFixed(3), 'important');
    done = st.ringIn != null ? t >= st.ringIn + st.ringFor : t >= DUR;
  } else if (st.line === 'back') {
    const k = C10((t - IN_DELAY) / BACK_FOR);
    ring.setProperty('opacity', k.toFixed(3), 'important');
    ring.setProperty('transform', `scale(${(BACK_FROM + (1 - BACK_FROM) * k).toFixed(4)})`, 'important');
    done = t >= IN_DELAY + BACK_FOR;
  } else {
    ring.setProperty('opacity', C10((t - IN_DELAY) / DUR).toFixed(3), 'important');
    done = t >= IN_DELAY + DUR;
  }
  if (!done) return true;
  ring.removeProperty('opacity');
  ring.removeProperty('transform');
  st.line = null;
  return false;
}

/** The area on the element: the shimmer and the press. True while it shows. */
function drawArea(el, st, now, t, th, level = 1) {
  const p = pressing(st, now);
  const s = shimmer(t);
  const lit = p > 0 || s[0] > -1 || s[1] > -1;
  const area = st.rules.area.style;
  if (!lit) {
    if (st.area) {
      st.area = false;
      area.removeProperty('background-image');
      area.removeProperty('opacity');
    }
    return false;
  }
  st.area = true;
  const ao = areaOpacity(st.w || el.offsetWidth, st.h || el.offsetHeight);
  // Along the diagonal, top-left (q 0) to bottom-right (q 1): d = 1.207 - 1.414 q.
  const stops = [];
  for (let i = 0; i <= 8; i++) {
    const q = i / 8;
    const v = shimmerAt(s, 1.2071 - 1.4142 * q);
    stops.push(`${areaColor(ao * (v + p * (PRESS_AREA - v)), th)} ${(q * 100).toFixed(1)}%`);
  }
  area.setProperty('background-image', `linear-gradient(to bottom right, ${stops.join(', ')})`, 'important');
  area.setProperty('opacity', level.toFixed(3), 'important');
  return true;
}

/* ---- The loop --------------------------------------------------------- */
// Elements the focus has left with the shimmer still on them: it fades out.
const fading = new Map(); // element -> { st, from }
function stopFading(el) {
  const f = fading.get(el);
  if (!f) return;
  fading.delete(el);
  dropRules(el, f.st.rules);
}

function stop(el, fade = false) {
  const st = active.get(el);
  active.delete(el);
  sizes.unobserve(el);
  if (st && fade) {
    st.rules.ring.style.cssText = '';
    fading.set(el, { st, from: performance.now() });
    kick();
    return;
  }
  if (st) dropRules(el, st.rules);
}

function tick(now) {
  raf = 0;
  ticking = true;
  try {
    draw(now);
  } finally {
    ticking = false;
  }
}

function isPaused() {
  return document.hidden || document.body.classList.contains('asleep');
}

function draw(now) {
  if (isPaused()) {
    clearTimeout(timer);
    timer = 0;
    return;
  }
  const still = document.body.classList.contains('reduce-motion');
  const t = now / 1000;
  const th = themeColor(now);
  let fast = false;
  let anyVisible = false;
  for (const g of ghosts) {
    if (!still && drawGhost(g, now)) fast = true;
    else {
      g.div.remove();
      ghosts.delete(g);
    }
  }
  for (const [el, { st, from }] of fading) {
    const level = 1 - (now - from) / 1000 / AREA_OUT;
    if (!still && level > 0 && el.isConnected && drawArea(el, st, now, t, th, Math.min(1, level))) fast = true;
    else stopFading(el);
  }
  for (const [el, st] of active) {
    if (!el.isConnected || !el.matches(ACTIVE)) {
      leave(el);
      continue;
    }
    // On a screen that isn't showing: nothing to draw. (Pressed just now, the
    // screen going: it stretches away.) Shown again, it comes in with it.
    if (el.closest('.view:not(.active)')) {
      if (!st.away) {
        if (!st.hidden && recentPress(st)) ghost(el, st);
        st.away = true;
        blank(st);
      }
      continue;
    }
    if (st.away) {
      st.away = false;
      if (!st.hidden) showRing(el, 'show');
    }
    if (st.hidden) continue;
    anyVisible = true;
    const step = Math.floor(t * RING_FPS);
    if (step !== st.ring) {
      st.ring = step;
      drawRing(el, st, t, th);
    }
    if (still) continue;
    if (st.line && drawLine(st, now)) fast = true;
    if (st.flash) {
      if (drawFlash(st, (now - st.lineStart) / 1000)) fast = true;
      else st.flash = null;
    } else if (drawArea(el, st, now, t, th)) fast = true;
  }
  clearTimeout(timer);
  timer = 0;
  if ((!anyVisible && !ghosts.size && !fading.size) || still || isPaused()) return;
  // The flash, the shimmer, the press and the stretch move smoothly; otherwise only the light's steps.
  const wait = fast || soon ? 1000 / LIVE_FPS : 1000 / RING_FPS;
  soon = false;
  timer = setTimeout(() => {
    timer = 0;
    if (!raf && !isPaused()) raf = requestAnimationFrame(tick);
  }, wait - 6);
}

/**
 * Draw on the next frame (something new to show: a focus, a press, a ghost).
 * Only ever one loop: a kick from inside the tick (a ring coming back with its
 * screen, a ghost) is the tick's own to schedule, and one while it waits for its
 * next step brings that step forward. (Kicks from the tick used to start a second
 * loop each time, and they never ended: 145 ticks a second where 20 were meant.)
 */
function kick() {
  if (isPaused()) {
    clearTimeout(timer);
    timer = 0;
    return;
  }
  if (ticking) soon = true;
  if (ticking || raf || (!active.size && !ghosts.size && !fading.size)) return;
  clearTimeout(timer);
  timer = 0;
  raf = requestAnimationFrame(tick);
}

function start(el) {
  if (active.has(el)) return;
  stopFading(el);
  const now = performance.now();
  const st = { rules: rulesFor(el), line: null, lineStart: now, ring: -1, press: null, pts: null, w: 0, h: 0, area: false, flash: null, hidden: false, away: false, box: null };
  if (!document.body.classList.contains('reduce-motion')) {
    // Reached by a move of the controller or the arrow keys: the PS5's move (the
    // line comes in at its end), with the arrival flash on the keyboard's keys. Otherwise (a screen opening, the mouse): showing.
    const dir = recentMove();
    const cs = getComputedStyle(el);
    const num = (name, def) => {
      const v = parseFloat(cs.getPropertyValue(name));
      return Number.isFinite(v) ? v : def;
    };
    // (The options menus bring their first ring in themselves: overlays.css pomRingIn.)
    st.line = dir ? 'move' : el.closest('.pom-overlay') ? null : 'show';
    // The keyboard's own ring-in, where it has one.
    const ringIn = num('--ring-in', NaN);
    if (dir && Number.isFinite(ringIn)) {
      st.ringIn = ringIn;
      st.ringFor = num('--ring-in-for', 0.06);
    }
    const amp = num('--flash-amp', NaN);
    if (dir && Number.isFinite(amp)) {
      // The flash runs across the area's box (the key's ring box).
      const a = getComputedStyle(el, '::after');
      const w = el.offsetWidth - (parseFloat(a.left) || 0) - (parseFloat(a.right) || 0);
      const h = el.offsetHeight - (parseFloat(a.top) || 0) - (parseFloat(a.bottom) || 0);
      st.flash = { dir, w, h, amp, fade: num('--flash-fade', FLASH_FADE), rise: num('--flash-rise', 0) };
    }
    if (st.line) st.rules.ring.style.setProperty('opacity', '0', 'important');
  }
  active.set(el, st);
  sizes.observe(el);
  kick();
}

function leave(el) {
  const st = active.get(el);
  if (!st) return;
  // ✕ took the focus away from it (into a page, onto another screen): it
  // stretches away. Not when what it opened covers it (a menu, a drop-down),
  // whose rings go at once.
  if (!st.hidden && recentPress(st) && !el.matches('.menu-src, .psel-src, .active') && !el.closest('.view:not(.active)')) ghost(el, st);
  stop(el, st.area && !st.flash && st.press == null && el.isConnected);
}

function look(el, starts, leaves) {
  if (!el.classList) return;
  if (el.matches(ACTIVE)) starts.add(el);
  else if (active.has(el)) leaves.add(el);
  if (el.classList.contains('focused')) for (const child of el.children) if (child.matches(ACTIVE)) starts.add(child);
}

export function watchFocusRings() {
  let wasStill = document.body.classList.contains('reduce-motion');
  let wasAsleep = document.body.classList.contains('asleep');
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) kick();
    else {
      clearTimeout(timer);
      timer = 0;
    }
  });
  new MutationObserver((records) => {
    const starts = new Set();
    const leaves = new Set();
    let wake = false;
    for (const r of records) {
      if (r.type === 'attributes') {
        if (r.target === document.body) {
          const isStill = document.body.classList.contains('reduce-motion');
          const isAsleep = document.body.classList.contains('asleep');
          if (isStill !== wasStill || isAsleep !== wasAsleep) {
            wasStill = isStill;
            wasAsleep = isAsleep;
            wake = true;
          }
        } else if (r.target.classList.contains('view') && r.target.classList.contains('active')) {
          wake = true;
        }
        look(r.target, starts, leaves);
        // .focused > .fx: the parent lost its focus
        if (!r.target.classList.contains('focused')) for (const child of r.target.children) if (active.has(child)) leaves.add(child);
      } else {
        for (const node of r.removedNodes) {
          if (node.nodeType !== 1) continue;
          for (const el of active.keys()) if (node === el || node.contains(el)) leaves.add(el);
        }
        for (const node of r.addedNodes) {
          if (node.nodeType !== 1) continue;
          look(node, starts, leaves);
          node.querySelectorAll('.focused, .sel, .press').forEach((e) => look(e, starts, leaves));
        }
      }
    }
    // The old focus first, then the new one.
    for (const el of leaves) if (!starts.has(el) || !el.isConnected) leave(el);
    for (const el of starts) if (el.matches(ACTIVE) && el.isConnected) start(el);
    if (wake) kick();
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  const starts = new Set();
  document.querySelectorAll('.focused, .sel').forEach((e) => look(e, starts, new Set()));
  starts.forEach(start);
}

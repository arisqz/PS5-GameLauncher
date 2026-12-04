// Debug mode (Settings › System › Debug): a flight recorder for hitches.
//
// Hitches come and go and can't be made to happen on demand, so while debug
// mode is on this page keeps the last 30 seconds of what it did:
//   - every frame (requestAnimationFrame cadence) and, for the slow ones,
//     Chromium's long-animation-frame breakdown: which scripts ran, forced
//     layouts, style + layout and paint time;
//   - each button press: how long its handling took and when the next frame came;
//   - view changes and dialogs, requests to the native side and events from
//     it (with their handling time), image and file loads, garbage collection,
//     Chromium's input event timing, and probe() points in other modules.
// Once a second a summary (frame rate, worst frame, memory) goes to the
// session log (src-tauri/src/debug.rs), with what happened since. A frame
// over the hitch limit is sent at once, with everything around it. F8, or L3
// + R3 on a controller, saves a report of the whole 30 seconds (and the
// native side's CPU, GPU and main-thread data with it).
//
// Times: ms since 1970 (performance.timeOrigin + now), like the native side.

import { api, state, on, pushNotification } from './state.js';
import { setInputTap, setMarkTap, lastAction } from './input.js';
import { setProbe } from './probe.js';

const KEEP_MS = 30000;
const ORIGIN = performance.timeOrigin;
const wall = (ts) => Math.round((ORIGIN + ts) * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;

let page = 'main';
let router = null;
let active = false;
let since = 0;

/* ---------------- Frames ---------------- */

const FN = 1 << 15; // ~90 s at 360 Hz
const fAt = new Float64Array(FN); // frame start (performance.now)
const fLen = new Float32Array(FN);
let fHead = 0;
let fCount = 0;
let lastTs = 0;
let raf = 0;
let vsync = 1000 / 60;
let sec = { from: 0, lens: [], worst: 0 };
let hitches = 0;
let pendingInput = null;

const limit = () => Math.max(20, vsync * 2.5);
// A slow frame is a hitch measured against the frames just before it: with
// nothing moving, Chromium paces an idle page at ~10 ms (sometimes 20) on a
// 360 Hz screen, and nobody sees that.
const recent = new Float32Array(8);
let recentN = 0;
function pace() {
  const n = Math.min(recentN, 8);
  if (!n) return vsync;
  const s = Array.from(recent.subarray(0, n)).sort((a, b) => a - b);
  return s[n >> 1];
}

function frame(ts) {
  if (!active) return;
  raf = requestAnimationFrame(frame);
  if (document.visibilityState !== 'visible') {
    lastTs = 0;
    return;
  }
  if (pendingInput) {
    pendingInput.next = r2(ts - pendingInput.at);
    pendingInput = null;
  }
  if (lastTs) {
    const d = ts - lastTs;
    fAt[fHead] = lastTs;
    fLen[fHead] = d;
    fHead = (fHead + 1) % FN;
    fCount = Math.min(fCount + 1, FN);
    sec.lens.push(d);
    if (d > sec.worst) sec.worst = d;
    // The page's first seconds (loading) are slow by nature.
    if (d >= Math.max(limit(), pace() * 2.5) && ts - since > 3000) hitch(lastTs, d);
    recent[recentN++ % 8] = d;
  }
  lastTs = ts;
}

/* ---------------- Everything else, by time ---------------- */

const events = [];
const loafs = [];
const ticks = [];
const outbox = [];

function ev(k, data) {
  const e = { t: wall(performance.now()), k, ...data };
  events.push(e);
  return e;
}

function trim(list, before) {
  let i = 0;
  while (i < list.length && list[i].t < before) i++;
  if (i) list.splice(0, i);
}

function screen() {
  if (page === 'overlay') return document.querySelector('.overlay.qm') ? 'overlay · quick menu' : 'overlay';
  const v = router && router.current;
  if (!v) return 'boot';
  let s = v.name;
  if (v.name === 'home') {
    const it = v.items && v.items[v.sel];
    s += ` · ${v.zone} · ${it ? (it.game ? it.game.name : it.type) : '-'}`;
  } else if (v.name === 'settings' && v.cat) s += ` · ${v.cat.id}`;
  if (document.querySelector('.overlay.setup')) s += ' · setup';
  else if (document.querySelector('.overlay.qm')) s += ' · quick menu';
  else if (document.querySelector('#overlays > .overlay')) s += ' · dialog';
  if (document.body.classList.contains('booting')) s += ' · booting';
  return s;
}

/* ---------------- Hitches ---------------- */

let hitchQueue = [];
let hitchTimer = 0;

function hitch(start, len) {
  hitches++;
  hitchQueue.push({ start, len });
  // Chromium reports the long animation frame a moment after it ends.
  if (!hitchTimer) hitchTimer = setTimeout(sendHitches, 150);
}

function sendHitches() {
  hitchTimer = 0;
  const list = hitchQueue;
  hitchQueue = [];
  for (const { start, len } of list) {
    const t = wall(start);
    const end = t + len;
    const a = lastAction();
    // The frames just before it (time, length).
    const frames = [];
    for (let i = 1; i <= Math.min(fCount, 40); i++) {
      const j = (fHead - i + FN) % FN;
      if (fAt[j] > start) continue;
      frames.unshift([wall(fAt[j]), r2(fLen[j])]);
    }
    outbox.push({
      t,
      type: 'hitch',
      page,
      ms: r2(len),
      vsync: r2(vsync),
      screen: screen(),
      focused: document.hasFocus(),
      // The last button press, and how long before the slow frame began.
      input: a.action ? { a: a.action, ago: Math.round(start - a.at) } : null,
      loaf: loafs.filter((l) => l.t < end + 5 && l.t + l.ms > t - 5),
      recent: events.filter((e) => e.t >= t - 3000 && e.t <= end + 50),
      frames,
      heapMB: heapMB(),
      anims: anims.css + anims.tr,
    });
  }
  flush();
}

/* ---------------- Once a second ---------------- */

let tickTimer = 0;
let sentUpTo = 0;

function tick() {
  const now = performance.now();
  const lens = sec.lens;
  if (lens.length) {
    const sorted = Float32Array.from(lens).sort();
    vsync = sorted[Math.floor(sorted.length / 2)] || vsync;
    const t = {
      t: wall(sec.from || now - 1000),
      type: 'tick',
      page,
      fps: Math.round((lens.length * 1000) / Math.max(1, now - (sec.from || now - 1000))),
      worst: r2(sec.worst),
      p99: r2(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))]),
      late: lens.filter((d) => d > vsync * 1.5).length,
      heapMB: heapMB(),
      anims: anims.css + anims.tr,
      screen: screen(),
      focused: document.hasFocus(),
    };
    ticks.push(t);
    outbox.push(t);
  }
  sec = { from: now, lens: [], worst: 0 };
  // What happened since the last tick (small, frequent requests left out).
  for (const e of events) {
    if (e.t <= sentUpTo) continue;
    if ((e.k === 'ipc' && e.ms < 4) || (e.k === 'msg' && e.ms < 2)) continue;
    outbox.push({ ...e, type: 'event', page });
  }
  if (events.length) sentUpTo = events[events.length - 1].t;
  const cutoff = wall(now) - KEEP_MS;
  trim(events, cutoff);
  trim(loafs, cutoff);
  trim(ticks, cutoff);
  flush();
}

function flush() {
  if (!outbox.length || !api.debugRecord) return;
  api.debugRecord(outbox.splice(0)).catch(() => {});
}

/* ---------------- Memory and running animations ---------------- */

let heapLast = 0;
let heapTimer = 0;
function heapMB() {
  return performance.memory ? r2(performance.memory.usedJSHeapSize / 1048576) : null;
}
function watchHeap() {
  const m = performance.memory;
  if (!m) return;
  const used = m.usedJSHeapSize;
  // A drop is a garbage collection that ran (Chromium updates this in steps).
  if (heapLast && used < heapLast - 1048576) ev('gc', { freedMB: r2((heapLast - used) / 1048576), heapMB: r2(used / 1048576) });
  heapLast = used;
}

const anims = { css: 0, tr: 0 };
const animOn = {
  animationstart: () => anims.css++,
  animationend: () => (anims.css = Math.max(0, anims.css - 1)),
  animationcancel: () => (anims.css = Math.max(0, anims.css - 1)),
  transitionrun: () => anims.tr++,
  transitionend: () => (anims.tr = Math.max(0, anims.tr - 1)),
  transitioncancel: () => (anims.tr = Math.max(0, anims.tr - 1)),
};

/* ---------------- Chromium's own timing ---------------- */

let observers = [];
function observe(type, opts, fn) {
  try {
    const o = new PerformanceObserver((list) => list.getEntries().forEach(fn));
    o.observe({ type, buffered: false, ...opts });
    observers.push(o);
  } catch {}
}

const short = (url) => {
  const s = String(url || '');
  const q = s
    .replace(/^https?:\/\/app\.localhost\//, '')
    .replace(/^https:\/\/([a-z]+)\.ps5launcher\.example\//, '$1/')
    .replace(/^app:\/\//, '');
  return q.length > 120 ? `${q.slice(0, 60)}…${q.slice(-50)}` : q;
};

function startObservers() {
  observe('long-animation-frame', {}, (e) => {
    const end = e.startTime + e.duration;
    loafs.push({
      t: wall(e.startTime),
      ms: r2(e.duration),
      blocking: r2(e.blockingDuration || 0),
      // Before the rendering: tasks and frame callbacks; then style and layout; then paint.
      work: e.renderStart ? r2(e.renderStart - e.startTime) : r2(e.duration),
      styleLayout: e.styleAndLayoutStart ? r2(end - e.styleAndLayoutStart) : 0,
      render: e.renderStart ? r2(end - e.renderStart) : 0,
      scripts: (e.scripts || [])
        .filter((s) => s.duration >= 1)
        .sort((a, b) => b.duration - a.duration)
        .slice(0, 12)
        .map((s) => ({
          ms: r2(s.duration),
          type: s.invokerType,
          inv: s.invoker,
          fn: s.sourceFunctionName || '',
          src: `${short(s.sourceURL).split('/').pop()}:${s.sourceCharPosition}`,
          forced: s.forcedStyleAndLayoutDuration ? r2(s.forcedStyleAndLayoutDuration) : 0,
          pause: s.pauseDuration ? r2(s.pauseDuration) : 0,
        })),
    });
  });
  observe('event', { durationThreshold: 16 }, (e) => {
    ev('event', { t: wall(e.startTime), name: e.name, ms: r2(e.duration), delay: r2(e.processingStart - e.startTime), handle: r2(e.processingEnd - e.processingStart) });
  });
  observe('resource', {}, (e) => {
    const kb = Math.round((e.decodedBodySize || e.transferSize || 0) / 1024);
    if (e.duration >= 30 || kb >= 1024) ev('load', { t: wall(e.startTime), url: short(e.name), ms: r2(e.duration), kb });
  });
}

/* ---------------- Taps in the other modules ---------------- */

function wrapRouter() {
  if (!router || router.__debugWrapped) return;
  router.__debugWrapped = {};
  for (const m of ['open', 'back', 'home']) {
    const orig = router[m];
    router.__debugWrapped[m] = orig;
    router[m] = function (...args) {
      if (!active) return orig.apply(this, args);
      const from = this.current && this.current.name;
      const t0 = performance.now();
      const r = orig.apply(this, args);
      ev('view', { how: m, from, to: this.current && this.current.name, ms: r2(performance.now() - t0) });
      return r;
    };
  }
}

let dialogObserver = null;
function watchDialogs() {
  const host = document.getElementById('overlays');
  if (!host) return;
  dialogObserver = new MutationObserver((list) => {
    for (const m of list) {
      m.addedNodes.forEach((n) => n.nodeType === 1 && ev('dialog', { open: true, cls: String(n.className).slice(0, 60) }));
      m.removedNodes.forEach((n) => n.nodeType === 1 && ev('dialog', { open: false, cls: String(n.className).slice(0, 60) }));
    }
  });
  dialogObserver.observe(host, { childList: true });
}

const onVis = () => {
  lastTs = 0;
  ev('vis', { visible: document.visibilityState === 'visible' });
};
const onFocus = () => ev('focus', { focused: true });
const onBlur = () => ev('focus', { focused: false });

function taps(on) {
  setInputTap(
    on
      ? (action, source, t0, t1) => {
          pendingInput = ev('input', { a: action, src: source || '', ms: r2(t1 - t0) });
          pendingInput.at = t0;
        }
      : null
  );
  setMarkTap(on ? (src) => report(src) : null);
  setProbe(on ? (kind, data) => ev('probe', { p: kind, ...data }) : null);
  window.__ipcTap = on ? (ch, t0, ok) => ev('ipc', { ch, ms: r2(performance.now() - t0), ok }) : undefined;
  window.__evTap = on ? (ch, t0) => ev('msg', { ch, ms: r2(performance.now() - t0) }) : undefined;
  const fn = on ? 'addEventListener' : 'removeEventListener';
  for (const [type, f] of Object.entries(animOn)) document[fn](type, f, true);
  document[fn]('visibilitychange', onVis);
  window[fn]('focus', onFocus);
  window[fn]('blur', onBlur);
}

/* ---------------- Reports ---------------- */

let lastReport = 0;

async function report(src) {
  if (!active || !api.debugReport) return;
  const now = performance.now();
  if (now - lastReport < 3000) return;
  lastReport = now;
  const from = wall(now) - KEEP_MS;
  const frames = [];
  for (let i = Math.min(fCount, FN); i >= 1; i--) {
    const j = (fHead - i + FN) % FN;
    const t = wall(fAt[j]);
    if (t >= from) frames.push([t, r2(fLen[j])]);
  }
  const dump = {
    reason: src,
    page,
    t: wall(now),
    screen: screen(),
    vsync: r2(vsync),
    limit: r2(limit()),
    frames,
    loaf: loafs.slice(),
    events: events.slice(),
    ticks: ticks.slice(),
    heapMB: heapMB(),
    nodes: document.getElementsByTagName('*').length,
    size: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
  };
  try {
    const r = await api.debugReport(dump);
    const name = r && r.file ? String(r.file).split(/[\\/]/).pop() : '';
    pushNotification({ title: 'Debug report saved', body: name + (r && r.trace ? ' + trace' : ''), icon: 'info', kind: 'system', template: 'A' });
  } catch (e) {
    pushNotification({ title: 'Debug report not saved', body: String((e && e.message) || e), icon: 'info', kind: 'system', template: 'A' });
  }
}

/* ---------------- Performance overlay ---------------- */

let hud = null;
let hudTimer = 0;
let nativeSample = null;
let offSample = null;

function showHud(on) {
  if (!on) {
    if (hud) hud.remove();
    hud = null;
    clearInterval(hudTimer);
    hudTimer = 0;
    if (offSample) offSample();
    offSample = null;
    return;
  }
  if (hud) return;
  hud = document.createElement('div');
  hud.id = 'debug-hud';
  hud.style.cssText = 'position:fixed;left:8px;top:8px;z-index:2147483647;pointer-events:none;background:rgba(0,0,0,.72);color:#e8ecf5;font:15px/1.4 Consolas,monospace;padding:8px 10px;border-radius:6px;white-space:pre';
  const text = document.createElement('div');
  const cv = document.createElement('canvas');
  cv.width = 360;
  cv.height = 64;
  cv.style.cssText = 'display:block;width:360px;height:64px;margin-top:6px';
  hud.append(text, cv);
  document.body.append(hud);
  offSample = api.on ? api.on('debug:sample', (s) => (nativeSample = s)) : null;
  const ctx = cv.getContext('2d');
  hudTimer = setInterval(() => {
    const last = ticks[ticks.length - 1];
    const s = nativeSample;
    // (Page frames: Chromium slows them to ~100/s when the page has nothing to
    // draw; its compositor animations still run at the screen's rate.)
    const lines = [
      `page ${last ? last.fps : '-'} frames/s  slowest ${last ? last.worst.toFixed(1) : '-'} ms  hitches ${hitches}`,
      `heap ${heapMB() ?? '-'} MB  anims ${anims.css + anims.tr}`,
    ];
    if (s) lines.push(`cpu ${s.cpu.launcher.toFixed(1)}% (pc ${s.cpu.system.toFixed(0)}%)  gpu ${s.gpu ? s.gpu.launcher.toFixed(1) : '-'}% (all ${s.gpu ? s.gpu.total3d.toFixed(0) : '-'}%)  host lag ${s.mainLagMax.toFixed(1)} ms`);
    text.textContent = lines.join('\n');
    // The last 2 seconds of frames: one bar per frame, red past the hitch limit.
    ctx.clearRect(0, 0, cv.width, cv.height);
    const scale = cv.height / Math.max(limit() * 2, 34);
    const n = Math.min(fCount, Math.round(2000 / vsync), cv.width);
    const w = cv.width / Math.max(n, 1);
    for (let i = 0; i < n; i++) {
      const j = (fHead - n + i + FN) % FN;
      const d = fLen[j];
      ctx.fillStyle = d >= limit() ? '#ff4d4d' : d > vsync * 1.5 ? '#ffc23d' : '#4da3ff';
      const hgt = Math.min(cv.height, d * scale);
      ctx.fillRect(i * w, cv.height - hgt, Math.max(1, w - 0.2), hgt);
    }
    ctx.fillStyle = 'rgba(255,255,255,.35)';
    ctx.fillRect(0, cv.height - limit() * scale, cv.width, 1);
  }, 250);
}

/* ---------------- On and off ---------------- */

function start() {
  active = true;
  since = performance.now();
  lastTs = 0;
  fCount = 0;
  hitches = 0;
  heapLast = 0;
  startObservers();
  wrapRouter();
  watchDialogs();
  taps(true);
  raf = requestAnimationFrame(frame);
  tickTimer = setInterval(tick, 1000);
  heapTimer = setInterval(watchHeap, 250);
  ev('start', { screen: screen(), w: innerWidth, h: innerHeight, dpr: devicePixelRatio });
}

function stop() {
  active = false;
  cancelAnimationFrame(raf);
  clearInterval(tickTimer);
  clearInterval(heapTimer);
  clearTimeout(hitchTimer);
  hitchTimer = 0;
  observers.forEach((o) => o.disconnect());
  observers = [];
  if (dialogObserver) dialogObserver.disconnect();
  dialogObserver = null;
  taps(false);
  events.length = loafs.length = ticks.length = outbox.length = 0;
  hitchQueue = [];
}

function apply() {
  const s = state.settings || {};
  const want = !!s.debugMode;
  if (want && !active) start();
  else if (!want && active) stop();
  showHud(want && !!s.debugHud);
}

/** Called once by app.js (router) and overlay.js. */
export function startDebug(which, r = null) {
  page = which;
  router = r;
  apply();
  on('settings', apply);
}

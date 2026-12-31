// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Big pictures shown smaller than they are (hero art, tile art, screenshots),
// made ready in workers (pictureworker.js) and shown as a canvas: the page's
// main thread never decodes or scales them, the canvas keeps its pixels (a
// view that comes back doesn't decode its pictures again while the frame
// waits), and they never become the page's own images, which Chromium
// "parks" on disk when unused: scrolling the library through 59 games' art
// then waited on that, up to 1.2 s (debug mode trace, parkable_image.cc).

import { probe } from '../probe.js';

const ok = typeof Worker === 'function' && typeof OffscreenCanvas === 'function';
// A few workers, so a row of tiles fills in together.
const POOL = Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 4) / 4)));
const workers = []; // { w, job }
const queue = []; // { msg, resolve, wanted }
let nextId = 0;
let broken = false;
let idleTimer = 0;

// All jobs (including other busy workers) must resolve on pool failure,
// otherwise a tile stays blank or a hero transition waits forever.
function failPool() {
  probe('pictureWorkerFailure');
  broken = true;
  clearTimeout(idleTimer);
  for (const job of queue.splice(0)) job.resolve(null);
  for (const slot of workers.splice(0)) {
    slot.job?.resolve(null);
    slot.job = null;
    slot.w.terminate();
  }
}

function startWorker() {
  const slot = { w: null, job: null };
  try {
    slot.w = new Worker(new URL('../pictureworker.js', import.meta.url));
  } catch {
    failPool();
    return null;
  }
  slot.w.onmessage = (e) => {
    const job = slot.job;
    slot.job = null;
    if (job && job.msg.id === e.data?.id && !e.data.error) job.resolve(e.data);
    else {
      probe('pictureDecodeFailure');
      e.data?.bmp?.close();
      job?.resolve(null);
    }
    pump();
  };
  slot.w.onerror = slot.w.onmessageerror = failPool;
  workers.push(slot);
  return slot;
}

function pump() {
  clearTimeout(idleTimer);
  while (queue.length && !broken) {
    // Never decode two full-screen backgrounds together. Pending Home
    // requests are checked again after the active job transfers its bitmap.
    const heroBusy = workers.some(s => s.job?.msg.hero);
    const index = heroBusy ? queue.findIndex(job => !job.msg.hero) : 0;
    if (index < 0) break;
    let slot = workers.find((s) => !s.job);
    if (!slot && workers.length < POOL) slot = startWorker();
    if (!slot) break;
    const job = index ? queue.splice(index, 1)[0] : queue.shift();
    // Gone from the screen meanwhile (scrolled past): asked again when it comes back.
    if (job.wanted && !job.wanted()) {
      job.resolve('skipped');
      continue;
    }
    slot.job = job;
    try {
      slot.w.postMessage(job.msg);
    } catch {
      failPool();
    }
  }
  // The workers (their own JavaScript engines, ~10 MB each) go when they've had
  // nothing to do for a while; the next picture starts one again.
  if (workers.length && !queue.length && workers.every((s) => !s.job)) {
    idleTimer = setTimeout(() => {
      if (queue.length || workers.some((s) => s.job)) return;
      for (const s of workers.splice(0)) s.w.terminate();
    }, 3500);
  }
}

/**
 * { bmp, tint } for url, scaled to `width`, to cover `cover` or fit in
 * `contain` ([w, h] device pixels); null when it can't be done here (the
 * caller falls back), 'skipped' when `wanted()` said no before it started.
 */
export function preparePicture(url, { width = 0, cover = null, contain = null, hero = null, tint = false, tile = false, wanted = null } = {}) {
  if (!ok || broken) return Promise.resolve(null);
  const resolved = window.appUrl ? window.appUrl(url) : url;
  return new Promise((resolve) => {
    const job = { msg: { id: ++nextId, url: new URL(resolved, location.href).href, width, cover, contain, hero, tint, tile }, resolve, wanted };
    // A selected game's full-screen picture takes priority over queued tiles.
    if (width || hero) queue.unshift(job);
    else queue.push(job);
    pump();
  });
}

export function picturesSupported() {
  return ok && !broken;
}

// One ResizeObserver and one IntersectionObserver shared by every canvas in
// flight, instead of one pair per tile (rebuilding Library/Gallery used to
// allocate dozens of observers that lingered until GC).
const tracked = new WeakMap();
// Re-measure after a window / monitor change. Keep the existing bitmap
// visible until the replacement is ready, without observing every tile
// through each focus animation or holding on to discarded elements.
const rendered = new WeakMap();

// Only sampled on a manual debug report. Distinguish missing files, pending
// work and white backing pixels without logging game names, URLs or images.
export function tileDiagnostics() {
  const counts = { pending: 0, painted: 0, whiteSample: 0, emptySample: 0, unreadable: 0, image: 0, failed: 0 };
  for (const el of document.querySelectorAll('.tile-art.cover > *, .tile-art.composite > .ta-bg, .tile-art.composite > .ta-logo')) {
    const b = el.getBoundingClientRect();
    if (!b.width || !b.height || b.right <= 0 || b.bottom <= 0 || b.left >= innerWidth || b.top >= innerHeight) continue;
    if (el.tagName === 'IMG') {
      counts[!el.complete ? 'pending' : el.naturalWidth ? 'image' : 'failed']++;
    } else if (el.tagName === 'CANVAS') {
      if (!rendered.has(el)) { counts.pending++; continue; }
      counts.painted++;
      try {
        const ctx = el.getContext('2d');
        const sample = [0.25, 0.5, 0.75].map((p) => ctx.getImageData(el.width * p, el.height * p, 1, 1).data);
        if (sample.every((rgba) => rgba.every((v) => v === 255))) counts.whiteSample++;
        if (sample.every((rgba) => rgba[3] === 0)) counts.emptySample++;
      } catch {
        counts.unreadable++;
      }
    }
  }
  return counts;
}

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    for (const canvas of document.querySelectorAll('canvas')) {
      const reload = rendered.get(canvas);
      if (reload && !tracked.has(canvas)) reload();
    }
  }, 250);
});
let sharedRo = null;
let sharedIo = null;

function getRo() {
  if (!sharedRo) {
    sharedRo = new ResizeObserver((entries) => {
      for (const e of entries) {
        const st = tracked.get(e.target);
        if (!st || st.done) {
          sharedRo.unobserve(e.target);
          continue;
        }
        const b = e.contentRect;
        if (!b.width || !b.height) continue;
        st.box = { width: b.width, height: b.height };
        sharedRo.unobserve(e.target);
        st.go();
      }
    });
  }
  return sharedRo;
}

function getIo() {
  if (!sharedIo) {
    sharedIo = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const st = tracked.get(e.target);
          if (!st || st.done) {
            sharedIo.unobserve(e.target);
            continue;
          }
          st.near = e.isIntersecting;
          st.go();
        }
      },
      { rootMargin: '50%' }
    );
  }
  return sharedIo;
}

/**
 * Fill a canvas (styled like the <img> it stands for: object-fit etc.) with
 * url once it has a box: scaled to cover it (fit 'cover', times `margin` for
 * art that is shown scaled up) or to fit in it ('contain'). `lazy`: only while
 * it is on or near the screen. `fallback()` when it can't be done.
 */
export function fillPicture(canvas, url, { lazy = false, fit = 'cover', margin = 1, tile = false, fallback = null } = {}) {
  const st = { busy: false, size: null };
  const measure = () => {
    st.done = false;
    st.box = null;
    st.near = !lazy;
    tracked.set(canvas, st);
    getRo().observe(canvas);
    if (lazy) getIo().observe(canvas);
  };
  const stop = () => {
    tracked.delete(canvas);
    if (sharedRo) sharedRo.unobserve(canvas);
    if (sharedIo) sharedIo.unobserve(canvas);
  };
  const fail = () => {
    if (st.failed) return;
    st.failed = true;
    probe('pictureFallback');
    st.done = true;
    rendered.delete(canvas);
    stop();
    if (fallback) fallback();
    else {
      const img = document.createElement('img');
      img.className = canvas.className;
      img.alt = '';
      img.decoding = 'async';
      img.src = window.appUrl ? window.appUrl(url) : url;
      if (canvas.isConnected) canvas.replaceWith(img);
    }
  };
  if (tile) canvas.addEventListener('contextlost', fail, { once: true });
  st.go = () => {
    if (st.done || st.busy || !st.near || !st.box) return;
    st.busy = true;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = [Math.max(1, Math.round(st.box.width * dpr * margin)), Math.max(1, Math.round(st.box.height * dpr * margin))];
    if (st.size && size.every((n, i) => Math.abs(n - st.size[i]) < st.size[i] * 0.1)) {
      st.busy = false;
      st.done = true;
      return stop();
    }
    preparePicture(url, { tile, [fit === 'contain' ? 'contain' : 'cover']: size, wanted: () => st.near && canvas.isConnected }).then((r) => {
      st.busy = false;
      if (r === 'skipped' && canvas.isConnected) return;
      if (st.failed || !canvas.isConnected) {
        // Replaced meanwhile (the view was rebuilt).
        if (r && r !== 'skipped') r.bmp.close();
        st.done = true;
        stop();
        return;
      }
      if (!r) {
        if (rendered.has(canvas)) return stop(); // keep the previous size
        return fail();
      }
      const bmp = r.bmp;
      try {
        if (!bmp?.width || !bmp.height) return fail();
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        if (tile) {
          // Keep the small, pre-scaled tile in a 2D backing store. This
          // avoids one GPU-backed bitmaprenderer layer per cover (#40).
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx || ctx.isContextLost?.()) return fail();
          ctx.drawImage(bmp, 0, 0);
        } else {
          canvas.getContext('bitmaprenderer').transferFromImageBitmap(bmp);
        }
      } catch {
        return fail();
      } finally {
        bmp?.close?.();
      }
      st.done = true;
      stop();
      st.size = size;
      rendered.set(canvas, measure);
    });
  };
  measure();
}

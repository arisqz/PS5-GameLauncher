// Big pictures shown smaller than they are (hero art, tile art, screenshots),
// made ready in workers (pictureworker.js) and shown as a canvas: the page's
// main thread never decodes or scales them, the canvas keeps its pixels (a
// view that comes back doesn't decode its pictures again while the frame
// waits), and they never become the page's own images, which Chromium
// "parks" on disk when unused: scrolling the library through 59 games' art
// then waited on that, up to 1.2 s (debug mode trace, parkable_image.cc).

const ok = typeof Worker === 'function' && typeof OffscreenCanvas === 'function';
// A few workers, so a row of tiles fills in together.
const POOL = Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 4) / 4)));
const workers = []; // { w, job }
const queue = []; // { msg, resolve, wanted }
let nextId = 0;
let broken = false;
let idleTimer = 0;

function startWorker() {
  const slot = { w: null, job: null };
  try {
    slot.w = new Worker(new URL('../pictureworker.js', import.meta.url));
  } catch {
    broken = true;
    return null;
  }
  slot.w.onmessage = (e) => {
    const job = slot.job;
    slot.job = null;
    if (job && job.msg.id === e.data.id) job.resolve(e.data.error ? null : e.data);
    else if (e.data && e.data.bmp) e.data.bmp.close();
    pump();
  };
  slot.w.onerror = () => {
    // The worker script can't run here: everything falls back.
    broken = true;
    const job = slot.job;
    slot.job = null;
    if (job) job.resolve(null);
    for (const j of queue.splice(0)) j.resolve(null);
    for (const s of workers.splice(0)) s.w.terminate();
  };
  workers.push(slot);
  return slot;
}

function pump() {
  clearTimeout(idleTimer);
  while (queue.length && !broken) {
    let slot = workers.find((s) => !s.job);
    if (!slot && workers.length < POOL) slot = startWorker();
    if (!slot) break;
    const job = queue.shift();
    // Gone from the screen meanwhile (scrolled past): asked again when it comes back.
    if (job.wanted && !job.wanted()) {
      job.resolve('skipped');
      continue;
    }
    slot.job = job;
    slot.w.postMessage(job.msg);
  }
  // The workers (their own JavaScript engines, ~10 MB each) go when they've had
  // nothing to do for a while; the next picture starts one again.
  if (!queue.length && workers.every((s) => !s.job)) {
    idleTimer = setTimeout(() => {
      if (queue.length || workers.some((s) => s.job)) return;
      for (const s of workers.splice(0)) s.w.terminate();
    }, 15000);
  }
}

/**
 * { bmp, tint } for url, scaled to `width`, to cover `cover` or fit in
 * `contain` ([w, h] device pixels); null when it can't be done here (the
 * caller falls back), 'skipped' when `wanted()` said no before it started.
 */
export function preparePicture(url, { width = 0, cover = null, contain = null, tint = false, wanted = null } = {}) {
  if (!ok || broken) return Promise.resolve(null);
  const resolved = window.appUrl ? window.appUrl(url) : url;
  return new Promise((resolve) => {
    queue.push({ msg: { id: ++nextId, url: new URL(resolved, location.href).href, width, cover, contain, tint }, resolve, wanted });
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
export function fillPicture(canvas, url, { lazy = false, fit = 'cover', margin = 1, fallback = null } = {}) {
  const st = { near: !lazy, box: null, busy: false, done: false, go: null };
  const stop = () => {
    tracked.delete(canvas);
    if (sharedRo) sharedRo.unobserve(canvas);
    if (sharedIo) sharedIo.unobserve(canvas);
  };
  const fail = () => {
    st.done = true;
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
  st.go = () => {
    if (st.done || st.busy || !st.near || !st.box) return;
    st.busy = true;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = [Math.max(1, Math.round(st.box.width * dpr * margin)), Math.max(1, Math.round(st.box.height * dpr * margin))];
    preparePicture(url, { [fit === 'contain' ? 'contain' : 'cover']: size, wanted: () => st.near && canvas.isConnected }).then((r) => {
      st.busy = false;
      if (r === 'skipped') return; // asked again once it's back on screen
      if (!r) return fail();
      if (!canvas.isConnected) {
        // Replaced meanwhile (the view was rebuilt).
        r.bmp.close();
        st.done = true;
        stop();
        return;
      }
      st.done = true;
      stop();
      canvas.width = r.bmp.width;
      canvas.height = r.bmp.height;
      canvas.getContext('bitmaprenderer').transferFromImageBitmap(r.bmp);
    });
  };
  tracked.set(canvas, st);
  getRo().observe(canvas);
  if (lazy) getIo().observe(canvas);
}

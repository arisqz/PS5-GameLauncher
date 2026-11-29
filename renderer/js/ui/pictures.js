// Big pictures shown smaller than they are, made ready in a worker
// (pictureworker.js) and shown as a canvas: the page's main thread never
// decodes or scales them, and the canvas keeps its pixels, so a view that
// comes back doesn't decode its pictures again while the frame waits.

let worker = null;
let ok = typeof Worker === 'function' && typeof OffscreenCanvas === 'function';
let nextId = 0;
const waiting = new Map();
// The worker (its own JavaScript engine, ~10 MB) goes when it has had nothing
// to do for a while; the next picture starts it again.
let idleTimer = 0;
function settle() {
  clearTimeout(idleTimer);
  if (waiting.size) return;
  idleTimer = setTimeout(() => {
    if (waiting.size || !worker) return;
    worker.terminate();
    worker = null;
  }, 15000);
}

/**
 * { bmp, tint } for url, scaled to `width` or to cover `cover` ([w, h]
 * device pixels); null when it can't be done here (the caller falls back).
 */
export function preparePicture(url, { width = 0, cover = null, tint = false } = {}) {
  if (!ok) return Promise.resolve(null);
  if (!worker) {
    try {
      worker = new Worker(new URL('../pictureworker.js', import.meta.url));
      worker.onmessage = (e) => {
        const done = waiting.get(e.data.id);
        if (!done) return;
        waiting.delete(e.data.id);
        done(e.data.error ? null : e.data);
        settle();
      };
      worker.onerror = () => {
        ok = false;
        for (const done of waiting.values()) done(null);
        waiting.clear();
      };
    } catch {
      ok = false;
      return Promise.resolve(null);
    }
  }
  clearTimeout(idleTimer);
  const id = ++nextId;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    worker.postMessage({ id, url: new URL(url, location.href).href, width, cover, tint });
  });
}

/**
 * Fill a canvas (styled like the <img> it replaces: object-fit etc.) with
 * url, scaled to cover the canvas's box once it has one. `lazy`: only once
 * it comes near the screen (as <img loading="lazy">).
 */
export function fillPicture(canvas, url, { lazy = false } = {}) {
  if (lazy) {
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[entries.length - 1].isIntersecting) return;
        io.disconnect();
        fillPicture(canvas, url);
      },
      { rootMargin: '50%' }
    );
    io.observe(canvas);
    return;
  }
  const ro = new ResizeObserver((entries) => {
    const box = entries[entries.length - 1].contentRect;
    if (!box.width || !box.height) return; // not shown yet
    ro.disconnect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    preparePicture(url, { cover: [Math.round(box.width * dpr), Math.round(box.height * dpr)] }).then((r) => {
      if (!r) {
        // No worker: the picture the plain way.
        const img = document.createElement('img');
        img.className = canvas.className;
        img.alt = '';
        img.decoding = 'async';
        img.src = url;
        if (canvas.isConnected) canvas.replaceWith(img);
        return;
      }
      if (!canvas.isConnected) {
        r.bmp.close();
        return;
      }
      canvas.width = r.bmp.width;
      canvas.height = r.bmp.height;
      canvas.getContext('bitmaprenderer').transferFromImageBitmap(r.bmp);
    });
  });
  ro.observe(canvas);
}

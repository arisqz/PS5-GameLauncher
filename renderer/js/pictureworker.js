// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Big pictures made ready off the page's main thread (ui/pictures.js): load,
// decode, scale to the size they're shown at and, when asked, pick the tint
// colour here, and hand back a finished bitmap.
//
// Done on the page, a 3840 × 1240 hero was decoded twice and scaled on the
// main thread (createImageBitmap of an <img>): a 40-55 ms frame 130 ms after
// every move on Home. A full-size screenshot on Home's captures card was
// decoded again (~20 ms) each time Home came back, and the frame waited.

let tintCtx = null;

/** The picture's colour, darkened for use under text ("r, g, b"). */
async function tintOf(bmp) {
  const small = await createImageBitmap(bmp, { resizeWidth: 24, resizeHeight: 12, resizeQuality: 'low' });
  try {
    if (!tintCtx) tintCtx = new OffscreenCanvas(24, 12).getContext('2d', { willReadFrequently: true });
    tintCtx.clearRect(0, 0, 24, 12);
    tintCtx.drawImage(small, 0, 0);
  } finally {
    small.close();
  }
  const d = tintCtx.getImageData(0, 0, 24, 12).data;
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) {
    const w = 1 + (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2])) / 40;
    r += d[i] * w;
    g += d[i + 1] * w;
    b += d[i + 2] * w;
    n += w;
  }
  const k = 0.38;
  return `${Math.round((r / n) * k)}, ${Math.round((g / n) * k)}, ${Math.round((b / n) * k)}`;
}

// A Response.blob() can keep an entire scroll's encoded art in the browser
// process until the worker is collected. Stream common formats straight to
// the decoder and resize the frame before handing it to the page.
async function decode(res) {
  const type = (res.headers.get('content-type') || '').split(';')[0].toLowerCase();
  if (typeof ImageDecoder !== 'function' || !res.body || !/^image\/(jpeg|png|webp)$/.test(type)) {
    return createImageBitmap(await res.blob());
  }
  const decoder = new ImageDecoder({ type, data: res.body, preferAnimation: false });
  try {
    const { image } = await decoder.decode({ frameIndex: 0 });
    return image;
  } finally {
    decoder.close();
  }
}

self.onmessage = async (e) => {
  const { id, url, width, cover, contain, hero, tint, tile } = e.data;
  try {
    // A file WebView2 won't serve from a mapped folder: through the app
    // protocol instead (as bridge.js does for pictures on the page).
    const m = /^https:\/\/([a-z]+)\.ps5launcher\.example\//.exec(url);
    const alt = m ? `http://app.localhost/${m[1]}/${url.slice(m[0].length)}` : null;
    let res = await fetch(url).catch((err) => {
      if (!alt) throw err;
      return null;
    });
    if (alt && !(res && res.ok)) res = await fetch(alt);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let full = await decode(res);
    let bmp = null;
    try {
      // width: about that wide; cover: [w, h] just big enough to fill that box;
      // contain: [w, h] as big as fits in it. Never larger than the picture is.
      // VideoFrame (streaming decoder) or ImageBitmap (fallback).
      const fw = full.displayWidth || full.width;
      const fh = full.displayHeight || full.height;
      // Only upload pixels the screen will actually show. Width-only
      // scaling throws away vertical detail in panoramic Steam backgrounds.
      const box = hero || cover;
      let scale = width
        ? width / fw
        : box
          ? Math.max(box[0] / fw, box[1] / fh)
          : Math.min(contain[0] / fw, contain[1] / fh);
      scale = Math.min(1, scale);
      const crop = box ? Math.min(fw, Math.max(1, Math.round(fh * box[0] / box[1]))) : fw;
      const rows = hero ? Math.min(fh, Math.max(1, Math.round(fw * box[1] / box[0]))) : fh;
      const left = Math.round((fw - crop) * (hero?.[2] ?? .5));
      const top = Math.round((fh - rows) * (hero?.[3] ?? .5));
      if (scale < 1 || full.displayWidth || crop < fw || rows < fh) {
        const w = Math.max(1, Math.round(crop * scale));
        const h = Math.max(1, Math.round(rows * scale));
        const options = { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' };
        bmp = crop < fw || rows < fh
          ? await createImageBitmap(full, left, top, crop, rows, options)
          : await createImageBitmap(full, options);
        full.close();
        full = null;
      } else {
        bmp = full;
        full = null;
      }
      const colour = tint ? await tintOf(bmp).catch(() => null) : undefined;
      // Small game tiles, cached logos and cards keep the resized pixels
      // instead of sharing an accelerated canvas texture with the page after
      // the worker exits (#40, #66).
      if (tile) {
        self.postMessage({ id, bmp }, [bmp]);
        bmp = null;
        return;
      }
      // Onto the GPU here (an accelerated canvas): handed over as is, the
      // page kept the pixels in its own memory (2 × 10.6 MB for the hero).
      let out = bmp;
      try {
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        c.getContext('2d', { alpha: true }).drawImage(bmp, 0, 0);
        out = c.transferToImageBitmap();
        c.width = 0;
        c.height = 0;
        bmp.close();
        bmp = null;
      } catch {
        out = bmp;
        bmp = null;
      }
      self.postMessage({ id, bmp: out, tint: colour }, [out]);
    } finally {
      if (full) full.close();
      if (bmp) bmp.close();
    }
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};

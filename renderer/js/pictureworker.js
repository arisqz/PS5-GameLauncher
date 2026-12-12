// Big pictures made ready off the page's main thread (ui/pictures.js): load,
// decode, scale to the size they're shown at and, when asked, pick the tint
// colour here, and hand back a finished bitmap.
//
// Done on the page, a 3840 × 1240 hero was decoded twice and scaled on the
// main thread (createImageBitmap of an <img>): a 40-55 ms frame 130 ms after
// every move on Home. A full-size screenshot on Home's captures card was
// decoded again (~20 ms) each time Home came back, and the frame waited.

/** The picture's colour, darkened for use under text ("r, g, b"). */
async function tintOf(bmp) {
  const small = await createImageBitmap(bmp, { resizeWidth: 24, resizeHeight: 12, resizeQuality: 'low' });
  const c = new OffscreenCanvas(24, 12);
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(small, 0, 0);
  small.close();
  const d = x.getImageData(0, 0, 24, 12).data;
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
  let tr=0,tg=0,tb=0,tw=0;
  for(let i=0;i<24*4*4;i+=4){const w=1+(Math.max(d[i],d[i+1],d[i+2])-Math.min(d[i],d[i+1],d[i+2]))/255;tr+=d[i]*w;tg+=d[i+1]*w;tb+=d[i+2]*w;tw+=w;}
  return {tint:`${Math.round((r / n) * k)}, ${Math.round((g / n) * k)}, ${Math.round((b / n) * k)}`,sceneRgb:[tr/tw,tg/tw,tb/tw].map(Math.round).join(' ')};
}

self.onmessage = async (e) => {
  const { id, url, width, cover, contain, tint, atlas } = e.data;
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
    const full = await createImageBitmap(await res.blob());
    // width: about that wide; cover: [w, h] just big enough to fill that box;
    // contain: [w, h] as big as fits in it. Never larger than the picture is.
    let scale = width
      ? width / full.width
      : cover
        ? Math.max(cover[0] / full.width, cover[1] / full.height)
        : Math.min(contain[0] / full.width, contain[1] / full.height);
    scale = Math.min(1, scale);
    let bmp = full;
    if (scale < 1) {
      const w = Math.max(1, Math.round(full.width * scale));
      const h = Math.max(1, Math.round(full.height * scale));
      bmp = await createImageBitmap(full, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
      full.close();
    }
    const colour = tint ? await tintOf(bmp).catch(() => null) : undefined;
    let sceneAtlas;
    if(atlas)try{
      const w=16,h=9,c=new OffscreenCanvas(w,h),ctx=c.getContext('2d',{willReadFrequently:true});
      ctx.drawImage(bmp,0,0,w,h);
      sceneAtlas={w,h,sw:bmp.width,sh:bmp.height,data:ctx.getImageData(0,0,w,h).data};
    }catch{/* an ordinary tint is still available */}
    // Onto the GPU here (an accelerated canvas): handed over as is, the
    // page kept the pixels in its own memory (2 × 10.6 MB for the hero).
    let out = bmp;
    try {
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      c.getContext('2d', { alpha: true }).drawImage(bmp, 0, 0);
      out = c.transferToImageBitmap();
      bmp.close();
    } catch {
      out = bmp;
    }
    self.postMessage({ id, bmp: out, tint: colour===null?null:colour?.tint, sceneRgb:colour?.sceneRgb,sceneAtlas }, sceneAtlas?[out,sceneAtlas.data.buffer]:[out]);
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};

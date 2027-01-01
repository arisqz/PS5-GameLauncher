// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Full-screen hero artwork with cross-fades and tint extraction.

import { background } from '../background.js';
import { on, state } from '../state.js';
import { preparePicture } from './pictures.js';
import { Ps5Particles } from './ps5particles.js';
import { drawCover } from './ripple.js';

const root = document.getElementById('hero-bg');
const layers = [...root.querySelectorAll('.hero-layer')];
let active = 0;
let current = null;
let currentBlur = false;
let currentImage = null;
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!current || !currentImage || state.asleep) return;
    const width = window.innerWidth * (window.devicePixelRatio || 1);
    const height = window.innerHeight * (window.devicePixelRatio || 1);
    if (Math.abs(width - currentImage.width) < currentImage.width * .1 && Math.abs(width / height - currentImage.aspect) < .005) return;
    heroBg.set(current, { blur: currentBlur, still: currentImage.still, framing: currentImage.framing, resize: true });
  }, 250);
});
let token = 0;
const tintCache = new Map();
// The picture's colour, on the scrim that uses it: set on #app (inherited) it
// restyled the whole page each time a game was selected.
const scrimEl = root.querySelector('.hero-scrim');

// The colour is read from a 24 × 12 copy made off the main thread: drawing the
// full picture (3840 × 1240 for a Steam hero) onto a canvas decoded it right
// there, freezing the screen for up to half a second the first time each game
// was selected.
async function extractTint(img) {
  try {
    const small = await createImageBitmap(img, { resizeWidth: 24, resizeHeight: 12, resizeQuality: 'low' });
    const c = document.createElement('canvas');
    c.width = 24;
    c.height = 12;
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
    // Darken for use under text.
    const k = 0.38;
    return `${Math.round((r / n) * k)}, ${Math.round((g / n) * k)}, ${Math.round((b / n) * k)}`;
  } catch {
    return null;
  }
}

function load(url) {
  const attempt = (src) =>
    new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        resolve(v);
      };
      img.onerror = () => finish(null);
      img.src = src;
      // Decoded off the main thread before it's shown, so the fade doesn't wait on it.
      img.decode().then(
        () => finish(img),
        () => finish(img.complete && img.naturalWidth ? img : null)
      );
    });
  const src = window.appUrl ? window.appUrl(url) : url;
  return attempt(src).then((img) => {
    if (img) return img;
    const alt = window.appFallbackUrl ? window.appFallbackUrl(src) : null;
    return alt ? attempt(alt) : null;
  });
}

/** The picture as a canvas at about the screen's size (it drifts at up to 1.09×, so a little more). */
function heroBox(framing, still, blur) {
  const w = Math.max(1, innerWidth), h = Math.max(1, innerHeight);
  // A single visible 4K texture at most, regardless of desktop scaling.
  const scale = Math.min((devicePixelRatio || 1) * (still ? 1.02 : 1.12), Math.sqrt(3840 * 2160 / (w * h)));
  const x = framing === 'auto' ? .32 : framing === 'right' ? .10 : framing === 'left' ? .90 : .5;
  return [Math.round(w * scale), Math.round(h * scale), x, blur || still ? .5 : .3];
}

async function heroCanvas(img, [width, height, x, y]) {
  const fw = img.naturalWidth, fh = img.naturalHeight;
  const crop = Math.min(fw, Math.max(1, Math.round(fh * width / height)));
  const rows = Math.min(fh, Math.max(1, Math.round(fw * height / width)));
  const want = Math.min(crop, width);
  const h = Math.min(rows, height);
  const c = document.createElement('canvas');
  c.className = 'hero-img';
  try {
    const bmp = await createImageBitmap(img, Math.round((fw-crop)*x), Math.round((fh-rows)*y), crop, rows, { resizeWidth: want, resizeHeight: h, resizeQuality: 'high' });
    c.width = bmp.width;
    c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close();
    return c;
  } catch {
    img.className = 'hero-img';
    img.alt = '';
    return img;
  }
}

/*
 * Home's swap from one picture to the next when the focus moves sideways,
 * as the PS5 does it (ShellUI eboot NPXS40087, BGLayer; docs/ps5-parity.md):
 * - NPXS40002's findHubTransition asks for CustomImageSlideInLeft (7) when
 *   the focus moves right and SlideInRight (8) when it moves left, and Home
 *   sets the degree to 'Normal' (2).
 * - The native side (0xf8270, case 4) fills slide_in_p's TransSlideInCb from
 *   the table at 0x12a13f0 for that degree: progress p = 1 - (1 - t)^2 over
 *   300 + 2 x 166.67 = 633 ms, edge width 4 (screen widths), slide 0.0026,
 *   and direction +1 for type 7 or -1 for type 8.
 * - slide_in_p shows the new picture by m = 1 - smoothstep(u), with
 *   u = clamp((0.5 dir + 0.5 - dir x - p (1 + w)) / w + 1): the side the
 *   focus moved toward turns first, behind a very soft edge. The old picture
 *   is read 0.26 % x m further along and the new one 0.26 % x (1 - m) back,
 *   a small slide.
 * A free fit to the PS5 video gives 620 ms and width 4.
 * Not copied: the shader also nudges the red-bright parts of both pictures
 * sideways by up to 0.5 % of the width.
 * A new picture during a wipe runs the wipe at twice the speed (the eboot's
 * cancel flag at +0xc0 doubles its clock) and then wipes in.
 */
const WIPE_MS = 300 + 2 * (500 / 3);
const WIPE_EDGE = 4;
const WIPE_SLIDE = 0.0026;
let wipeRun = null;
let wipeQueued = null;

function wipeFrame(run) {
  const { next, prev, dir, width, left, box } = run;
  const p = 1 - (1 - run.c) ** 2;
  // Avoid rebuilding a full-screen alpha mask on every WebKit frame.
  // Preserve the wipe's mean opacity, timing and directional slide.
  const stops = state.info.platform === 'linux' ? null : [];
  let sum = 0;
  for (let i = 0; i <= 10; i++) {
    const x = i / 10;
    const u = Math.min(1, Math.max(0, (0.5 * dir + 0.5 - dir * x - p * (1 + WIPE_EDGE)) / WIPE_EDGE + 1));
    const m = p > 0 ? 1 - u * u * (3 - 2 * u) : 0;
    sum += i === 0 || i === 10 ? m / 2 : m;
    // The layers overhang the screen (inset -1 %, -12 % blurred): screen x in the layer's box.
    if (stops) stops.push(`rgba(0, 0, 0, ${m.toFixed(4)}) ${(((x * width - left) / box) * 100).toFixed(2)}%`);
  }
  if (stops) {
    const mask = `linear-gradient(90deg, ${stops.join(', ')})`;
    next.style.webkitMaskImage = mask;
    next.style.maskImage = mask;
  } else next.style.opacity = String(sum / 10);
  // The slide as a whole: by the picture's mean share on screen.
  const mean = sum / 10;
  next.style.translate = `${(dir * WIPE_SLIDE * (1 - mean) * width).toFixed(2)}px 0`;
  prev.style.translate = `${(-dir * WIPE_SLIDE * mean * width).toFixed(2)}px 0`;
}

function startWipe(next, prev, dir) {
  const spd = parseFloat(getComputedStyle(document.body).getPropertyValue('--spd'));
  const ms = WIPE_MS * (spd > 0 ? spd : 1);
  const run = {
    next,
    prev,
    dir,
    c: 0,
    rate: 1,
    last: performance.now(),
    width: root.clientWidth || window.innerWidth,
    left: next.offsetLeft,
    box: next.offsetWidth || 1,
    raf: 0,
  };
  wipeRun = run;
  next.classList.add('wiping');
  wipeFrame(run);
  const tick = (now) => {
    if (wipeRun !== run) return;
    run.c = Math.min(1, run.c + (Math.max(0, now - run.last) / ms) * run.rate);
    run.last = Math.max(run.last, now);
    wipeFrame(run);
    if (run.c < 1) run.raf = requestAnimationFrame(tick);
    else endWipe();
  };
  run.raf = requestAnimationFrame(tick);
}

/** Ends the wipe (at once if it's still running), then shows the picture waiting for it. */
function endWipe() {
  const run = wipeRun;
  if (!run) return;
  wipeRun = null;
  cancelAnimationFrame(run.raf);
  const { next, prev } = run;
  next.style.webkitMaskImage = '';
  next.style.maskImage = '';
  next.style.opacity = '';
  next.style.translate = '';
  prev.style.translate = '';
  // Covered by now: gone at once (the later layer in the page would fade out on top).
  prev.style.transition = 'none';
  prev.classList.remove('show');
  void prev.offsetWidth;
  prev.style.transition = '';
  next.classList.remove('wiping');
  const queued = wipeQueued;
  wipeQueued = null;
  if (queued) queued.go();
}

/** The picture is going away (none, the stage, a failed load): no wipe left running or waiting. */
function cancelWipe() {
  if (wipeQueued) releasePic(wipeQueued.pic);
  wipeQueued = null;
  endWipe();
}

/** Cross-fade to the finished picture (or video). dir: Home's move (+1 right, -1 left) wipes it in. */
function show(pic, url, my, { blur, still, dir = 0 }) {
  if (wipeRun) {
    wipeRun.rate = 2;
    if (wipeQueued && wipeQueued.pic !== pic) releasePic(wipeQueued.pic);
    wipeQueued = { pic, go: () => my === token ? show(pic, url, my, { blur, still, dir }) : releasePic(pic) };
    return;
  }
  const tint = tintCache.get(url);
  if (tint) scrimEl.style.setProperty('--tint', tint);

  const next = layers[active ^ 1];
  const prev = layers[active];
  const wipe = !!dir && prev.classList.contains('show') && root.classList.contains('has-image') && !document.body.classList.contains('reduce-motion');
  clearLayer(next);
  next.replaceChildren(pic);
  // Keep each image's treatment through its entire fade, including hide().
  next.classList.toggle('blur-art', blur);
  // Restart only the incoming layer. The outgoing layer keeps its drift
  // while opacity fades, so it never snaps back to its unscaled artwork.
  next.classList.remove('show', 'drifting');
  void next.offsetWidth;
  // Wiped in: on top, fully opaque at once, shown through its mask.
  if (wipe) startWipe(next, prev, dir > 0 ? 1 : -1);
  next.classList.add('show');
  next.classList.toggle('still', !!still);
  if (!still) next.classList.add('drifting');
  if (!wipe) prev.classList.remove('show');
  active ^= 1;
  root.dataset.heroUrl = url || '';
  root.classList.add('has-image');
  // The canvas is fully covered once the fade finishes (and a video or bitmap left behind is freed).
  setTimeout(() => {
    if (my !== token) return;
    if (current) background.setVisible(false);
    const inactive = layers[active ^ 1];
    if (!wipeRun && !inactive.classList.contains('show')) clearLayer(inactive);
    pauseHidden();
  }, 900);
}

/** A looping silent video, playing once it can (or after 1.5 s). */
function loadVideo(url, poster) {
  const v = document.createElement('video');
  v.className = 'hero-img hero-video';
  v.muted = true;
  v.loop = true;
  v.playsInline = true;
  v.preload = 'auto';
  if (poster) v.poster = window.appUrl ? window.appUrl(poster) : poster;
  v.src = window.appUrl ? window.appUrl(url) : url;
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      v.removeEventListener('canplay', done);
      v.removeEventListener('error', done);
      if (!state.asleep) v.play().catch(() => {});
      resolve(v);
    };
    const t = setTimeout(done, 1500);
    v.addEventListener('canplay', done, { once: true });
    v.addEventListener('error', done, { once: true });
  });
}

function stopVideo(v) {
  v.pause();
  v.removeAttribute('src');
  v.load();
}

function releasePic(el) {
  if (!el) return;
  if (el instanceof HTMLVideoElement) stopVideo(el);
  else if (el instanceof HTMLCanvasElement) {
    el.width = 0;
    el.height = 0;
  }
}

function clearLayer(l) {
  l.classList.remove('drifting');
  l.querySelectorAll('video').forEach(stopVideo);
  l.querySelectorAll('canvas').forEach((c) => {
    c.width = 0;
    c.height = 0;
  });
  l.replaceChildren();
}

// Videos in a layer that isn't showing hold their decoder: paused (and played
// again when their layer shows).
function pauseHidden() {
  layers.forEach((l, i) =>
    l.querySelectorAll('video').forEach((v) =>
      !state.asleep && i === active && l.classList.contains('show') ? v.play().catch(() => {}) : v.pause()
    )
  );
}

/*
 * The welcome screen's stage behind Home's Explore when no PS5 Explore
 * background is chosen: the PS5's background light with its particles
 * (ui/ps5particles.js, the login preset), in place of the theme's waves.
 * Made the first time, then only paused while hidden (its intro plays once).
 */
let stage = null;
let stageOn = false;
let stageTimer = 0;
function showStage(on) {
  if (on === stageOn) return;
  if (on && !stage) {
    const canvas = document.createElement('canvas');
    canvas.className = 'hero-stage-canvas';
    const el = document.createElement('div');
    el.className = 'hero-stage';
    el.append(canvas);
    root.insertBefore(el, root.querySelector('.hero-scrim'));
    const particles = new Ps5Particles(canvas, 'bottom', { light: true });
    // Without WebGL2's light there's nothing to show: the theme stays.
    if (!particles.ok || !particles.light) {
      particles.destroy();
      el.remove();
      stage = false;
    } else stage = { el, particles };
  }
  if (!stage) return;
  stageOn = on;
  clearTimeout(stageTimer);
  if (on) {
    if (!state.asleep) stage.particles.start();
    requestAnimationFrame(() => stageOn && stage.el.classList.add('show'));
    // Once it covers the screen the theme's canvas can rest.
    stageTimer = setTimeout(() => stageOn && background.setVisible(false), 900);
  } else {
    stage.el.classList.remove('show');
    if (!current) background.setVisible(true);
    stageTimer = setTimeout(() => {
      if (stageOn) return;
      stage.particles.stop();
      // Explore is fully covered now. Release the hidden WebGL drawing
      // buffer but keep the context, textures and animation position. The
      // particle ResizeObserver restores the full size on the next start.
      if (state.info.linuxElectron) stage.particles.canvas.width = stage.particles.canvas.height = 2;
    }, 900);
  }
}

on('sleep', (asleep) => {
  pauseHidden();
  if (stage && stageOn) {
    if (asleep) stage.particles.stop();
    else stage.particles.start();
  }
});

export const heroBg = {
  /** Home's Explore without a PS5 background: the welcome screen's stage (see showStage). */
  stage(on) {
    if (!on) return showStage(false);
    showStage(true);
    this.set(null, { keepStage: true });
  },

  /**
   * video: url is a looping silent video (the PS5's animated Explore
   * backgrounds), poster its first frame. still: no slow zoom (the PS5's own
   * backgrounds stand still). dir: Home's sideways move, wiped in as the PS5
   * does (see startWipe).
   */
  async set(url, { blur = false, video = false, poster = null, still = false, keepStage = false, dir = 0, framing = null, resize = false } = {}) {
    blur = !!blur;
    if (!keepStage) showStage(false);
    if (!resize && url === current && blur === currentBlur && framing === (currentImage?.framing ?? null)) return;
    currentImage = url && !video ? { still, framing, aspect: innerWidth / innerHeight, width: window.innerWidth * (window.devicePixelRatio || 1) } : null;
    current = url;
    currentBlur = blur;
    const my = ++token;
    if (!url) {
      cancelWipe();
      layers.forEach((l) => l.classList.remove('show'));
      root.classList.remove('has-image');
      delete root.dataset.heroUrl;
      if (!stageOn) background.setVisible(true);
      setTimeout(() => {
        if (my !== token || current) return;
        layers.forEach(clearLayer);
      }, 900);
      return;
    }
    if (video) {
      const v = await loadVideo(url, poster);
      if (my !== token) return stopVideo(v);
      if (poster && !tintCache.has(url)) {
        const ready = await preparePicture(poster, { width: 64, tint: true });
        if (ready) {
          tintCache.set(url, ready.tint);
          ready.bmp.close();
        }
        if (my !== token) return stopVideo(v);
      }
      show(v, url, my, { blur, still, dir });
      return;
    }
    // On screen as a canvas, decoded and scaled to the screen beforehand. An
    // <img> or CSS background is decoded again by the compositor the first
    // time it's drawn, and the frame waits for it: a 3840 × 1240 PNG hero
    // (Fortnite's) held one for 210 ms (startup trace).
    // Made ready in a worker (ui/pictures.js): loaded, decoded, scaled and
    // its tint read there; here only the finished bitmap is shown. (Done
    // here, it was decoded twice and scaled on the main thread: a 40-55 ms
    // frame after every move on Home.) The way below is the fallback.
    let pic = null;
    const hero = heroBox(framing, still, blur);
    const ready = await preparePicture(url, { hero, tint: !tintCache.has(url), wanted: () => my === token });
    if (my !== token) {
      if (ready && ready !== 'skipped') ready.bmp.close();
      return;
    }
    if (ready) {
      if (ready.tint !== undefined) tintCache.set(url, ready.tint);
      pic = document.createElement('canvas');
      pic.className = 'hero-img';
      pic.width = ready.bmp.width;
      pic.height = ready.bmp.height;
      pic.getContext('bitmaprenderer').transferFromImageBitmap(ready.bmp);
    } else {
      const img = await load(url);
      if (my !== token) return;
      if (!img) {
        if (resize) return;
        // A missing file must neither pin the old bitmap nor prevent a retry.
        current = null;
        cancelWipe();
        layers.forEach((l) => l.classList.remove('show'));
        root.classList.remove('has-image');
        delete root.dataset.heroUrl;
        background.setVisible(true);
        setTimeout(() => {
          if (my === token) layers.forEach(clearLayer);
        }, 900);
        return;
      }
      if (!tintCache.has(url)) tintCache.set(url, await extractTint(img));
      if (my !== token) return;
      pic = await heroCanvas(img, hero);
      if (my !== token) return releasePic(pic);
    }
    show(pic, url, my, { blur, still, dir });
  },
  /**
   * The background as it is on screen now (its pictures and scrim), drawn
   * into ctx (w x h: the screen at that scale) for the launch ripple
   * (ui/ripple.js) to take away. False when it can't be drawn as it looks:
   * no picture, the stage, a wipe, Deep's frosted glass.
   */
  snapshot(ctx, w, h) {
    if (!root.classList.contains('has-image') || root.classList.contains('deep') || wipeRun || stageOn) return false;
    const box = root.getBoundingClientRect();
    if (!box.width || !box.height) return false;
    const k = w / box.width;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    let drawn = false;
    for (const l of layers) {
      const pic = l.firstElementChild;
      const op = parseFloat(getComputedStyle(l).opacity);
      if (!pic || !(op > 0.001)) continue;
      if (pic instanceof HTMLVideoElement && pic.readyState < 2) return false;
      // Its box as drawn (the drift's scale included).
      const r = pic.getBoundingClientRect();
      const blur = l.classList.contains('blur-art');
      ctx.save();
      ctx.globalAlpha = op;
      if (blur) ctx.filter = `blur(${(5 * rem * k).toFixed(1)}px) saturate(1.6) brightness(0.62)`;
      drawCover(ctx, pic, { x: (r.left - box.left) * k, y: (r.top - box.top) * k, w: r.width * k, h: r.height * k }, 0.5, blur || l.classList.contains('still') ? 0.5 : 0.3);
      ctx.restore();
      drawn = true;
    }
    if (!drawn) return false;
    // .hero-scrim, with the picture's tint.
    const scrim = root.querySelector('.hero-scrim');
    const tint = scrimEl.style.getPropertyValue('--tint').trim() || '20, 30, 60';
    ctx.save();
    ctx.globalAlpha = scrim ? parseFloat(getComputedStyle(scrim).opacity) || 0 : 1;
    // (CSS paints the first of its backgrounds on top: the sideways one goes first here.)
    const s = ctx.createLinearGradient(0, 0, w, 0);
    s.addColorStop(0, 'rgba(0, 0, 0, 0.78)');
    s.addColorStop(0.3, 'rgba(0, 0, 0, 0.55)');
    s.addColorStop(0.55, 'rgba(0, 0, 0, 0.18)');
    s.addColorStop(0.72, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = s;
    ctx.fillRect(0, 0, w, h);
    const v = ctx.createLinearGradient(0, 0, 0, h);
    v.addColorStop(0, 'rgba(0, 0, 0, 0.55)');
    v.addColorStop(0.26, 'rgba(0, 0, 0, 0.05)');
    v.addColorStop(0.45, `rgba(${tint}, 0)`);
    v.addColorStop(0.78, `rgba(${tint}, 0.55)`);
    v.addColorStop(1, 'rgba(0, 0, 0, 0.92)');
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
    return true;
  },
  deep(on) {
    root.classList.toggle('deep', !!on);
  },
  hide() {
    showStage(false);
    this.set(null);
    this.deep(false);
  },
  setMotion(on) {
    root.classList.toggle('hero-motion', !!on);
  },
};

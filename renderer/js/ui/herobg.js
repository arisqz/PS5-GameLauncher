// Full-screen hero artwork with cross-fades and tint extraction.

import { background } from '../background.js';
import { state,on } from '../state.js';
import {managedLauncherEffects,launcherEffectsAllowed} from '../effectsLifecycle.js';
import { preparePicture } from './pictures.js';
import { Ps5Particles } from './ps5particles.js';
import { drawCover } from './ripple.js';

const root = document.getElementById('hero-bg');
const layers = [...root.querySelectorAll('.hero-layer')];
let active = 0;
let current = null;
let currentBlur = false;
let token = 0;
const tintCache = new Map();
const sceneCache = new Map();
const appEl = document.getElementById('app');
const canPlay=()=>!managedLauncherEffects(state)||launcherEffectsAllowed(state,document.hidden);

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
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onerror = () => resolve(null);
    img.src = url;
    // Decoded off the main thread before it's shown, so the fade doesn't wait on it.
    img.decode().then(
      () => resolve(img),
      () => resolve(img.complete && img.naturalWidth ? img : null)
    );
  });
}

/** The picture as a canvas at about the screen's size (it drifts at up to 1.09×, so a little more). */
async function heroCanvas(img) {
  const want = Math.round(Math.min(img.naturalWidth, window.innerWidth * Math.min(window.devicePixelRatio || 1, 2) * 1.12 * (window.launcherRenderScale || 1)));
  const h = Math.max(1, Math.round((img.naturalHeight * want) / img.naturalWidth));
  const c = document.createElement('canvas');
  c.className = 'hero-img';
  try {
    const bmp = await createImageBitmap(img, { resizeWidth: want, resizeHeight: h, resizeQuality: 'high' });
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

// Keep only the first game's ready-to-display backdrop. The versioned URL
// changes when artwork is replaced; the output size follows render settings.
const heroWidth = () => Math.max(1, Math.round(window.innerWidth * Math.min(window.devicePixelRatio || 1, 2) * 1.12 * (window.launcherRenderScale || 1)));
let firstHomePicture = null;
function prepareHeroCanvas(url, width, wanted = () => true) {
  return preparePicture(url, { width, tint: !tintCache.has(url), atlas:true }).then(ready => {
    if (!ready) return null;
    if (!wanted()) { ready.bmp.close(); return null; }
    if (ready.tint !== undefined) tintCache.set(url, ready.tint);
    if (ready.sceneRgb) sceneCache.set(url, ready.sceneRgb);
    const pic = document.createElement('canvas');
    pic.className = 'hero-img';
    pic.sceneAtlas=ready.sceneAtlas;
    pic.width = ready.bmp.width;
    pic.height = ready.bmp.height;
    try {
      const transfer = pic.getContext('bitmaprenderer');
      if (transfer) transfer.transferFromImageBitmap(ready.bmp);
      else pic.getContext('2d').drawImage(ready.bmp, 0, 0);
    } finally { ready.bmp.close(); }
    return pic;
  }).catch(() => null);
}
function warmFirstHomePicture(url) {
  const width = heroWidth();
  if (firstHomePicture?.url === url && firstHomePicture.width === width) return firstHomePicture;
  const entry = {url, width, ready: null};
  entry.ready = prepareHeroCanvas(url, width, () => entry === firstHomePicture);
  firstHomePicture = entry;
  return entry;
}
// Let the carousel's transform paint before forcing the next hero layer.
function afterCarouselPaint() {
  return new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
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
  const stops = [];
  let sum = 0;
  for (let i = 0; i <= 10; i++) {
    const x = i / 10;
    const u = Math.min(1, Math.max(0, (0.5 * dir + 0.5 - dir * x - p * (1 + WIPE_EDGE)) / WIPE_EDGE + 1));
    const m = p > 0 ? 1 - u * u * (3 - 2 * u) : 0;
    sum += i === 0 || i === 10 ? m / 2 : m;
    // The layers overhang the screen (inset -1 %, -12 % blurred): screen x in the layer's box.
    stops.push(`rgba(0, 0, 0, ${m.toFixed(4)}) ${(((x * width - left) / box) * 100).toFixed(2)}%`);
  }
  const mask = `linear-gradient(90deg, ${stops.join(', ')})`;
  next.style.webkitMaskImage = mask;
  next.style.maskImage = mask;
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
  if (wipeQueued && wipeQueued.pic instanceof HTMLVideoElement) stopVideo(wipeQueued.pic);
  wipeQueued = null;
  endWipe();
}

/** Cross-fade to the finished picture (or video). dir: Home's move (+1 right, -1 left) wipes it in. */
function show(pic, url, my, { blur, still, dir = 0 }) {
  if (wipeRun) {
    wipeRun.rate = 2;
    if (wipeQueued && wipeQueued.pic !== pic && wipeQueued.pic instanceof HTMLVideoElement) stopVideo(wipeQueued.pic);
    wipeQueued = { pic, go: () => my === token && show(pic, url, my, { blur, still, dir }) };
    return;
  }
  // Rapid re-selection may already be showing the warmed first picture.
  if (layers[active].firstElementChild === pic && layers[active].classList.contains('show')) return;
  const tint = tintCache.get(url);
  const scene=sceneCache.get(url);if(scene)pic.dataset.sceneRgb=scene;else if(tint)pic.dataset.sceneRgb=tint.split(",").map(n=>Math.min(255,Math.round(Number(n)/.38))).join(" ");
  if (tint) appEl.style.setProperty('--tint', tint);

  const next = layers[active ^ 1];
  const prev = layers[active];
  const wipe = document.documentElement.dataset.smoothTransitions !== 'on' && document.documentElement.dataset.performance !== 'balanced' && document.documentElement.dataset.performance !== 'performance' && !!dir && prev.classList.contains('show') && root.classList.contains('has-image') && !document.body.classList.contains('reduce-motion');
  next.querySelectorAll('video').forEach(stopVideo);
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
  if(managedLauncherEffects(state))pauseHidden();
  root.classList.add('has-image');
  // The canvas is fully covered once the fade finishes (and a video left behind stops).
  setTimeout(() => {
    if (my !== token) return;
    if (current) background.setVisible(false);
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
  if (poster) v.poster = poster;
  v.src = url;
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      v.removeEventListener('canplay',done);
      v.removeEventListener('error',done);
      if(canPlay())v.play().catch(() => {});
      resolve(v);
    };
    v.addEventListener('canplay',done,{once:true});
    v.addEventListener('error',done,{once:true});
    const timer=setTimeout(done,1500);
  });
}

function stopVideo(v) {
  v.pause();
  v.removeAttribute('src');
  v.load();
}

// Videos in a layer that isn't showing hold their decoder: paused (and played
// again when their layer shows).
function pauseHidden() {
  const live=canPlay();
  layers.forEach((l,i)=>l.querySelectorAll('video').forEach(v=>{
    if(live&&i===active&&l.classList.contains('show')){if(v.paused)v.play().catch(()=>{});}
    else if(!v.paused)v.pause();
  }));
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
    if(canPlay())stage.particles.start();
    requestAnimationFrame(() => stageOn && stage.el.classList.add('show'));
    // Once it covers the screen the theme's canvas can rest.
    stageTimer = setTimeout(() => stageOn && background.setVisible(false), 900);
  } else {
    stage.el.classList.remove('show');
    if (!current) background.setVisible(true);
    stageTimer = setTimeout(() => !stageOn && stage.particles.stop(), 900);
  }
}

let previouslyManaged=false;
function syncHeroMotion(){
  const managed=managedLauncherEffects(state);
  if(!managed&&!previouslyManaged)return;
  previouslyManaged=managed;
  pauseHidden();
  if(!stage)return;
  if(stageOn&&canPlay())stage.particles.start();else stage.particles.stop();
}
for(const event of ['settings','window','sleep'])on(event,syncHeroMotion);
document.addEventListener('visibilitychange',syncHeroMotion);

export const heroBg = {
  warmFirstHome(url) {
    if (!url) { firstHomePicture = null; return; }
    if (!document.hidden && !state.asleep && canPlay()) warmFirstHomePicture(url);
  },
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
  async set(url, { blur = false, video = false, poster = null, still = false, keepStage = false, dir = 0, firstHome = false, stillSelected = null } = {}) {
    blur = !!blur;
    if (!keepStage) showStage(false);
    if (url === current && blur === currentBlur) return;
    current = url;
    currentBlur = blur;
    const my = ++token;
    if (!url) {
      cancelWipe();
      layers.forEach((l) => l.classList.remove('show'));
      root.classList.remove('has-image');
      if (!stageOn) background.setVisible(true);
      setTimeout(() => my === token && pauseHidden(), 900);
      return;
    }
    if (video) {
      const v = await loadVideo(url, poster);
      if (my !== token) return stopVideo(v);
      if (poster && !tintCache.has(url)) {
        const ready = await preparePicture(poster, { width: 64, tint: true });
        if (ready) {
          tintCache.set(url, ready.tint);
          if(ready.sceneRgb)sceneCache.set(url,ready.sceneRgb);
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
    const entry = firstHome ? warmFirstHomePicture(url) : null;
    const wanted = () => {
      if (my !== token) return false;
      if (!stillSelected || stillSelected()) return true;
      current = null; // A canceled, never-presented URL must remain retryable.
      return false;
    };
    let pic = await (entry ? entry.ready : prepareHeroCanvas(url, heroWidth(), wanted));
    if (!wanted()) return;
    if (!pic) {
      const img = await load(url);
      if (!wanted()) return;
      if (!img) {
        cancelWipe();
        layers.forEach((l) => l.classList.remove('show'));
        root.classList.remove('has-image');
        background.setVisible(true);
        return;
      }
      if (!tintCache.has(url)) tintCache.set(url, await extractTint(img));
      if (!wanted()) return;
      pic = await heroCanvas(img);
      if (!wanted()) return;
      if (entry && firstHomePicture === entry) entry.ready = Promise.resolve(pic);
    }
    if (firstHome && dir) await afterCarouselPaint();
    if (!wanted()) return;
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
    const tint = getComputedStyle(appEl).getPropertyValue('--tint').trim() || '20, 30, 60';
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

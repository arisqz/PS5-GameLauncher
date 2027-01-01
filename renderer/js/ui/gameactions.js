// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Launching games and the per-game options ("…") menu.

import { h, sleep, fmtBytes } from '../util.js';
import { linuxDefaultModel, linuxGameMode, linuxGamePatch, linuxPadModels } from '../linuxPads.js';
import { refreshRunning, getCollections, createCollection, toggleGameInCollection, deleteCollection, renameCollection, api, on, emit, artUrl, state, findGame, pushNotification, downloadFor, isInstalled } from '../state.js';
import { sfx } from '../sound.js';
import { optionsMenu, confirmDialog, textDialog, matchDialog, themeTrackDialog } from './dialogs.js';
import { mountOverlay } from './overlay.js';
import { startUpdate, startInstall } from './downloads.js';
import { t } from '../i18n.js';
import { deleteGame, offersDelete } from '../views/storage.js';
import { pickImage, pickAudio, showGameLocation } from './filebrowser.js';
import { steamGridDBPicker } from './steamgriddb.js';
import { themeHold, themeChanged, themePause } from '../thememusic.js';
import { Ripple, DEGREE, rippleSupported, rippleDuration, rippleSpeed, layer, drawCover, loadImage } from './ripple.js';

let launching = false;
let continuing = false;

const reduced = () => !!document.body.classList?.contains?.('reduce-motion');

/** The launch screen's art: the game's background (unless the ripple draws it), a shade, its logo (or name). */
function launchArt(game, status, { bg = true } = {}) {
  const hero = artUrl(game, 'hero');
  const logo = artUrl(game, 'logo');
  return [
    bg ? h('div', { class: 'launch-bg', style: hero ? { backgroundImage: `url("${hero}")` } : {} }) : null,
    h('div', { class: 'launch-shade' }),
    h(
      'div',
      { class: 'launch-center' },
      logo ? h('img', { class: 'launch-logo', src: logo, alt: '' }) : h('div', { class: 'launch-title', text: game.name }),
      status || null
    ),
  ];
}

/** Where a wave starts: the middle of `from` (else of the screen). */
function wavePoint(el, from) {
  const r = from instanceof Element && from.isConnected ? from.getBoundingClientRect() : null;
  el.style.setProperty('--lx', `${r && r.width ? r.left + r.width / 2 : window.innerWidth / 2}px`);
  el.style.setProperty('--ly', `${r && r.height ? r.top + r.height / 2 : window.innerHeight / 2}px`);
}

/* The PS5's background ripple (ui/ripple.js) ------------------------------
 * Its BG layer under the UI: a game's launch (LaunchingGame) ripples the
 * game's picture in over Home's background while the page's buttons and text
 * fade out above it, then the picture slowly zooms (the game splash). Going
 * back to Home, the game's picture ripples away (CustomImageRipple; RippleBack
 * is the same ripple natively) out of what was pressed. Degree Normal (see
 * docs/ps5-parity.md › Ripple). Without WebGL2 the CSS waves stay. */

/** The middle of `el` as fractions of `box` (a rect), else of the box's middle. */
function rippleOrigin(el, box) {
  const r = el instanceof Element && el.isConnected ? el.getBoundingClientRect() : null;
  if (!r || !r.width || !box.width || !box.height) return [0.5, 0.5];
  return [(r.left + r.width / 2 - box.left) / box.width, (r.top + r.height / 2 - box.top) / box.height];
}

/**
 * A ripple canvas in the launcher's window. under: between the page's
 * background and its views (the views fade above it, as the PS5's UI does
 * above its BG layer); else over everything. pictures(w, h): [old, new] at
 * its size (null: transparent there, what's behind shows). Null without WebGL2.
 */
async function bgRipple(pictures, { under = true } = {}) {
  if (!rippleSupported()) return null;
  const canvas = h('canvas', { class: `bg-ripple${under ? '' : ' over'}`, 'aria-hidden': 'true' });
  if (under) document.getElementById('app').insertBefore(canvas, document.getElementById('views'));
  else document.getElementById('overlays').append(canvas);
  let r = null;
  try {
    r = new Ripple(canvas);
  } catch {}
  if (!r || !r.ok) {
    canvas.remove();
    return null;
  }
  try {
    const [a, b] = await pictures(canvas.width, canvas.height);
    r.set(0, a);
    r.set(1, b);
    if (a instanceof HTMLCanvasElement) a.width = a.height = 0;
    if (b instanceof HTMLCanvasElement) b.width = b.height = 0;
    return r;
  } catch {
    r.destroy();
    canvas.remove();
    return null;
  }
}

/** Fade the ripple's canvas out (ms), then it's gone. */
function rippleOut(r, ms = 0) {
  if (!r) return;
  r.hurry();
  const c = r.canvas;
  const end = () => {
    r.destroy();
    c.remove();
  };
  if (!ms) return end();
  c.style.transition = `opacity ${ms}ms ease`;
  c.style.opacity = '0';
  setTimeout(end, ms);
}

/**
 * Home's background as it is behind the page now; null if it can't be drawn
 * (then the live page shows). (herobg.js only in the launcher's window: the
 * in-game menu's page has no background, and this module is in it too.)
 */
async function homePicture(w, hh) {
  if (!document.getElementById('hero-bg')) return null;
  const { heroBg } = await import('./herobg.js');
  let ok = false;
  const c = layer(w, hh, (ctx) => (ok = heroBg.snapshot(ctx, w, hh)));
  return ok ? c : null;
}

/** A game's launch background framed as .launch-bg is (the screen and 1 % more, cover, 30 % down); black without one. */
async function artPicture(game, w, hh) {
  const img = await loadImage(artUrl(game, 'hero'));
  return layer(w, hh, (ctx) => {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, hh);
    if (img) drawCover(ctx, img, { x: -0.01 * w, y: -0.01 * hh, w: 1.02 * w, h: 1.02 * hh }, 0.5, 0.3);
  });
}

/** The game's captured screen, full screen (cover). */
async function framePicture(src, w, hh) {
  const img = await loadImage(src);
  if (!img) return null;
  return layer(w, hh, (ctx) => {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, hh);
    drawCover(ctx, img, { x: 0, y: 0, w, h: hh });
  });
}

/** The launch screen as it ends (.arrive-overlay: the art dimmed, the shade, the logo or name), at w x hh. */
async function launchEndPicture(game, w, hh) {
  const [img, logo] = await Promise.all([loadImage(artUrl(game, 'hero')), loadImage(artUrl(game, 'logo'))]);
  const rem = (parseFloat(getComputedStyle(document.documentElement).fontSize) || 10) * (w / window.innerWidth);
  return layer(w, hh, (ctx) => {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, hh);
    if (img) {
      ctx.save();
      ctx.filter = 'brightness(0.55)';
      const bw = 1.02 * 1.012 * w;
      const bh = 1.02 * 1.012 * hh;
      drawCover(ctx, img, { x: (w - bw) / 2, y: (hh - bh) / 2, w: bw, h: bh }, 0.5, 0.3);
      ctx.restore();
    }
    // .launch-shade: radial-gradient(80% 80% at 50% 50%, rgba(0, 0, 0, 0.1), rgba(0, 0, 0, 0.85)).
    ctx.save();
    ctx.translate(w / 2, hh / 2);
    ctx.scale(0.8 * w, 0.8 * hh);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, 'rgba(0, 0, 0, 0.1)');
    g.addColorStop(1, 'rgba(0, 0, 0, 0.85)');
    ctx.fillStyle = g;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
    ctx.shadowOffsetY = rem;
    ctx.shadowBlur = 3 * rem;
    if (logo) {
      // .launch-logo: its own size, no more than 70 x 30 rem.
      const k = Math.min(w / window.innerWidth, (70 * rem) / logo.naturalWidth, (30 * rem) / logo.naturalHeight);
      const lw = logo.naturalWidth * k;
      const lh = logo.naturalHeight * k;
      ctx.drawImage(logo, (w - lw) / 2, (hh - lh) / 2, lw, lh);
    } else {
      ctx.shadowColor = 'transparent';
      ctx.fillStyle = '#fff';
      ctx.font = `600 ${7 * rem}px ${getComputedStyle(document.body).fontFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(game.name, w / 2, hh / 2, 120 * rem);
    }
    ctx.restore();
  });
}

/**
 * Bring a running game back to the front. from: what was pressed (Continue):
 * the launch wave spreads out of it first, as starting a game does, and
 * stays until the launcher is behind the game.
 */
export async function continueGame(game, { from = null } = {}) {
  if (!game || continuing || launching) return;
  continuing = true;
  let relaunch = false;
  sfx.select();
  let wave = null;
  let rip = null;
  const app = document.getElementById('app');
  try {
    if (from && !reduced()) {
      // The game's own screen as it is now (its window, captured) is what waves
      // in, as on a PS5; its launch art if there's no picture of it.
      const frame = api.gameFrame ? await Promise.race([api.gameFrame(game.id).catch(() => null), sleep(800).then(() => null)]) : null;
      // The PS5's ripple: Home's background giving way to the game's screen.
      rip = await bgRipple(async (w, hh) => {
        const old = homePicture(w, hh);
        return [await old, (frame && (await framePicture(frame, w, hh))) || (await artPicture(game, w, hh))];
      });
      if (rip) {
        const el = h('div', { class: 'overlay launch-overlay resume ripple' }, ...(frame ? [] : launchArt(game, null, { bg: false })));
        app.classList.add('launching');
        wave = mountOverlay(el, () => true, { closeDelay: 700 });
        rip.play({ origin: rippleOrigin(from, rip.canvas.getBoundingClientRect()), degree: DEGREE.normal, kind: 'game' });
        // The game comes in front once the ripple has all but landed (98 % of
        // the way, 70 % of its time): it looks the same, so the change can't be seen.
        await sleep(0.7 * rippleDuration(DEGREE.normal, 'game') * rippleSpeed());
      } else {
        if (frame) {
          const img = new Image();
          img.src = frame;
          await img.decode().catch(() => {});
        }
        const art = frame ? [h('div', { class: 'launch-frame', style: { backgroundImage: `url("${frame}")` } })] : launchArt(game);
        const el = h('div', { class: 'overlay launch-overlay resume' }, ...art);
        wavePoint(el, from);
        app.classList.add('launching');
        wave = mountOverlay(el, () => true, { closeDelay: 700 });
        // With the game's picture the wave plays out (0.667 s) before the game
        // comes in front: it looks the same, so the change can't be seen.
        await sleep(frame ? 700 : 450);
      }
    }
    let ok = false;
    try {
      const r = await api.continueGame(game.id);
      if (state.info.platform === 'linux' && r?.exited) {
        await refreshRunning();
        relaunch = !state.running.has(game.id);
      }
      ok = !!(r?.continued || r?.pending || relaunch);
    } catch {}
    if (!ok) pushNotification({ error: true, title: game.name, body: "Can't switch to the game window.", icon: 'info', kind: 'game', gameId: game.id });
    if (wave) {
      // Gone once the game is in front (the launcher minimizes 0.3 s after).
      await sleep(ok && !relaunch ? 900 : 0);
    }
  } finally {
    if (wave) {
      app.classList.remove('launching');
      wave.close();
      rippleOut(rip, 700);
    }
    continuing = false;
  }
  // Route stale Continue requests through the regular launch checks.
  if (relaunch) return launchGame(game, { from });
}

let arrival = 0;
/**
 * Back on Home from a game. From its quick menu's Home (the game still
 * running, `from` = where that button is): the game's picture (`frame`, else
 * its art) over everything, and a wave out of the button brings Home through
 * it. Otherwise, with the game running: its art draws back into its tile
 * (`to`), the launch wave run backwards (the PS5's RippleBack). The game
 * closed: the screen comes up out of black (the PS5's FadeToBlack, reversed).
 * With WebGL2 the game's picture goes in the PS5's ripple (CustomImageRipple,
 * Normal: 633 ms; RippleBack is the same ripple natively), out of the button
 * or the tile; the CSS overlay is then only its cover until it's ready.
 */
export function arriveFromGame(game, { closed = false, to = null, from = null, frame = null, wait = null, under = false, fromGuide = false } = {}) {
  const app = document.getElementById('app');
  // A fast Guide hold can beat Continue's delayed cleanup, especially
  // when the launcher was minimized in the middle of its outgoing wave.
  const token = ++arrival;
  app.classList.remove('launching', 'arriving', 'arrive-hold');
  document.querySelectorAll('.launch-overlay.closing, .bg-ripple, .arrive-overlay').forEach((el) => el.remove());
  // The direct Guide fade already covers us. Draw the final layout now
  // instead of holding the titles invisible for a second fade.
  if (reduced() || (under && fromGuide)) return;
  if (under) return arriveUnder(app, wait, token);
  const gone = closed || !game;
  const out = !gone && !!from;
  const ripple = !gone && rippleSupported();
  // From the in-game menu: the game's own picture (its window, captured as
  // the menu went), else its launch art.
  const art = gone ? [] : frame ? [h('div', { class: 'arrive-frame', style: { backgroundImage: `url("${frame}")` } })] : launchArt(game);
  const el = h('div', { class: `arrive-overlay${gone ? ' closed' : ''}${out ? ' out' : ''}${wait || ripple ? ' hold' : ''}`, 'aria-hidden': 'true' }, ...art);
  if (out) {
    // A wave out of the button pressed in the in-game menu (`from`: fractions of the screen).
    el.style.setProperty('--lx', `${from.x * window.innerWidth}px`);
    el.style.setProperty('--ly', `${from.y * window.innerHeight}px`);
  } else wavePoint(el, to);
  document.getElementById('overlays').append(el);
  void app.offsetWidth;
  app.classList.add('arriving');
  app.classList.toggle('arrive-hold', !!wait || ripple);
  const done = () => {
    el.remove();
    if (token === arrival) app.classList.remove('arriving', 'arrive-hold');
  };
  el.addEventListener('animationend', (e) => e.target === el && done());
  // Held still until `wait` (the in-game menu is still over us), then off.
  const go = () => {
    if (token !== arrival) return;
    el.classList.remove('hold');
    app.classList.remove('arrive-hold');
    // (Never stuck, should the animation not run in a hidden window.)
    setTimeout(done, 2000);
  };
  if (!ripple) {
    if (wait) Promise.resolve(wait).then(go, go);
    else go();
    return;
  }
  // The ripple: the game's picture (as the cover shows it) over everything,
  // transparent where it has gone (the page behind).
  const made = bgRipple(async (w, hh) => [(frame && (await framePicture(frame, w, hh))) || (await launchEndPicture(game, w, hh)), null], { under: false });
  const ready = Promise.resolve(wait).catch(() => {});
  made.then(async (r) => {
    await ready;
    if (token !== arrival) return rippleOut(r);
    if (!r) return go();
    // Drawn as the cover is, then the cover goes (in the same frame).
    r.draw(0);
    el.remove();
    app.classList.remove('arrive-hold');
    let over = false;
    const end = () => {
      if (over) return;
      over = true;
      clearTimeout(safety);
      rippleOut(r);
      done();
    };
    // (Never stuck, should frames not come in a hidden window.)
    const safety = setTimeout(end, 2500);
    r.play({ origin: out ? [from.x, from.y] : rippleOrigin(to, r.canvas.getBoundingClientRect()), degree: DEGREE.normal, kind: 'image' }).then(end);
  });
}

/**
 * The in-game menu's window plays the wave itself (a hole out of its picture
 * of the game): the page only comes in behind it as it would under ours.
 */
function arriveUnder(app, wait, token) {
  void app.offsetWidth;
  app.classList.add('arriving', 'arrive-hold');
  const go = () => {
    if (token !== arrival) return;
    app.classList.remove('arrive-hold');
    setTimeout(() => {
      if (token === arrival) app.classList.remove('arriving');
    }, 700);
  };
  Promise.resolve(wait).then(go, go);
}

const CLOSING_MIN_MS = 1690;
const CLOSING_HERO_LEAD_MS = 70;
const CLOSING_RETURN_MS = 440;
const CLOSING_RING_DELAY_MS = 287;
const CLOSING_RING_IN_MS = 220;
const CLOSING_HERO_RESTORE_MS = 940;
const CLOSING_APP_CLASSES = [
  'closing-out',
  'closing-in',
  'closing-hero-dark',
  'closing-hero-restore',
  'closing-ring-hide',
  'closing-ring-in',
];
let closingScreen = null;
let closingReturnTimers = [];

function clearClosingReturn() {
  for (const id of closingReturnTimers) clearTimeout(id);
  closingReturnTimers = [];
}

function resetClosingAppClasses() {
  clearClosingReturn();
  const app = document.getElementById('app');
  if (!app) return;
  for (const c of CLOSING_APP_CLASSES) app.classList.remove(c);
}

function heroObjectPosition(game, isHero) {
  if (!isHero) return '50% 50%';
  const framing = game?.heroFraming || 'auto';
  const x = framing === 'auto' ? '32%' : framing === 'right' ? '10%' : framing === 'left' ? '90%' : '50%';
  return `${x} 30%`;
}

function canReuseLiveHero(id, game) {
  const hero = artUrl(game, 'hero');
  if (!hero) return false;
  const heroBgEl = document.getElementById('hero-bg');
  if (!heroBgEl || !heroBgEl.classList?.contains?.('has-image')) return false;
  if (heroBgEl.dataset?.heroUrl && heroBgEl.dataset.heroUrl !== hero) return false;
  const homeEl = document.querySelector('.home-view.active');
  if (!homeEl) return false;
  const sel = homeEl.querySelector('.tile.sel');
  return !!sel && sel.dataset?.gameId === id;
}

function startHeroRestore(screen) {
  if (screen.heroRestored || !screen.liveHero) return;
  screen.heroRestored = true;
  const app = document.getElementById('app');
  if (!app) return;
  app.classList.remove('closing-hero-dark');
  app.classList.add('closing-hero-restore');
  closingReturnTimers.push(setTimeout(() => {
    app.classList.remove('closing-hero-restore');
  }, CLOSING_HERO_RESTORE_MS));
}

function startClosingReturn(screen) {
  const app = document.getElementById('app');
  if (!app) return;
  app.classList.remove('closing-out');
  app.classList.add('closing-in');
  startHeroRestore(screen);
  if (reduced()) {
    app.classList.remove('closing-ring-hide', 'closing-ring-in');
    closingReturnTimers.push(setTimeout(() => {
      app.classList.remove('closing-in', 'closing-hero-dark', 'closing-hero-restore');
    }, 40));
    return;
  }
  closingReturnTimers.push(setTimeout(() => {
    app.classList.remove('closing-ring-hide');
    app.classList.add('closing-ring-in');
    closingReturnTimers.push(setTimeout(() => {
      app.classList.remove('closing-ring-in');
    }, CLOSING_RING_IN_MS));
  }, CLOSING_RING_DELAY_MS));
  closingReturnTimers.push(setTimeout(() => {
    app.classList.remove('closing-in');
  }, CLOSING_RETURN_MS));
}

export function isClosingScreen() {
  return !!closingScreen;
}

export function updateClosingScreen({ id, active }) {
  if (!active) {
    const screen = closingScreen;
    if (screen && screen.id === id && !screen.timer) {
      const wait = Math.max(0, screen.until - performance.now());
      if (screen.liveHero) {
        const heroWait = Math.max(0, wait - CLOSING_HERO_LEAD_MS);
        screen.brightTimer = setTimeout(() => startHeroRestore(screen), heroWait);
      }
      screen.timer = setTimeout(() => screen.ctl.close(), wait);
    }
    return;
  }
  if (closingScreen && closingScreen.id === id && !closingScreen.timer) return;
  if (closingScreen) {
    closingScreen.replaced = true;
    closingScreen.ctl.close();
  }
  resetClosingAppClasses();
  const game = findGame(id);
  const hero = artUrl(game, 'hero');
  const liveHero = canReuseLiveHero(id, game);
  const art = liveHero ? null : hero || artUrl(game, 'banner') || artUrl(game, 'grid') || artUrl(game, 'capsule');
  const el = h(
    'div',
    {
      class: `overlay game-closing${liveHero ? ' live-hero' : ''}`,
      role: 'status',
      'aria-live': 'polite',
    },
    art && h('img', {
      class: 'game-closing-bg',
      src: art,
      alt: '',
      style: { objectPosition: heroObjectPosition(game, !!hero) },
      onerror: (e) => e.target.remove(),
    }),
    h('span', { class: 'game-closing-text', text: t('Closing this game or app...') }),
    h('div', { class: 'game-closing-bar', 'aria-hidden': 'true' })
  );
  const app = document.getElementById('app');
  if (app) {
    app.classList.add('closing-out', 'closing-ring-hide');
    if (liveHero) app.classList.add('closing-hero-dark');
  }
  const screen = { id, liveHero, until: performance.now() + CLOSING_MIN_MS };
  screen.ctl = mountOverlay(el, () => true, {
    closeDelay: 500,
    onClose() {
      clearTimeout(screen.timer);
      clearTimeout(screen.brightTimer);
      if (closingScreen === screen) closingScreen = null;
      if (!screen.replaced) startClosingReturn(screen);
    },
  });
  closingScreen = screen;
}

const closing = new Set();
/** Resolves true once the game has closed. */
export async function closeRunningGame(game) {
  if (!game || closing.has(game.id)) return false;
  closing.add(game.id);
  try {
    const delayed = state.info.platform === 'linux' && setTimeout(() => pushNotification({title:game.name,body:t('Closing game…'),icon:'gamepad'}), 1500);
    try { await api.closeGame(game.id); }
    finally { clearTimeout(delayed); }
    await refreshRunning();
    return !state.running.has(game.id);
  } catch {
    return false;
  } finally { closing.delete(game.id); }
}

/**
 * Dismiss Starting when the game shows or exits. The host can keep watching
 * for a delayed handoff without blocking the UI for its whole grace period.
 */
function watchGameShown(id) {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  // The main process decides (it ignores anti-cheat splash windows), so
  // losing focus to a splash doesn't end the Starting… screen.
  const offStarted = api.on('game:started', (e) => e && e.id === id && done());
  let exitTimer;
  const offExit = on('game-exited', (e) => {
    if (e.id !== id) return;
    clearTimeout(exitTimer);
    // Allow two startup polls (450 ms each) for a replacement process.
    exitTimer = setTimeout(() => {
      if (!state.running.has(id)) done();
    }, 1000);
  });
  function done() {
    clearTimeout(exitTimer);
    offExit();
    offStarted();
    resolve();
  }
  return { promise, cancel: done };
}

/**
 * Start a game. from: the element it was started from (its cover, the Play
 * Game button…): the launch screen fades in out of it.
 */
export async function launchGame(game, { from = null } = {}) {
  if (!game || launching || continuing || closing.size) return;
  if (!isInstalled(game)) return startInstall(game);
  if (state.running.has(game.id)) return continueGame(game, { from });
  // Turning multitasking off never silently closes a running session.
  const multiple = state.info.platform !== 'linux' && state.settings.allowMultipleGames;
  const others = multiple ? [] : [...state.running].map((id) => findGame(id)).filter(Boolean);
  for (const other of others) {
    if (!state.running.has(other.id)) continue;
    const ok = await confirmDialog({
      title: t('Close {name}?', { name: other.name }),
      // (The PS5's words when another streaming game is running.)
      message: `${t('You’re already playing {name}. Do you want to close it and start {game}?', { name: other.name, game: game.name })}
${t('You’ll lose any unsaved progress.')}`,
      confirmLabel: 'Close and Start',
      cancelLabel: 'Cancel',
      danger: true,
    });
    if (!ok) return;
    const closed = await closeRunningGame(other);
    if (!closed) {
      pushNotification({ error: true, title: other.name, body: "The game didn't close, so the new one wasn't started.", icon: 'info', kind: 'game', gameId: other.id });
      return;
    }
  }
  launching = true;
  sfx.launch();
  themeHold(true);
  const app = document.getElementById('app');
  // The PS5's ripple draws the game's picture (under the page, which fades
  // above it), then its slow zoom; this overlay only adds the shade, the logo
  // and "Starting…". Without WebGL2, the CSS wave and art.
  const ripple = !reduced() && rippleSupported();
  const status = h('div', { class: 'launch-status' }, h('div', { class: 'spinner' }), h('span', { text: t('Starting…') }));
  const el = h('div', { class: `overlay launch-overlay${ripple ? ' ripple' : ''}` }, ...launchArt(game, status, { bg: !ripple }));
  wavePoint(el, from);
  let rip = null;
  let ended = false;
  if (ripple) {
    const origin = rippleOrigin(from, app.getBoundingClientRect());
    bgRipple(async (w, hh) => {
      // (Home's picture taken as it is now, while the game's loads.)
      const old = homePicture(w, hh);
      return [await old, await artPicture(game, w, hh)];
    }).then((r) => {
      if (!r) {
        // (No WebGL after all: the CSS wave, from here.)
        el.prepend(launchArt(game, null)[0]);
        el.classList.remove('ripple');
        return;
      }
      if (ended) return rippleOut(r);
      rip = r;
      r.canvas.classList.add('launch');
      r.play({ origin, degree: DEGREE.normal, kind: 'game', splash: true });
    });
  }
  app.classList.add('launching');
  // The launch screen stays up until the game's window is on screen (the
  // launcher then minimizes behind it). Back dismisses it early.
  let dismiss = null;
  const dismissed = new Promise((r) => (dismiss = r));
  const ctl = mountOverlay(
    el,
    (action) => {
      if (action === 'back') dismiss();
      return true;
    },
    { closeDelay: 700, onClose: () => dismiss() }
  );
  const shown = watchGameShown(game.id);
  let timeout;
  try {
    await sleep(650);
    const result = await api.launch(game.id);
    // The monitor can find an already-running game during the ripple. In
    // that case the host switches to it and never sends game:started.
    if (result && typeof result.continued === 'boolean') {
      if (!result.continued) throw new Error(t("Can't switch to the game window."));
      return;
    }
    const expired = new Promise((resolve) => {
      timeout = setTimeout(() => resolve('timeout'), 120000);
    });
    const how = await Promise.race([shown.promise.then(() => 'shown'), dismissed.then(() => 'back'), expired]);
    if (how !== 'shown') api.launchCancel().catch(() => {});
  } catch (err) {
    sfx.error();
    pushNotification({ error: true, title: t("Can't start {name}", { name: game.name }), body: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), icon: 'info', kind: 'game', template: 'A', gameId: game.id });
  } finally {
    clearTimeout(timeout);
    shown.cancel();
    app.classList.remove('launching');
    ctl.close();
    // (A ripple still running ends at twice the speed as it fades: EndTransition.)
    ended = true;
    rippleOut(rip, 700);
    launching = false;
    themeHold(false);
  }
}

async function changeArtwork(game, anchor) {
  const custom = (kind) => async () => {
    const file = await pickImage('Choose an Image', 'art');
    if (!file) return;
    const g = await api.customArt(game.id, kind, file);
    if (g) pushNotification({ title: 'Artwork updated', body: game.name, icon: 'image', gameId: game.id, silent: false });
  };
  await optionsMenu({
    title: 'Change Artwork',
    anchor,
    items: [
      ...(state.settings.sgdbKey?.trim() || state.info?.sgdb ? [{ label: 'Choose from SteamGridDB…', icon: 'image', run: () => steamGridDBPicker(game) }] : []),
      {
        label: 'Find on Steam…',
        icon: 'search',
        run: async () => {
          const appid = await matchDialog(game);
          if (!appid) return;
          pushNotification({ title: 'Updating artwork', body: game.name, icon: 'refresh', silent: true });
          await api.setMatch(game.id, appid === 'none' ? null : appid);
        },
      },
      { label: 'Refresh Artwork', icon: 'refresh', run: () => api.refreshArt(game.id) },
      { label: 'Custom Tile Image…', icon: 'image', run: custom('grid') },
      { label: 'Custom Background…', icon: 'image', run: custom('hero') },
      { label: 'Wide Background Framing', icon: 'image', submenu: true, run: async () => {
        const choices = [['auto', 'Automatic'], ['center', 'Center'], ['right', 'Move Subject Right'], ['left', 'Move Subject Left']];
        const selected = game.heroFraming || 'auto';
        const choice = await optionsMenu({ title: 'Wide Background Framing', anchor,
          index: Math.max(0, choices.findIndex(([value]) => value === selected)),
          items: choices.map(([value, label]) => ({ value, label, checked: value === selected })) });
        if (choice && choice.value !== selected) {
          await api.updateGame(game.id, { heroFraming: choice.value });
          game.heroFraming = choice.value;
        }
      } },
      { label: 'Custom Logo…', icon: 'image', run: custom('logo') },
    ],
  });
}

/** Options › Theme Music, in a few words: what plays for this game. */
function themeMusicLabel(game) {
  if (state.settings.themeMusic !== true) return 'Off in Settings';
  const m = game.themeMusic;
  if (!m) return 'Automatic';
  if (m.mode === 'off') return 'Off';
  if (m.mode === 'file') return m.path.split(/[\\/]/).pop();
  return m.title || 'Chosen Track';
}

/** Options › Theme Music: found automatically, a chosen video, a file of one's own, or none. */
async function chooseThemeMusic(game, anchor) {
  const id = game.id;
  const m = game.themeMusic;
  const mode = m ? m.mode : 'auto';
  const youtube = state.settings.themeMusic === true; // yt-dlp is there
  const choice = await optionsMenu({
    title: 'Theme Music',
    anchor,
    items: [
      { value: 'auto', label: 'Automatic', hint: 'Its theme, found on YouTube', checked: mode === 'auto' },
      { value: 'track', label: 'Choose from YouTube…', hint: !youtube ? 'Turn on Game Theme Music in Settings' : mode === 'track' ? m.title : undefined, disabled: !youtube, checked: mode === 'track' },
      { value: 'file', label: 'Your Own File…', hint: mode === 'file' ? themeMusicLabel(game) : undefined, checked: mode === 'file' },
      { value: 'off', label: 'Off for This Game', checked: mode === 'off' },
    ],
  });
  if (!choice) return;
  let pick = null;
  if (choice.value === 'track') {
    const tr = await themeTrackDialog(game);
    if (!tr) return;
    pick = { mode: 'track', source: 'youtube', id: tr.id, title: tr.title, channel: tr.channel };
  } else if (choice.value === 'file') {
    const file = await pickAudio('Choose Theme Music');
    if (!file) return;
    pick = { mode: 'file', path: file };
  } else if (choice.value === 'off') pick = { mode: 'off' };
  await api.updateGame(id, { themeMusic: pick });
  const g = findGame(id);
  if (g) g.themeMusic = pick || undefined;
  themeChanged(id);
}

/**
 * Show the options menu for a game ("…" / the Options button). Its theme
 * music pauses while the menu (or anything opened from it) is up.
 * extra: additional items prepended to the menu.
 */
export async function gameOptions(game, anchor, opts) {
  if (!game) return;
  themePause(true);
  try {
    return await gameOptionsMenu(game, anchor, opts);
  } finally {
    themePause(false);
  }
}

async function gameOptionsMenu(game, anchor, { extra = [] } = {}) {
  const id = game.id;
  const running = state.running.has(id);
  const dl = downloadFor(game);
  if (!isInstalled(game)) return notInstalledOptions(game, anchor, dl);
  // As the PS5's: Close Game first while it runs; no Play (the tile's own button).
  const items = [
    ...extra,
    running ? { label: 'Close Game', icon: 'close', danger: true, run: () => closeRunningGame(findGame(id) || game) } : null,
    dl && (dl.status === 'available' || dl.status === 'error' || dl.status === 'paused')
      ? { label: dl.status === 'paused' ? 'Resume Update' : 'Update', icon: 'download', run: () => startUpdate(findGame(id) || game) }
      : null,
    { label: 'Add to Collection', icon: 'folder', submenu: true, run: () => pickGameCollection(game, anchor) },
    {
      label: game.favorite ? 'Remove from Favorites' : 'Add to Favorites',
      icon: game.favorite ? 'starFill' : 'star',
      run: () => api.updateGame(id, { favorite: !game.favorite }),
    },
    {
      label: game.pinnedHome ? 'Unpin from Home' : 'Keep in Home',
      icon: 'pin',
      run: async () => {
        if (!game.pinnedHome) {
          const pinnedCount = state.games.filter((x) => x.pinnedHome).length;
          if (pinnedCount >= 5) {
            pushNotification({ title: t('Keep in Home'), body: t('You can keep up to 5 games on Home.'), icon: 'pin' });
            return;
          }
        }
        await api.updateGame(id, { pinnedHome: !game.pinnedHome });
      },
    },
    { label: 'Change Artwork', icon: 'image', submenu: true, run: () => changeArtwork(game, anchor) },
    { label: 'Theme Music', icon: 'music', hint: themeMusicLabel(game), submenu: true, run: () => chooseThemeMusic(game, anchor) },
  ];
  const PAUSE_MODES = [
    { value: 'auto', label: 'Automatic', hint: 'Only while the game is offline' },
    { value: 'always', label: 'Always' },
    { value: 'never', label: 'Never' },
  ];
  const pauseMode = game.pauseMode || 'auto';
  if (state.info.platform !== 'linux') items.push({
    label: 'Pause in Menus',
    icon: 'pause',
    hint: (PAUSE_MODES.find((m) => m.value === pauseMode) || PAUSE_MODES[0]).label,
    submenu: true,
    run: async () => {
      const choice = await optionsMenu({
        title: 'Pause While Menus Are Open',
        anchor,
        items: PAUSE_MODES.map((m) => ({ ...m, checked: m.value === pauseMode })),
      });
      if (choice) await api.updateGame(id, { pauseMode: choice.value });
    },
  });
  // Controller passthrough: single-player games that use the DualSense's own
  // features (HD haptics, adaptive triggers) can get the real controller and
  // are paused while a menu is open instead. With the virtual one, each game
  // can have its own kind of controller (an Xbox one for a game that only
  // knows Xbox buttons, say).
  if (state.info.platform === 'linux' ? state.settings.linuxVirtualController : state.settings.controllerPassthrough) {
    items.push({ label: 'Controller', icon: 'gamepad', submenu: true, run: () => pickControllerMode(game, anchor) });
  }
  // Store games can start through their store (kept hidden) or straight from
  // their own executable, without the store client.
  const STORES = { steam: 'Steam', epic: 'Epic Games', ubisoft: 'Ubisoft Connect', gog: 'GOG Galaxy' };
  const canDirect = !!(game.direct && game.direct.target) || (game.source === 'steam' && !!game.installDir);
  if (state.info.platform !== 'linux' && STORES[game.source] && canDirect) {
    const store = STORES[game.source];
    const LAUNCH_MODES = [
      { value: 'auto', label: 'Automatic', hint: t(state.settings.preferDirect && game.directSafe ? 'Directly' : 'Through {store}', { store }) },
      { value: 'direct', label: 'Directly', hint: t('Without {store}', { store }) },
      { value: 'store', label: t('Through {store}', { store }) },
    ];
    const launchMode = game.launchMode || 'auto';
    items.push({
      label: 'Launch Method',
      icon: 'play',
      hint: (LAUNCH_MODES.find((m) => m.value === launchMode) || LAUNCH_MODES[0]).label,
      submenu: true,
      run: async () => {
        const choice = await optionsMenu({
          title: 'Launch Method',
          anchor,
          items: LAUNCH_MODES.map((m) => ({ ...m, checked: m.value === launchMode })),
        });
        if (!choice || choice.value === launchMode) return;
        if (choice.value === 'direct' && game.source !== 'xbox') {
          const ok = await confirmDialog({
            title: 'Start this game directly?',
            message: t(
              game.source === 'ubisoft'
                ? 'The game starts from its own executable. Ubisoft games still need Ubisoft Connect, which they start in the background themselves. Games with anti-cheat (like BattlEye) may refuse to start this way.'
                : game.source === 'gog'
                  ? 'The game starts straight from its own DRM-free executable without opening GOG Galaxy (cloud saves and Galaxy overlay will be skipped).'
                : "The game starts from its own executable without {store}. Online games that need a {store} sign-in may not connect, and some games restart themselves through {store}.",
              { store }
            ),
            confirmLabel: 'Start Directly',
          });
          if (!ok) return;
        }
        await api.updateGame(id, { launchMode: choice.value });
      },
    });
  }
  items.push(
    // Its files, name, where it shows, its start arguments and removing it, in
    // a block of its own at the bottom (where the PS5 has Eject Disc).
    { section: true },
    { label: 'Manage', icon: 'sliders', submenu: true, run: () => manageGame(game, anchor) }
  );
  return optionsMenu({ title: game.name, anchor, wide: true, items: items.filter(Boolean) });
}

function notInstalledOptions(game, anchor, dl) {
  const id = game.id;
  return optionsMenu({
    title: game.name,
    anchor,
    items: [
      dl ? null : { label: 'Download', icon: 'download', run: () => startInstall(findGame(id) || game) },
      { label: 'Add to Collection', icon: 'folder', submenu: true, run: () => pickGameCollection(game, anchor) },
      {
        label: game.favorite ? 'Remove from Favorites' : 'Add to Favorites',
        icon: game.favorite ? 'starFill' : 'star',
        run: () => api.updateGame(id, { favorite: !game.favorite }),
      },
      game.pinnedHome ? { label: 'Unpin from Home', icon: 'pin', run: () => api.updateGame(id, { pinnedHome: false }) } : null,
      { label: 'Change Artwork', icon: 'image', submenu: true, run: () => changeArtwork(game, anchor) },
      // Steam's: the launcher's own Steam Store page; Epic's: its store in the Epic Games Launcher.
      game.source === 'steam' && game.steamAppId ? { label: 'View in Steam Store', icon: 'bag', run: () => emit('open-store', { appid: String(game.steamAppId) }) } : null,
      game.source === 'epic' && game.epicSlug ? { label: 'View in Epic Games Store', icon: 'external', run: () => api.openExternal(`com.epicgames.launcher://store/p/${encodeURIComponent(game.epicSlug)}`) } : null,
      { section: true },
      { label: 'Manage', icon: 'sliders', submenu: true, run: () => manageGame(game, anchor) },
    ].filter(Boolean),
    wide: true,
  });
}

async function manageGame(game, anchor) {
  const id = game.id;
  const installed = isInstalled(game);
  const canDirect = !!(game.direct && game.direct.target) || (game.source === 'steam' && !!game.installDir);
  const hasArgs = installed && game.launch && (game.launch.type === 'exe' || ['steam', 'desktop', 'legendary'].includes(game.launch.type) || canDirect);
  await optionsMenu({
    title: 'Manage',
    anchor,
    items: [
      installed ? { label: 'Open File Location', icon: 'folder', run: () => showGameLocation(findGame(id) || game) } : null,
      {
        label: 'Rename…',
        icon: 'edit',
        run: async () => {
          const name = await textDialog({ title: 'Rename', value: game.name, capitalize: true });
          if (name && name.trim()) await api.updateGame(id, { name: name.trim() });
        },
      },
      {
        label: game.category === 'media' ? 'Move to Games' : 'Move to Media',
        icon: game.category === 'media' ? 'gamepad' : 'music',
        run: () => api.updateGame(id, { category: game.category === 'media' ? 'game' : 'media' }),
      },
      {
        label: game.hidden ? 'Show on Home' : 'Hide from Home',
        icon: game.hidden ? 'eye' : 'eyeOff',
        run: () => api.updateGame(id, { hidden: !game.hidden }),
      },
      hasArgs
        ? {
            label: 'Launch Options…',
            icon: 'play',
            run: async () => {
              const current = game.launch.type === 'exe' ? game.launch.args || '' : game.launchArgs || '';
              const args = await textDialog({ title: 'Launch arguments', value: current, placeholder: '-windowed -novid' });
              if (args !== null) await api.updateGame(id, { launchArgs: args });
            },
          }
        : null,
      state.info.platform !== 'linux' && installed && ['manual', 'folder'].includes(game.source) && game.launch?.type === 'exe' && !state.running.has(id)
        ? { label: 'Move to Another Drive…', icon: 'storage', run: () => moveGameDriveMenu(findGame(id) || game, anchor) }
        : null,
      // Uninstall: the game's files go (Steam's way for Steam games, Legendary for Legendary Epic installs), see Settings › Storage.
      state.info.platform !== 'linux' && installed && offersDelete(game)
        ? { label: game.source === 'epic' ? 'Uninstall' : 'Delete', icon: 'trash', danger: true, run: () => deleteGame(findGame(id) || game) }
        : state.info.platform !== 'linux' && installed && game.source === 'epic'
          ? { label: 'Uninstall in Epic Games Launcher', icon: 'external', run: () => api.downloadsOpenEpic() }
          : null,
      {
        label: 'Remove from Library',
        icon: 'trash',
        danger: true,
        run: async () => {
          const ok = await confirmDialog({
            title: t('Remove {name}?', { name: game.name }),
            message: game.source === 'manual'
              ? 'It will be removed from the launcher. Your game files are not touched. You can add it again manually.'
              : installed
              ? 'It will be removed from the launcher and ignored by future scans. Your game files are not touched.\nYou can bring removed games back in Settings › Library.'
              : 'It will be removed from the launcher and ignored by future scans. You still own it on Steam.\nYou can bring removed games back in Settings › Library.',
            confirmLabel: 'Remove',
            danger: true,
          });
          if (ok) await api.removeGame(id);
        },
      },
    ].filter(Boolean),
  });
}

// Adapted from ByTiku’s v2.1.0 fork (issue #52).
async function pickGameCollection(game, anchor) {
  const cols = getCollections();
  const choice = await optionsMenu({
    title: 'Add to Collection',
    anchor,
    items: [
      ...cols.map((c) => ({
        value: c.id,
        label: c.name,
        checked: Array.isArray(c.gameIds) && c.gameIds.includes(game.id),
      })),
      cols.length ? { section: true } : null,
      { value: '__new__', label: 'Create Collection…', icon: 'plus' },
      cols.length ? { value: '__manage__', label: 'Manage Collections…', icon: 'sliders' } : null,
    ].filter(Boolean),
  });
  if (!choice) return;
  if (choice.value === '__manage__') {
    const pick = await optionsMenu({ title: 'Manage Collections', anchor, items: cols.map((c) => ({ value: c.id, label: c.name })) });
    if (!pick) return;
    const col = cols.find((c) => c.id === pick.value);
    if (!col) return;
    const act = await optionsMenu({
      title: col.name,
      anchor,
      items: [
        { value: 'rename', label: 'Rename Collection', icon: 'edit' },
        { value: 'delete', label: 'Delete Collection', icon: 'trash', danger: true },
      ],
    });
    if (act && act.value === 'rename') {
      const nm = await textDialog({ title: 'Rename Collection', value: col.name, capitalize: true });
      if (nm && nm.trim()) renameCollection(col.id, nm);
    } else if (act && act.value === 'delete') {
      const ok = await optionsMenu({ title: t('Delete {name}?', { name: col.name }), anchor, items: [{ value: 'yes', label: 'Delete', icon: 'trash', danger: true }, { value: 'no', label: 'Cancel' }] });
      if (ok && ok.value === 'yes') deleteCollection(col.id);
    }
    return;
  }
  if (choice.value === '__new__') {
    const name = await textDialog({ title: 'Create Collection', placeholder: t('Collection name'), capitalize: true });
    if (name && name.trim()) {
      const col = createCollection(name);
      if (col) toggleGameInCollection(col.id, game.id);
    }
    return;
  }
  toggleGameInCollection(choice.value, game.id);
}

export function isRunning(game) {
  return state.running.has(game.id);
}

const CONTROLLER_MODES = [
  { value: 'virtual', label: 'Virtual Controller', hint: 'Ignores presses in menus' },
  { value: 'real', label: 'Real Controller', hint: 'The game uses it directly' },
];

/** What the virtual controller is shown to games as (Settings › Controllers sets the default). */
export const PAD_EMULATION = [
  { value: 'dualsense', label: 'DualSense', hint: 'Touchpad, motion, PlayStation buttons' },
  { value: 'dualshock4', label: 'DualShock 4', hint: 'For games that only know PS4 controllers' },
  { value: 'xbox360', label: 'Xbox Controller', hint: 'Xbox buttons; no touchpad or motion' },
];

export function emulationName(value) {
  return (PAD_EMULATION.find((m) => m.value === value) || PAD_EMULATION[0]).label;
}

export function controllerModeLabel(game) {
  return (CONTROLLER_MODES.find((m) => m.value === (game.controllerMode || 'virtual')) || CONTROLLER_MODES[0]).label;
}

/** The game's own emulated controller, or "Default (…)" when it follows the setting. */
export function padEmulationLabel(game) {
  if (state.info.platform === 'linux') {
    const model = linuxPadModels.find(m => m.value === linuxGameMode(game));
    return model ? t(model.label) : t('Default ({name})', { name: t(linuxDefaultModel(state.settings).label) });
  }
  const own = game.padEmulation && game.padEmulation !== 'default' ? game.padEmulation : null;
  return own ? emulationName(own) : t('Default ({name})', { name: t(emulationName(state.settings.passthroughEmulation)) });
}

/**
 * Controller for this game: the real one, or the virtual one, whose kind
 * (DualSense, DualShock 4, Xbox, or the default) is chosen in a menu beside it.
 */
export async function pickControllerMode(game, anchor) {
  if (state.info.platform === 'linux') {
    const current = linuxGameMode(game);
    const modes = [
      { value: 'default', label: t('Default ({name})', { name: t(linuxDefaultModel(state.settings).label) }) },
      ...linuxPadModels, CONTROLLER_MODES.find(m => m.value === 'real'),
    ];
    const selected = await optionsMenu({
      title: 'Controller on Next Launch', anchor,
      index: modes.findIndex(m => m.value === current),
      items: modes.map(m => ({ ...m, checked: m.value === current })),
    });
    const change = linuxGamePatch(game, selected?.value);
    if (change) {
      await api.updateGame(game.id, change);
      Object.assign(game, change);
    }
    return;
  }
  const cur = game.controllerMode || 'virtual';
  const choice = await optionsMenu({
    title: 'Controller for This Game',
    anchor,
    index: Math.max(0, CONTROLLER_MODES.findIndex((m) => m.value === cur)),
    items: CONTROLLER_MODES.map((m) =>
      m.value === 'virtual'
        ? { ...m, checked: cur === 'virtual', submenu: true, run: () => pickPadEmulation(game, anchor, { virtual: true }) }
        : { ...m, checked: m.value === cur }
    ),
  });
  if (!choice || choice.value === cur || choice.value !== 'real') return;
  await api.updateGame(game.id, { controllerMode: choice.value });
  game.controllerMode = choice.value;
}

/** virtual: chosen from Controller › Virtual Controller, so the virtual one is the game's controller now too. */
export async function pickPadEmulation(game, anchor, { virtual = false } = {}) {
  const cur = game.padEmulation && game.padEmulation !== 'default' ? game.padEmulation : 'default';
  const items = [
    { value: 'default', label: t('Default ({name})', { name: t(emulationName(state.settings.passthroughEmulation)) }), hint: 'Settings › Controllers' },
    ...PAD_EMULATION,
  ];
  const choice = await optionsMenu({
    title: 'Emulated Controller',
    anchor,
    index: Math.max(0, items.findIndex((m) => m.value === cur)),
    items: items.map((m) => ({ ...m, checked: m.value === cur })),
  });
  if (!choice) return;
  const change = {};
  if (choice.value !== cur) change.padEmulation = choice.value;
  if (virtual && game.controllerMode === 'real') change.controllerMode = 'virtual';
  if (!Object.keys(change).length) return;
  Object.assign(game, change);
  await api.updateGame(game.id, change);
}


async function moveGameDriveMenu(game, anchor) {
  let info;
  try {
    info = await api.storageInfo();
  } catch {
    info = null;
  }
  const source = info?.games?.find((g) => g.id === game.id);
  if (!source?.root || !source.deletable || source.running) {
    return pushNotification({ title: game.name, body: t('Close the game and make sure it has its own installation folder.'), icon: 'info' });
  }
  const curDrive = source.drive;
  const drives = (info && info.drives ? info.drives : []).filter(
    (d) => d && /^[A-Z]:[\\/]$/i.test(d.root) && d.root.slice(0, 2).toUpperCase() !== curDrive
  );
  if (!drives.length) {
    pushNotification({ title: game.name, body: t('No other drives available.') });
    return;
  }
  const choice = await optionsMenu({
    title: t('Choose destination drive'),
    anchor,
    items: drives.map((d) => ({
      value: d.root,
      label: `${d.root} ${d.label ? `(${d.label})` : ''}`.trim(),
      desc: d.free ? `${fmtBytes(d.free)} free` : '',
      icon: 'storage',
    })),
  });
  if (!choice) return;
  const dest = choice.value + 'Games\\' + source.root.split(/[\\/]/).filter(Boolean).pop();
  const ok = await confirmDialog({
    title: t('Move {name}?', { name: game.name }),
    message: source.root + '\n→ ' + dest + '\n\n' + t('All files in this folder will move. Keep the launcher open until the move finishes.'),
    confirmLabel: 'Move',
    danger: true,
  });
  if (!ok) return;
  pushNotification({ title: game.name, body: t('Moving game…') });
  try {
    const result = await api.moveGameDrive(game.id, choice.value, source.root);
    pushNotification({ title: game.name, body: result.warning || result.path, icon: 'storage' });
  } catch (e) {
    pushNotification({ title: game.name, body: String((e && e.message) || e || 'Move failed') });
  }
}


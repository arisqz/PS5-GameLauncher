// Launching games and the per-game options ("…") menu.

import { h, sleep } from '../util.js';
import { api, on, emit, artUrl, state, findGame, pushNotification, downloadFor, isInstalled } from '../state.js';
import { sfx } from '../sound.js';
import { optionsMenu, confirmDialog, textDialog, matchDialog, themeTrackDialog } from './dialogs.js';
import { mountOverlay } from './overlay.js';
import { startUpdate, startInstall } from './downloads.js';
import { t } from '../i18n.js';
import { deleteGame, offersDelete } from '../views/storage.js';
import { pickImage, pickAudio, showGameLocation, browseFiles } from './filebrowser.js';
import { steamGridDBPicker } from './steamgriddb.js';
import { themeHold, themeChanged, themePause } from '../thememusic.js';
import { trailerChanged, trailerInfo } from '../trailers.js';
import { trimTrailer } from './rev9trim.js';
import { editGameProfile } from '../rev5settings.js';
import { Ripple, DEGREE, rippleSupported, rippleDuration, rippleSpeed, layer, drawCover, loadImage } from './ripple.js';

let launching = false;

const reduced = () => document.body.classList.contains('reduce-motion') || !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
const fastSwitch = () => !reduced() && !state.settings.maxPerformance && state.settings.seamlessSwitch !== false;

// mountOverlay adds .open on frame two; let the opened layer paint before
// handoff. Hidden/clamped WebViews have a short, bounded fallback.
export function waitForHandoffPaint(ms=85){
  return new Promise(resolve=>{
    let pending=0,count=0,complete=false;
    function finish(){if(complete)return;complete=true;clearTimeout(timer);if(pending)cancelAnimationFrame(pending);resolve();}
    function frame(){if(++count>=3){finish();return;}pending=requestAnimationFrame(frame);}
    const timer=setTimeout(finish,ms);
    pending=requestAnimationFrame(frame);
  });
}
let fastArrival=null;
export function revealLauncherSurface(app,{wait=null,cover=null,passive=false}={}){
  fastArrival?.();
  let ended=false,released=false,guard=0,raf=0;
  const cleanup=()=>{
    if(ended)return;ended=true;clearTimeout(guard);if(raf)cancelAnimationFrame(raf);
    cover?.remove();
    if(fastArrival===cleanup){fastArrival=null;app.classList.remove('rev16-arrive','rev16-arrive-open','rev16-arrive-passive');}
  };
  fastArrival=cleanup;
  app.classList.add('rev16-arrive');
  app.classList.toggle('rev16-arrive-passive',passive);
  const release=()=>{
    if(ended||released)return;released=true;
    app.classList.add('rev16-arrive-open');
    cover?.classList.add('rev16-arrival-out');
    clearTimeout(guard);guard=setTimeout(cleanup,420);
  };
  guard=setTimeout(release,500);
  const paint=()=>{if(!ended&&!released)raf=requestAnimationFrame(()=>{if(!ended&&!released)raf=requestAnimationFrame(release);});};
  if(wait)Promise.resolve(wait).then(paint,paint);else paint();
  return cleanup;
}
export function softReturnFromGame(){
  if(!fastSwitch()||launching||fastArrival||document.querySelector('.arrive-overlay,.bg-ripple.over'))return;
  const app=document.getElementById('app');if(app)revealLauncherSurface(app,{passive:true});
}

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
  if (!game || launching) return;
  launching = true;
  sfx.select();
  themeHold(true);
  const app = document.getElementById('app');
  let wave = null;
  try {
    if (fastSwitch()) {
      const el = h('div', { class: 'overlay launch-overlay resume rev5-handoff rev16-switch' }, ...launchArt(game));
      app.classList.add('launching');
      wave = mountOverlay(el, () => true, { closeDelay: 240 });
      // Do not capture a minimized game or compile a shader while switching.
      await waitForHandoffPaint();
    }
    const r = await api.continueGame(game.id);
    if (!r?.continued) pushNotification({ error:true,title:game.name,body:"Can't switch to the game window.",icon:'info',kind:'game',gameId:game.id });
  } catch {
    pushNotification({error:true,title:game.name,body:"Can't switch to the game window.",icon:'info',kind:'game',gameId:game.id});
  } finally {
    app.classList.remove('launching');
    wave?.close(); launching=false;themeHold(false);
  }
}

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
export function arriveFromGame(game, { closed = false, to = null, from = null, frame = null, wait = null, under = false } = {}) {
  if (reduced() || state.settings.seamlessSwitch === false) return;
  const app = document.getElementById('app');
  if(state.settings.maxPerformance)return;
  fastArrival?.();
  if(state.settings.performanceMode!=='quality'){
    const art=closed||!game?[]:frame?[h('div',{class:'arrive-frame',style:{backgroundImage:`url("${frame}")`}})]:launchArt(game);
    const cover=under?null:h('div',{class:'arrive-overlay rev16-arrival-cover','aria-hidden':'true'},...art);
    if(cover)document.getElementById('overlays').append(cover);
    return revealLauncherSurface(app,{wait,cover});
  }
  if (under) return arriveUnder(app, wait);
  const gone = closed || !game;
  const out = !gone && !!from;
  const ripple = !gone && state.settings.performanceMode === "quality" && rippleSupported();
  // From the in-game menu: the game's own picture (its window, captured as
  // the menu went), else its launch art.
  const art = gone ? [] : frame ? [h('div', { class: 'arrive-frame', style: { backgroundImage: `url("${frame}")` } })] : launchArt(game);
  const el = h('div', { class: `arrive-overlay${gone ? ' closed' : ''}${out ? ' out' : ''}${wait || ripple ? ' hold' : ''}${state.settings.performanceMode !== 'quality' ? ' rev5-fast-arrive' : ''}`, 'aria-hidden': 'true' }, ...art);
  if (out) {
    // A wave out of the button pressed in the in-game menu (`from`: fractions of the screen).
    el.style.setProperty('--lx', `${from.x * window.innerWidth}px`);
    el.style.setProperty('--ly', `${from.y * window.innerHeight}px`);
  } else wavePoint(el, to);
  document.getElementById('overlays').append(el);
  app.classList.remove('arriving');
  void app.offsetWidth;
  app.classList.add('arriving');
  app.classList.toggle('arrive-hold', !!wait || ripple);
  const done = () => {
    el.remove();
    if (!document.querySelector('.arrive-overlay, .bg-ripple.over')) app.classList.remove('arriving', 'arrive-hold');
  };
  el.addEventListener('animationend', (e) => e.target === el && done());
  // Held still until `wait` (the in-game menu is still over us), then off.
  const go = () => {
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
function arriveUnder(app, wait) {
  app.classList.remove('arriving');
  void app.offsetWidth;
  app.classList.add('arriving', 'arrive-hold');
  const go = () => {
    app.classList.remove('arrive-hold');
    setTimeout(() => {
      if (!document.querySelector('.arrive-overlay')) app.classList.remove('arriving');
    }, 700);
  };
  Promise.resolve(wait).then(go, go);
}

/** Close a running game (asks first). Resolves true once it has closed. */
export async function closeRunningGame(game, { ask = true } = {}) {
  if (!game) return false;
  if (ask) {
    const ok = await confirmDialog({ title: t('Close {name}?', { name: game.name }), message: 'You’ll lose any unsaved progress.', confirmLabel: 'Close Game', danger: true });
    if (!ok) return false;
  }
  try {
    await api.closeGame(game.id);
  } catch {}
  return !state.running.has(game.id) || !(await api.gamesRunning()).some((r) => r.id === game.id);
}

/**
 * Resolves when the main process reports the game's window is up, or the
 * launcher has been in the background for a while. cancel() stops watching.
 */
function watchGameShown(id) {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  // The main process decides (it ignores anti-cheat splash windows), so
  // losing focus to a splash doesn't end the Starting… screen.
  const offStarted = api.on('game:started', (e) => e && e.id === id && done());
  function done() {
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
  if (!game || launching) return;
  // Owned on Steam but not on this PC: download it instead.
  if (!isInstalled(game)) return startInstall(game);
  if (state.running.has(game.id)) return continueGame(game, { from });
  // Only one game at a time: offer to close the one that is running.
  const other = [...state.running].map((id) => findGame(id)).find(Boolean);
  if (other) {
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
    const closed = await closeRunningGame(other, { ask: false });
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
  const cinematic = (game.customProfile?.cinematicLaunch ?? state.settings.cinematicLaunch) !== false && !reduced() && (game.customProfile?.performanceMode ?? state.settings.performanceMode) !== "performance";
  const compositor = fastSwitch() && (game.customProfile?.performanceMode ?? state.settings.performanceMode) !== 'quality';
  const ripple = !compositor && !cinematic && !reduced() && rippleSupported();
  const status = h('div', { class: 'launch-status' }, h('div', { class: 'spinner' }), h('span', { text: t('Starting…') }));
  const el = h('div', { class: `overlay launch-overlay${ripple ? ' ripple' : ''}${cinematic ? ' rev5-cinematic' : ''}${compositor ? ' rev16-switch' : ''}` }, ...launchArt(game, status, { bg: !ripple }));
  // Where it comes from: the middle of what was pressed (else the screen's).
  if(!compositor)wavePoint(el, from);
  if(cinematic && !compositor && from?.isConnected){const r=from.getBoundingClientRect();const cover=artUrl(game,'grid') || artUrl(game,'hero');if(cover && r.width>4 && r.height>4){
    const img=h('img',{class:'rev5-launch-card',src:cover,alt:''});
    for(const [key,value] of Object.entries({x:r.x+'px',y:r.y+'px',w:r.width+'px',h:r.height+'px',dx:(innerWidth/2-r.x-r.width/2)+'px',dy:(innerHeight/2-r.y-r.height/2)+'px',scale:String(Math.max(innerWidth/r.width,innerHeight/r.height))}))img.style.setProperty('--rev5-card-'+key,value);
    el.append(img);
  }}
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
  let dismiss = null, cancelledBeforeLaunch=false;
  const dismissed = new Promise((r) => (dismiss = r));
  const ctl = mountOverlay(
    el,
    (action) => {
      if (action === 'back') {cancelledBeforeLaunch=true;dismiss();}
      return true;
    },
    { closeDelay: compositor ? 240 : 700 }
  );
  const shown = watchGameShown(game.id);
  try {
    if(!reduced()&&!state.settings.maxPerformance)await waitForHandoffPaint();
    if(cancelledBeforeLaunch)return;
    await api.launch(game.id);
    const how = await Promise.race([shown.promise.then(() => 'shown'), dismissed.then(() => 'back'), sleep(120000).then(() => 'timeout')]);
    if (how !== 'shown') api.launchCancel().catch(() => {});
  } catch (err) {
    sfx.error();
    pushNotification({ error: true, title: t("Can't start {name}", { name: game.name }), body: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), icon: 'info', kind: 'game', template: 'A', gameId: game.id });
  } finally {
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

async function chooseTrailer(game, anchor) {
  const info=trailerInfo(game.id);
  const choice = await optionsMenu({title:'Background Trailer',anchor,items:[
    {value:'auto',label:'Find Automatically',checked:!game.trailer},
    {value:'youtube',label:'YouTube Link…',checked:game.trailer?.mode==='youtube'},
    {value:'file',label:'Choose MP4 or WebM…',checked:game.trailer?.mode==='file'},
    {value:'trim',label:t('Trim Trailer…') + (game.trailerTrim ? ` (${game.trailerTrim.start}s – ${game.trailerTrim.end ?? '∞'}s)` : '')},
    {value:'resetTrim',label:'Reset Trailer Trim',disabled:!game.trailerTrim},
    {value:'redownload',label:t('Download Trailer Again') + (info ? ` (${info.width} × ${info.height})` : ''),disabled:['file','off'].includes(game.trailer?.mode)},
    {value:'off',label:'Off for This Game',checked:game.trailer?.mode==='off'}]});
  if(!choice)return;
  if(['trim','resetTrim','redownload'].includes(choice.value)){
    let patch;
    if(choice.value==='redownload') patch={trailerRevision:Date.now()};
    else if(choice.value==='resetTrim') patch={trailerTrim:null};
    else {
      const trim=await trimTrailer(game,info);if(!trim)return;
      patch={trailerTrim:trim};
    }
    await api.updateGame(game.id,patch); const g=findGame(game.id); if(g)Object.assign(g,patch); trailerChanged();return;
  }
  let pick=null;
  if(choice.value==='youtube'){
    const v=await textDialog({title:'YouTube Link…',placeholder:'https://www.youtube.com/watch?v=…'});if(!v)return;
    let id=v.trim();try{const u=new URL(id);if(u.hostname==='youtu.be')id=u.pathname.slice(1);else if(['youtube.com','www.youtube.com','m.youtube.com'].includes(u.hostname))id=u.searchParams.get('v')||u.pathname.split('/').pop();}catch{}
    if(!/^[A-Za-z0-9_-]{11}$/.test(id)){pushNotification({title:'Background Trailer',body:t('Invalid YouTube link'),icon:'bell'});return;}
    const y=await api.ytdlpState().catch(()=>null);
    if (!y?.installed) {
      if (!(await confirmDialog({title:'Download yt-dlp?',message:'YouTube trailers require yt-dlp. Local video files do not require it.',confirmLabel:'Download'}))) return;
      try { await api.ytdlpInstall(); } catch (err) { pushNotification({title:'Can’t download yt-dlp',body:String(err.message||err),icon:'bell'}); return; }
    }
    pick={mode:'youtube',id};
  } else if(choice.value==='file'){
    const file=await browseFiles({title:'Choose MP4 or WebM…',exts:['mp4','webm'],key:'trailer'});if(!file)return;
    pick={mode:'file',path:Array.isArray(file)?file[0]:file};
  }else if(choice.value==='off')pick={mode:'off'};
  await api.updateGame(game.id,{trailer:pick,trailerTrim:null}); const g=findGame(game.id);if(g){g.trailer=pick;g.trailerTrim=null;}trailerChanged();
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
    // A Steam update waiting (or one that stopped): start it from here too.
    dl && (dl.status === 'available' || dl.status === 'error' || dl.status === 'paused')
      ? { label: dl.status === 'paused' ? 'Resume Update' : 'Update', icon: 'download', run: () => startUpdate(findGame(id) || game) }
      : null,
    {
      label: game.favorite ? 'Remove from Favorites' : 'Add to Favorites',
      icon: game.favorite ? 'starFill' : 'star',
      run: () => api.updateGame(id, { favorite: !game.favorite }),
    },
    { label: 'Game Profile', icon: 'settings', submenu:true, run:()=>editGameProfile(game,anchor) },
    { label: 'Change Artwork', icon: 'image', submenu: true, run: () => changeArtwork(game, anchor) },
    api.trailerFind && { label:'Background Trailer',icon:'image',submenu:true,run:()=>chooseTrailer(game,anchor) },
    { label: 'Theme Music', icon: 'music', hint: themeMusicLabel(game), submenu: true, run: () => chooseThemeMusic(game, anchor) },
  ];
  const PAUSE_MODES = [
    { value: 'auto', label: 'Automatic', hint: 'Only while the game is offline' },
    { value: 'always', label: 'Always' },
    { value: 'never', label: 'Never' },
  ];
  const pauseMode = game.pauseMode || 'auto';
  items.push({
    label: 'Quick Resume (Pause in Menus)',
    icon: 'pause',
    hint: PAUSE_MODES.find((m) => m.value === pauseMode).label,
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
  if (state.settings.controllerPassthrough) {
    items.push({ label: 'Controller', icon: 'gamepad', submenu: true, run: () => pickControllerMode(game, anchor) });
  }
  // Store games can start through their store (kept hidden) or straight from
  // their own executable, without the store client.
  const STORES = { steam: 'Steam', epic: 'Epic Games', ubisoft: 'Ubisoft Connect' };
  const canDirect = !!(game.direct && game.direct.target) || (game.source === 'steam' && !!game.installDir);
  if (STORES[game.source] && canDirect) {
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
      hint: LAUNCH_MODES.find((m) => m.value === launchMode).label,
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

/** A Steam or Epic game that isn't on this PC: download it, or tidy up its library entry. */
function notInstalledOptions(game, anchor, dl) {
  const id = game.id;
  return optionsMenu({
    title: game.name,
    anchor,
    items: [
      dl ? null : { label: 'Download', icon: 'download', run: () => startInstall(findGame(id) || game) },
      {
        label: game.favorite ? 'Remove from Favorites' : 'Add to Favorites',
        icon: game.favorite ? 'starFill' : 'star',
        run: () => api.updateGame(id, { favorite: !game.favorite }),
      },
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

/** Options › Manage: Open File Location, Rename, Move to Media, Hide from Home, Launch Options, Delete, Remove from Library. */
async function manageGame(game, anchor) {
  const id = game.id;
  const installed = isInstalled(game);
  const canDirect = !!(game.direct && game.direct.target) || (game.source === 'steam' && !!game.installDir);
  const hasArgs = installed && game.launch && (game.launch.type === 'exe' || game.launch.type === 'steam' || canDirect);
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
      // Uninstall: the game's files go (Steam's way for Steam games), see Settings › Storage.
      installed && offersDelete(game) ? { label: 'Delete', icon: 'trash', danger: true, run: () => deleteGame(findGame(id) || game) } : null,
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

export function isRunning(game) {
  return state.running.has(game.id);
}

/* Controller passthrough, per game ---------------------------------- */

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
  return CONTROLLER_MODES.find((m) => m.value === (game.controllerMode || 'virtual')).label;
}

/** The game's own emulated controller, or "Default (…)" when it follows the setting. */
export function padEmulationLabel(game) {
  const own = game.padEmulation && game.padEmulation !== 'default' ? game.padEmulation : null;
  return own ? emulationName(own) : t('Default ({name})', { name: t(emulationName(state.settings.passthroughEmulation)) });
}

/**
 * Controller for this game: the real one, or the virtual one, whose kind
 * (DualSense, DualShock 4, Xbox, or the default) is chosen in a menu beside it.
 */
export async function pickControllerMode(game, anchor) {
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
  if (!choice || choice.value !== 'real' || cur === 'real') return;
  game.controllerMode = 'real'; // shown right away; the library update follows
  await api.updateGame(game.id, { controllerMode: 'real' });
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


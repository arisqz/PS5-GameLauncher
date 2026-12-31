// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

import { $, h, sleep } from './util.js';
import { state, on, emit, loadState, api, pushNotification, setSetting } from './state.js';
import { setHandler, externalAction, externalStick, linuxDpad, linuxButton, setGamepadPolling, setGamepadProbe, useGamepadApi } from './input.js';
import { sfx, configureSound, setAmbient, setMusicScene, ps5BootMusic, ps5ChimeReady, fadeOutMusic, unlockAudio, resetAudio, recoverAudioOutput, setSoundPacks, withBuiltinPacks } from './sound.js';
import { themeActive, setThemeConditions } from './thememusic.js';
import { background } from './background.js';
import { heroBg } from './ui/herobg.js';
import { prepareBackgroundLight } from './ui/ps5light.js';
import { applyAppearance } from './appearance.js';
import { topOverlay, initFocusWave } from './ui/overlay.js';
import { arriveFromGame } from './ui/gameactions.js';
import { initToasts, padStatus, holdProgress, releaseProgress } from './ui/toast.js';
import { watchFocusRings, pressRing, clearPressEffects } from './ui/focusfx.js';
import { HomeView } from './views/home.js';
import { LibraryView } from './views/library.js';
import { SettingsView } from './views/settings.js';
import { HubView } from './views/hub.js';
import { DownloadsView } from './views/downloads.js';
import { notesFor } from './patchnotes.js';
import { parkYouTube, openYouTube, closeYouTube } from './ui/tv.js';
import { openBrowser } from './ui/browser.js';
import { QuickMenu } from './views/quickmenu.js';
import { openSearch } from './views/search.js';
import { GalleryView } from './views/gallery.js';
import { StoreView, StoreAppView } from './views/store.js';
import { runBoot } from './views/boot.js';
import { watchWake } from './power.js';
import { runSetup, setupResume } from './views/setup.js';
import { startHitchLog } from './perflog.js';
import { watchDebug } from './state.js';
import { probe } from './probe.js';
import { loadDiscord } from './discord.js';
import { loadFriends } from './steamfriends.js';
import { initDualsense } from './dualsense.js';
import { setLanguage, t, language } from './i18n.js';

const viewsRoot = $('#views');

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

export const router = {
  views: {},
  stack: [],
  register(view) {
    this.views[view.name] = view;
    viewsRoot.append(view.el);
  },
  get current() {
    return this.views[this.stack[this.stack.length - 1]] || null;
  },
  open(name, params = {}) {
    parkYouTube();
    const prev = this.current;
    if (prev && prev.name === name) {
      prev.show(params, 'same');
      return;
    }
    const idx = this.stack.indexOf(name);
    if (idx >= 0) this.stack.length = idx + 1;
    else this.stack.push(name);
    transition(prev, this.current, params, idx >= 0 ? 'back' : 'forward');
  },
  back(params = {}) {
    if (this.stack.length <= 1) return false;
    const prev = this.current;
    this.stack.pop();
    transition(prev, this.current, params, 'back');
    return true;
  },
  home(params = {}) {
    parkYouTube();
    if (this.current && this.current.name === 'home') {
      this.current.show(params, 'same');
      return;
    }
    const prev = this.current;
    this.stack = ['home'];
    transition(prev, this.current, params, 'back');
  },
  openSearch() {
    parkYouTube();
    openSearch(router);
  },
};

function transition(from, to, params, dir) {
  if (from) {
    from.hide();
    const el = from.el;
    el.classList.remove('active', 'anim-in', 'anim-back-in');
    // morph: the next screen takes over in place (Home's Game Library tile into the library).
    const out = params.morph ? 'anim-morph-out' : dir === 'back' ? 'anim-back-out' : 'anim-out';
    // The game cover already owns the transition. Don't crossfade two
    // focused views underneath it when returning from Library or a hub.
    if (!params.fromGame) el.classList.add(out);
    clearTimeout(el._outTimer);
    el._outTimer = setTimeout(() => el.classList.remove('anim-out', 'anim-back-out', 'anim-morph-out'), 320);
  }
  if (!to) return;
  const toEl = to.el;
  clearTimeout(toEl._outTimer);
  clearTimeout(toEl._inTimer);
  if (toEl._inEnd) {
    toEl.removeEventListener('animationend', toEl._inEnd);
    toEl._inEnd = null;
  }
  toEl.classList.remove('anim-out', 'anim-back-out', 'anim-morph-out', 'anim-in', 'anim-back-in');
  void toEl.offsetWidth;
  const inCls = dir === 'back' ? 'anim-back-in' : 'anim-in';
  toEl.classList.add('active');
  if (!params.fromGame) toEl.classList.add(inCls);
  // Remove the entrance animation class once viewGrow (the longer of viewFadeIn/viewGrow) finishes.
  const clearIn = () => {
    clearTimeout(toEl._inTimer);
    if (toEl._inEnd) {
      toEl.removeEventListener('animationend', toEl._inEnd);
      toEl._inEnd = null;
    }
    toEl.classList.remove(inCls);
  };
  toEl._inEnd = (e) => {
    if (e.target === toEl && e.animationName === 'viewGrow') clearIn();
  };
  toEl.addEventListener('animationend', toEl._inEnd);
  toEl._inTimer = setTimeout(clearIn, 700);
  if (!to.usesHero) heroBg.hide();
  background.setVisible(to.usesCanvas !== false);
  to.show(params, dir);
}

/* ------------------------------------------------------------------ */
/* Settings → UI                                                       */
/* ------------------------------------------------------------------ */

let appliedLanguage = null;
let packsKey = null;
let packsLoading = null; // the sound and music packs, while they load
let soundsLoading = null; // the sound theme alone (the start-up chime is its own)
// Home is up (a game's theme music may play from then on).
let ambientReady = false;
// The menu music starts before that, as on the PS5: during the cold boot, or as
// the user select comes in (runBoot's music()). The PS5's own music pack plays
// the boot screens' track there (bgm_onboarding), then Home's.
let bootMusic = false;
// The start's boot screens (the cold boot, the user select) play the PS5's own
// music, and the cold boot its chime, whatever the sound theme and menu music
// settings (the user's choice, 2026-12-05): on a PS5 nobody is signed in yet.
// Home follows the settings.
let bootOwn = false;
// A user was picked: the boot screens' music is done (a late start of it stays away).
let bootEnded = false;
// The cold boot's version: an install that hasn't seen this one plays it once
// on its next start (settings.introSeen). 2: the PS5's cold boot, new in 2.0.0.
const INTRO = 2;

// Another app is playing media (Spotify, a video…): the menu and theme music wait.
let otherMedia = false;
let trailerAudio = false;
on('trailer-audio', playing => { trailerAudio = playing; updateAmbient(); });
let mediaTimer = null;

async function startBootMusic(scene = 'boot') {
  // The chosen track from its first note, not the stand-in pad while it loads.
  if (packsLoading) await packsLoading;
  if (bootEnded) return;
  await setMusicScene(scene, { own: scene === 'boot' && bootOwn });
  if (bootEnded) return;
  bootMusic = true;
  updateAmbient();
}

/**
 * A user was picked (runBoot's picked()): the boot screens' music fades out at
 * once, and Home's starts from its beginning with Home's first tile.
 */
function endBootMusic() {
  bootEnded = true;
  bootMusic = false;
  fadeOutMusic();
  updateAmbient();
}

/** Home's first tile shows: its music, with open_home (playBootIntro's shown()). */
function homeMusic() {
  if (ambientReady) return;
  ambientReady = true;
  setMusicScene('home');
  updateAmbient();
}

function updateAmbient() {
  const s = state.settings;
  const focused = (ambientReady || bootMusic) && state.window.focused !== false && !state.asleep;
  // (The cold boot's own music plays even with the menu music off.)
  const own = bootMusic && !ambientReady && ps5BootMusic();
  const want = focused && (!!s.ambient || own);
  // A game's theme music plays instead of the menu music (see thememusic.js), on Home only.
  setAmbient(want && !trailerAudio && !otherMedia && !themeActive(), (s.ambientVolume ?? 35) / 100);
  setThemeConditions({ ready: ambientReady, otherMedia: otherMedia || trailerAudio });
  // Don't poll a missing Linux media service every two seconds.
  const canWatch = state.info.platform !== 'linux' || !!state.info.features?.media;
  const watch = canWatch && focused && (!!s.ambient || own || s.themeMusic === true);
  if (watch && !mediaTimer) {
    mediaTimer = setInterval(checkOtherMedia, 2000);
    checkOtherMedia();
  } else if (!watch && mediaTimer) {
    clearInterval(mediaTimer);
    mediaTimer = null;
  }
}

let mediaChecking = false;
async function checkOtherMedia() {
  if (mediaChecking || !mediaTimer || state.asleep) return;
  mediaChecking = true;
  let playing = false;
  try {
    playing = !!(await api.mediaPlaying());
  } catch {}
  mediaChecking = false;
  if (!mediaTimer || state.asleep || playing === otherMedia) return;
  otherMedia = playing;
  updateAmbient();
}

/** Load the chosen sound / music packs when they change. */
async function applySoundPacks(force = false) {
  const s = state.settings;
  // Avoid retaining a full decoded track when menu music is switched off.
  // Cold boot has its own sound path and still loads its onboarding music.
  const musicPack = state.info.linuxElectron && !s.ambient ? null : s.musicPack;
  const key = `${s.soundPack || ''}|${musicPack || ''}`;
  if (!force && key === packsKey) return;
  packsKey = key;
  let soundsIn;
  soundsLoading = new Promise((resolve) => (soundsIn = resolve));
  const job = (async () => {
    try {
      await setSoundPacks(await withBuiltinPacks(await api.soundPacks()), s.soundPack, musicPack, soundsIn);
    } catch {}
    soundsIn();
  })();
  packsLoading = job;
  await job;
  if (packsLoading === job) packsLoading = null;
  // The menu music switches to the newly loaded track by itself.
  updateAmbient();
}
on('soundpacks', () => applySoundPacks(true));

function applySettings() {
  const s = state.settings;
  // A new language rebuilds the whole interface: reload, then come back to
  // the Language setting (without the welcome screen).
  if (appliedLanguage !== null && (s.language || 'auto') !== appliedLanguage) {
    // (In the first-time setup: on with its next step.)
    const step = setupResume();
    try {
      sessionStorage.setItem('reopen', JSON.stringify(step >= 0 ? { setup: step } : { category: 'system', section: 'Language and Font' }));
    } catch {}
    location.reload();
    return;
  }
  document.documentElement.style.setProperty('--ui-scale', String((s.uiScale || 100) / 100));
  document.body.classList.toggle('reduce-motion', !!s.reduceMotion);
  document.documentElement.classList.toggle('font-sst', s.font === 'sst');
  applyAppearance();
  configureSound(s);
  applySoundPacks();
  updateAmbient();
  background.setMode(s.reduceMotion && s.background === 'animated' ? 'static' : s.background);
  heroBg.setMotion(!!s.heroMotion && !s.reduceMotion);
  updateClocks();
}

function updateClocks() {
  if (state.asleep || document.hidden) return;
  const s = state.settings;
  const now = new Date();
  const text = now.toLocaleTimeString(language(), { hour: 'numeric', minute: '2-digit', hour12: !s.clock24 });
  const vis = s.showClock === false ? 'hidden' : '';
  document.querySelectorAll('[data-clock]').forEach((el) => {
    if (el.textContent !== text) el.textContent = text;
    if (el.style.visibility !== vis) el.style.visibility = vis;
  });
}

let awaySince = 0;
let warmPending = false;
let warmRetryTimer = 0;

/*
 * A fresh audio output made ahead, not by the first button press (making an
 * audio context takes WebView2 8-20 ms: that press lagged), in the first idle
 * moment (right away it was a hitch in the return itself). Not while the
 * launcher still counts as asleep (it's called again when it wakes); before
 * its window has the focus again, a little later (the wake and the focus
 * arrive in either order).
 */
function warmAudio(tries = 0) {
  if (tries === 0 && warmPending) return;
  warmPending = true;
  clearTimeout(warmRetryTimer);
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 300));
  idle(() => {
    probe('warmAudio', { asleep: !!state.asleep, focused: state.window.focused });
    if (state.asleep) {
      warmPending = false;
      return;
    }
    if (state.window.focused === false) {
      if (tries < 10) warmRetryTimer = setTimeout(() => warmAudio(tries + 1), 300);
      else warmPending = false;
      return;
    }
    warmPending = false;
    unlockAudio();
    updateAmbient();
  }, { timeout: 1500 });
}

function applyWindow() {
  // Recover the output on return after a long focus loss.
  let deferredAudio = false;
  if (state.window.focused === false) awaySince = awaySince || Date.now();
  else if (awaySince) {
    if (Date.now() - awaySince > 5000) {
      recoverAudioOutput(state.info.platform);
      warmAudio();
      deferredAudio = true;
    }
    awaySince = 0;
  }
  const windowed = !state.window.fullscreen;
  document.documentElement.classList.toggle('windowed', windowed);
  document.body.classList.toggle('windowed', windowed);
  // Pause the ambient music while another app (e.g. a game) has focus.
  // When returning after >5s, warmAudio() runs updateAmbient() on idle so we
  // don't synchronously allocate AudioContext during the first return frame.
  if (!deferredAudio) updateAmbient();
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

let booting = true;
let bootHandler = null;
let quick = null;

async function main() {
  await loadState();
  document.documentElement.classList.toggle('linux', state.info.platform === 'linux');
  const playback = state.info.platform === 'linux' && api.audioPlugins().then(missing => {
    state.missingAudioPlugins = missing;
    return missing;
  }).catch(() => null);
  watchDebug('main', router);
  // With controller passthrough the helper brings the controller's presses (see input.js).
  if (!state.settings.controllerPassthrough) useGamepadApi();
  appliedLanguage = state.settings.language || 'auto';
  setLanguage(appliedLanguage);
  let reopen = null;
  try {
    reopen = JSON.parse(sessionStorage.getItem('reopen') || 'null');
    sessionStorage.removeItem('reopen');
  } catch {}
  loadDiscord();
  loadFriends();
  applySettings();
  applyWindow();
  background.init();
  watchFocusRings();
  initToasts();
  initFocusWave();

  const home = new HomeView(router);
  router.register(home);
  router.register(new LibraryView(router));
  const settingsView = new SettingsView(router);
  router.register(settingsView);
  router.register(new HubView(router));
  router.register(new DownloadsView(router));
  router.register(new GalleryView(router));
  router.register(new StoreView(router));
  router.register(new StoreAppView(router));
  // A Steam game's page in the store (Options › View in Steam Store).
  on('open-store', (p) => p && p.appid && router.open('storeapp', { appid: String(p.appid) }));
  quick = new QuickMenu(router);
  api.on('tv:close', closeYouTube);
  api.on('browser:open', (p) => p && p.url && openBrowser(p.url, p));
  api.tvState?.(false).catch(() => {});
  router.quick = quick;

  setHandler((action, meta) => {
    if (booting) {
      // Dialogs opened from the welcome screen (Options, Power…) come first.
      const o = topOverlay();
      if (o) o.handle(action, meta);
      else if (bootHandler) bootHandler(action, meta);
      return;
    }
    unlockAudio();
    if (action === 'guide') {
      quick.toggle();
      return;
    }
    const o = topOverlay();
    const v = router.current;
    // Let the controller tester consume button presses before any focus feedback.
    if (!o && v === settingsView && settingsView.preview?.handle(action, meta)) return;
    if (action === 'confirm' && !meta?.repeat) pressRing();
    if (o) {
      o.handle(action, meta);
      return;
    }
    if (v && v.handle(action, meta)) return;
    if (action === 'back' && router.back()) sfx.back();
  });

  on('settings', applySettings);
  on('window', applyWindow);
  on('theme-music', updateAmbient);
  // In-game sleep: close the audio output (the next sound opens a fresh one).
  on('sleep', (asleep) => {
    if (asleep) {
      resetAudio();
      updateAmbient();
    } else {
      warmAudio();
      updateClocks();
    }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) updateClocks(); });
  on('clock', updateClocks);
  setInterval(updateClocks, 5000);

  // Guide button read natively (works for every controller type).
  api.on('pad:action', (a) => {
    if (a?.linuxFallback) return linuxButton(a);
    // Let the selected stick move freely during live tuning, including sliders.
    if (a?.analog && settingsView.preview?.testing(a.kind) &&
        (!topOverlay() || topOverlay().el.classList.contains('psel-overlay'))) return;
    if (a?.dpad !== undefined) return linuxDpad(a);
    const action = typeof a === 'string' ? a : a && a.action;
    if (action === 'create' && state.info.platform === 'linux' && !booting && !topOverlay()) {
      Promise.all([import('./ui/capturebar.js'), api.captureState()]).then(([{ openCaptureBar },capture]) => {
        if (!topOverlay()) openCaptureBar({ capture, navigate: nav => router.open(nav.view, nav.params || {}) });
      }).catch(() => sfx.error());
      return;
    }
    if (action === 'guide') {
      // (While booting it goes to the boot screens: the cold boot asks for it.)
      externalAction('guide');
    } else if (action && (a?.linuxNative || state.passthrough?.enabled || padFallback || passthroughStarting)) externalAction(action, { repeat: !!(a && a.repeat), kind: a && a.kind, hd: a && a.hd });
  });
  api.on('pad:stick', (s) => s && externalStick(s.x, s.y));
  // Passthrough is being switched on (at startup): the controller's presses
  // come through the helper already, so it can be used right away.
  let passthroughStarting = !!state.settings.controllerPassthrough;
  // Passthrough just went off: until the browser sees the real controller
  // again (it reconnects), keep reading it through the helper.
  let padFallback = false;
  const setPadFallback = (on) => {
    if (padFallback === on) return;
    padFallback = on;
    api.padFallback(on).catch((err) => {
      if (on !== padFallback || state.passthrough?.enabled) return;
      if (on) {
        padFallback = false;
        setGamepadProbe(null);
        setGamepadPolling(true);
      }
      pushNotification({ error: true, title: t('Controller input'), icon: 'gamepad', kind: 'controller',
        body: t("Couldn't update controller input mode: {reason}", { reason: String(err?.message || err) }) });
    });
  };
  const useNativePadFallback = () => {
    useGamepadApi();
    // Linux keeps the physical pad available to WebKit. The Windows helper
    // cannot take over polling there, including after the last pad disconnects.
    if (state.info.platform === 'linux') return;
    setGamepadPolling(false);
    setPadFallback(true);
    setGamepadProbe(() => {
      setPadFallback(false);
      setGamepadPolling(true);
    });
  };

  // Controller passthrough: the browser would only see the (muted) virtual
  // controller, so read the real one through the helper instead.
  const applyPassthrough = (st) => {
    const was = !!(state.passthrough && state.passthrough.enabled);
    state.passthrough = st || null;
    const now = !!(st && st.enabled);
    passthroughStarting = false;
    if (now) {
      setGamepadProbe(null);
      setGamepadPolling(false);
      setPadFallback(false);
    } else if (was) {
      // Keep using the helper until the browser delivers a press itself.
      useNativePadFallback();
    } else if (!padFallback) {
      // Passthrough is off, or it couldn't start: use the helper until the
      // browser confirms it can read a controller (Bluetooth can lag behind USB).
      const starting = state.settings.controllerPassthrough && st && !st.error && !['missing', 'nodriver', 'error', 'denied'].includes(st.viiper) && !['missing', 'denied', 'error'].includes(st.hidhide);
      passthroughStarting = starting;
      if (!starting) useNativePadFallback();
      else setGamepadPolling(true);
    }
    emit('passthrough');
  };
  if (state.info.platform !== 'linux') {
    api.on('passthrough:state', applyPassthrough);
    api.passthroughStatus().then(applyPassthrough).catch(() => {});
  }
  initDualsense();
  // Requests from the in-game overlay ("Home", "Game Library", closing a game…),
  // and Home put back up when a game closes. Coming from a game, the page
  // comes in with a transition (arriveFromGame).
  let lastExit = null;
  on('game-exited', (e) => (lastExit = { id: e.id, at: Date.now() }));
  api.on('navigate', (nav) => {
    if (!nav || booting) return;
    // A previous game's exit must not override a new session's Home button.
    const exited = !nav.fromOverlay && lastExit && Date.now() - lastExit.at < 6000 ? lastExit.id : null;
    const playing = nav.gameId || state.activeGame || [...state.running].find((id) => id !== exited) || null;
    const gameId = exited || playing;
    lastExit = null;
    if (gameId && nav.view === 'home') clearPressEffects();
    parkYouTube();
    while (topOverlay()) topOverlay().close();
    if (nav.view === 'youtube') openYouTube();
    else if (nav.view === 'home') router.home({ focusGame: gameId, ...nav.params, fromGame: !!gameId });
    else if (nav.view === 'search') {
      router.home();
      router.openSearch();
    } else {
      // Views opened from a game (Media Gallery, Downloads…): Back leads home.
      if ((nav.view === 'gallery' || nav.view === 'downloads') && router.current && router.current.name !== nav.view) router.home();
      router.open(nav.view, nav.params || {});
    }
    // From the in-game menu: it stays over us until this is drawn, then goes
    // (and the wave starts once it has).
    const revealed = nav.fromOverlay && api.launcherDrawn
      ? new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))).then(() =>
          // (Its window is gone within a few ms of being told; the call itself
          // returns later, after the game's resumed.)
          Promise.race([api.launcherDrawn(nav.handoff).catch(() => {}), new Promise((r) => setTimeout(r, 40))])
        )
      : null;
    if (gameId) {
      const game = state.games.find((g) => g.id === gameId);
      const tile = nav.view === 'home' ? document.querySelector('.home-view .tile.sel .tile-inner') : null;
      // From the in-game menu, the wave starts at the button pressed there (Home).
      // (With its picture up there, the in-game menu's window plays it: `covered`.)
      const from = nav.fromOverlay && !exited ? nav.from || { x: 0.5, y: 0.5 } : null;
      const under = !!nav.covered && !exited;
      arriveFromGame(game, { closed: !!exited, to: tile, from, frame: exited ? null : nav.frame || null, wait: revealed, under, fromGuide: nav.fromGuide });
    }
  });

  on('game-exited', (e) => {
    const g = state.games.find((x) => x.id === e.id);
    if (!g || e.shortLived) return;
    pushNotification({ title: g.name, body: e.minutes ? t(e.minutes === 1 ? 'You played for 1 minute.' : 'You played for {n} minutes.', { n: e.minutes }) : 'Session ended.', icon: 'gamepad', kind: 'game', gameId: g.id });
  });
  on('gamepad', (e) => {
    controllerNotice(e);
    if (!e.connected && !padFallback && !passthroughStarting && !state.passthrough?.enabled &&
        !Array.from(navigator.getGamepads?.() || []).some(p => p?.connected)) useNativePadFallback();
  });

  setupDragDrop();
  window.__app = { router, state };
  startHitchLog(router);

  router.stack = ['home'];
  document.body.classList.add('booting');
  home.el.classList.add('active');
  home.refresh(true);
  // Shown (hidden behind the boot stage) right away, so the hero art has
  // loaded by the time the stage fades.
  home.show({});

  // The first-time setup comes first (and again after its language step reloads the window).
  const resumeSetup = reopen && typeof reopen.setup === 'number' ? reopen.setup : null;
  const needSetup = resumeSetup !== null || !state.settings.setupDone;
  const welcome = !needSetup && (!!state.settings.profilePasscodeHash || (state.settings.welcomeScreen !== false && !reopen));
  // The PS5's cold boot: 'always' (every fresh start), 'startup' (legacy true:
  // only on --autostart at login or first-ever intro), or 'never' (legacy false).
  // Once per window so language reloads don't replay it.
  const coldBootMode =
    state.settings.coldBoot === 'always'
      ? 'always'
      : state.settings.coldBoot === false || state.settings.coldBoot === 'never'
        ? 'never'
        : 'startup';
  const introDue = (Number(state.settings.introSeen) || 0) < INTRO;
  const coldBoot =
    (coldBootMode === 'always' || (coldBootMode === 'startup' && (!!state.info.autostart || introDue))) &&
    !reopen &&
    !sessionStorage.getItem('coldBooted');
  if (coldBoot) {
    sessionStorage.setItem('coldBooted', '1');
    if (introDue) setSetting('introSeen', INTRO);
  }
  // What's new in this version (patchnotes.js), full screen after the cold
  // boot, for someone who updated: once per version, marked seen when they go
  // on from it. A new install has nothing to catch up on.
  const version = state.info.version;
  const notes = notesFor(version);
  const whatsNew = notes && !needSetup && !reopen && state.settings.notesSeen !== version ? { notes, version, seen: () => setSetting('notesSeen', version) } : null;
  if (notes && needSetup && !reopen && state.settings.notesSeen !== version) setSetting('notesSeen', version);
  // The boot screens' track loads while they come in.
  bootOwn = coldBoot || welcome;
  if (bootOwn) setMusicScene('boot', { own: true });
  // A new install's intro: its music carries into the language step and fades
  // as the setup moves on (its later steps are the launcher's own, the sound
  // step's music choice among them).
  // (Also when it hasn't started yet: a late start stays away.)
  const offSetupStep = on('setup-step', (id) => {
    if (id === 'language' || !coldBoot) return;
    endBootMusic();
    offSetupStep();
  });
  // The start-up chime (the theme's, or the PS5's own for the cold boot) is
  // ready first: the cold boot's music is timed from it. The screen stays
  // blank meanwhile (a moment, 2 s at most).
  if (resumeSetup === null) await Promise.race([Promise.all([soundsLoading, coldBoot && ps5ChimeReady()]), sleep(2000)]);
  // The home screen is drawn behind the stage before its intro, so the intro
  // doesn't wait for it (css/boot.css): once the welcome screen has come in,
  // or at once when the intro follows in a moment.
  setTimeout(() => document.body.classList.add('views-ready'), welcome ? 1500 : 0);
  // Home is up: the controller's battery pops up instantly after the intro
  // animation finishes (with notification sound), and only then "Updating library"
  // if the library is still being scanned. If DualSense info arrives a moment
  // later on cold startup, show it the instant the first battery reading lands.
  const showPadStatus = () => {
    if (padStatus()) return;
    let done = false;
    const off = on('dualsense', () => {
      if (done) return;
      if (padStatus()) {
        done = true;
        off();
      }
    });
    setTimeout(() => {
      done = true;
      off();
    }, 5000);
  };
  let homeUp = false;
  const notifyHomeUp = () => {
    if (homeUp) return;
    homeUp = true;
    if (playback) playback.then(missing => {
      if (missing?.length) pushNotification({
        title: t('Missing audio plugins'), icon: 'volume', error: true,
        body: t('Check Settings → System → Desktop Support for GStreamer setup.'),
      });
    });
    if (!needSetup && !reopen) {
      showPadStatus();
      // One-time, non-intrusive GitHub star reminder on the 3rd launch once
      // the user has already come back to the launcher.
      if (!sessionStorage.getItem('launchCounted')) {
        sessionStorage.setItem('launchCounted', '1');
        const launches = (Number(state.settings.launchCount) || 0) + 1;
        setSetting('launchCount', launches);
        if (launches >= 3 && !state.settings.starPromptSeen) {
          setSetting('starPromptSeen', true);
          setTimeout(() => {
            if (!state.asleep && state.window.focused !== false) {
              pushNotification({
                title: 'Enjoying PS5 Game Launcher?',
                body: 'Leave a star on GitHub to help others find it.',
                icon: 'star',
                template: 'A',
                kind: 'system',
                url: 'https://github.com/arisqz/PS5-GameLauncher',
              });
            }
          }, 6000);
        }
      }
    }
    releaseProgress();
  };
  await runBoot({
    welcome,
    coldBoot,
    whatsNew,
    quiet: resumeSetup !== null,
    setup: needSetup ? (stage) => runSetup({ stage, start: resumeSetup || 0 }) : null,
    setHandler: (fn) => {
      bootHandler = fn;
    },
    music: startBootMusic,
    picked: endBootMusic,
    intro: (stage) => home.playBootIntro(stage, { quiet: !!reopen, shown: homeMusic, settled: notifyHomeUp }),
  });
  booting = false;
  // Back from the PC's sleep: the PS5's sound for waking from rest mode.
  watchWake(() => !booting && sfx.warmBoot());
  bootHandler = null;
  setTimeout(notifyHomeUp, 1500);
  // Settings' background light: its textures (or the CPU light, worked out in idle moments).
  setTimeout(prepareBackgroundLight, 3000);
  homeMusic();

  // Switch User (the player menu): back to the welcome screen to pick a
  // user, then the home screen builds in again, as on the PS5. The home
  // screen stays drawn behind the stage (it's already painted).
  on('switch-user', async () => {
    if (booting) return;
    closeYouTube();
    let o = topOverlay();
    for (let n = 0; o && n < 8; n++, o = topOverlay()) o.close();
    router.home();
    booting = true;
    holdProgress();
    // A game's theme music stops; the menu music carries on into the user
    // select, fades out as a user is picked and starts again with Home.
    ambientReady = false;
    bootEnded = false;
    bootMusic = true;
    updateAmbient();
    document.body.classList.add('booting', 'views-ready');
    let up = false;
    const notify = () => {
      if (up) return;
      up = true;
      showPadStatus();
      releaseProgress();
    };
    try {
      await runBoot({
        welcome: true,
        quiet: true,
        setHandler: (fn) => {
          bootHandler = fn;
        },
        // (Home's track carries on: the boot screens' one is the start-up's.)
        music: () => startBootMusic('home'),
        picked: endBootMusic,
        intro: (stage) => home.playBootIntro(stage, { shown: homeMusic, settled: notify }),
      });
    } finally {
      document.body.classList.remove('booting');
      booting = false;
      bootHandler = null;
      homeMusic();
      setTimeout(notify, 1500);
    }
  });
  if (reopen && reopen.category) router.open('settings', reopen);
}

/*
 * Controller connected / disconnected pop-ups. Controller passthrough swaps
 * the real pad for a virtual one (and briefly reconnects it), so: a pad that
 * comes back within a few seconds isn't announced at all, nothing is
 * announced while passthrough is switching, and at most one pop-up shows
 * every few seconds.
 */
const padNotice = { pending: new Map(), lastShown: 0, quietUntil: 0, recent: new Map() };
on('passthrough', () => {
  padNotice.quietUntil = Date.now() + 8000;
});
function controllerNotice(e) {
  if (booting) return;
  const name = e.pad.id.replace(/\s*\(.*\)\s*$/, '') || 'Gamepad';
  const now = Date.now();
  if (now < padNotice.quietUntil) return;
  const pending = padNotice.pending.get(name);
  if (pending) {
    // Disconnected and back again (or the other way round): say nothing.
    clearTimeout(pending.timer);
    padNotice.pending.delete(name);
    if (pending.connected !== e.connected) return;
  }
  const timer = setTimeout(() => {
    padNotice.pending.delete(name);
    const t0 = Date.now();
    if (t0 < padNotice.quietUntil) return;
    // The same news about the same pad twice in a row isn't worth repeating.
    const key = `${name}|${e.connected}`;
    if (t0 - (padNotice.recent.get(key) || 0) < 30000) return;
    if (t0 - padNotice.lastShown < 4000) return;
    padNotice.recent.set(key, t0);
    padNotice.lastShown = t0;
    pushNotification({ title: e.connected ? 'Controller connected' : 'Controller disconnected', body: name, icon: 'gamepad', kind: 'controller' });
  }, 3000);
  padNotice.pending.set(name, { connected: e.connected, timer });
}

function setupDragDrop() {
  let depth = 0;
  const hint = h('div', { class: 'drop-hint', html: `<div><b>${t('Drop to add games')}</b><span>${t('Shortcuts, executables or folders')}</span></div>` });
  document.body.append(hint);
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    depth++;
    hint.classList.add('show');
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) hint.classList.remove('show');
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    depth = 0;
    hint.classList.remove('show');
    const paths = [...(e.dataTransfer?.files || [])].map((f) => api.pathForFile(f)).filter(Boolean);
    if (paths.length) {
      sfx.select();
      const n = await api.importPaths(paths);
      if (!n) pushNotification({ title: 'Nothing new to add', body: 'Those items are already in your library.', icon: 'info', template: 'A' });
    }
  });
}

main().catch((err) => {
  console.error(err);
  document.body.innerHTML = `<pre style="color:#f88;padding:40px;font-size:16px;white-space:pre-wrap">${String(err && err.stack ? err.stack : err)}</pre>`;
});

import { installPrewarming } from './rev8.js';
import { launcherEffectsAllowed, managedLauncherEffects } from './effectsLifecycle.js';
import { $, h, sleep } from './util.js';
import { state, on, emit, loadState, api, pushNotification, setSetting } from './state.js';
import { installGameSessionNotifications } from './gameSessionNotifications.js';
import { setHandler, externalAction, externalStick, setGamepadPolling, setGamepadProbe, useGamepadApi } from './input.js';
import { sfx, configureSound, setAmbient, setMusicScene, ps5BootMusic, ps5ChimeReady, fadeOutMusic, unlockAudio, resetAudio, setSoundPacks, withBuiltinPacks } from './sound.js';
import { themeActive, setThemeConditions } from './thememusic.js';
import { background } from './background.js';
import { heroBg } from './ui/herobg.js';
import { prepareBackgroundLight } from './ui/ps5light.js';
import { applyAppearance } from './appearance.js';
import { topOverlay, initFocusWave } from './ui/overlay.js';
import { arriveFromGame, softReturnFromGame, waitForHandoffPaint } from './ui/gameactions.js';
import { initToasts, padStatus, holdProgress, releaseProgress } from './ui/toast.js';
import { watchFocusRings, pressRing, setFocusRingsParked } from './ui/focusfx.js';
import { HomeView } from './views/home.js';
import { LibraryView } from './views/library.js';
import { SettingsView } from './views/settings.js';
import { HubView } from './views/hub.js';
import { DownloadsView } from './views/downloads.js';
import { notesFor } from './patchnotes.js';
import { QuickMenu } from './views/quickmenu.js';
import { openSearch } from './views/search.js';
import { GalleryView } from './views/gallery.js';
import { StoreView, StoreAppView } from './views/store.js';
import { runBoot } from './views/boot.js';
import { applyRenderSettings } from './customRender.js';
import { installRev5 } from './rev5.js';
import { installEffects, pulseConfirm, setEffectsSleeping, syncEffects } from './customEffects.js';
import { watchWake } from './power.js';
import { runSetup, setupResume } from './views/setup.js';
import { startHitchLog } from './perflog.js';
import { startDebug } from './debug.js';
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
    if (this.current && this.current.name === 'home') {
      this.current.show(params, 'same');
      return;
    }
    const prev = this.current;
    this.stack = ['home'];
    transition(prev, this.current, params, 'back');
  },
  openSearch() {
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
    el.classList.add(out);
    setTimeout(() => el.classList.remove('anim-out', 'anim-back-out', 'anim-morph-out'), 320);
  }
  if (!to) return;
  to.el.classList.remove('anim-out', 'anim-back-out', 'anim-in', 'anim-back-in');
  void to.el.offsetWidth;
  to.el.classList.add('active', dir === 'back' ? 'anim-back-in' : 'anim-in');
  if (!to.usesHero) heroBg.hide();
  background.setVisible(to.usesCanvas !== false);
  to.show(params, dir);
  window.dispatchEvent(new Event("rev5-route"));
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
  setAmbient(want && !otherMedia && !themeActive(), (s.ambientVolume ?? 35) / 100);
  setThemeConditions({ ready: ambientReady, otherMedia });
  // Watch Windows media sessions only while either music would play.
  const watch = focused && (!!s.ambient || own || s.themeMusic === true);
  if (watch && !mediaTimer) {
    mediaTimer = setInterval(checkOtherMedia, 2000);
    checkOtherMedia();
  } else if (!watch && mediaTimer) {
    clearInterval(mediaTimer);
    mediaTimer = null;
  }
}

async function checkOtherMedia() {
  let playing = false;
  try {
    playing = !!(await api.mediaPlaying());
  } catch {}
  if (playing === otherMedia) return;
  otherMedia = playing;
  updateAmbient();
}

/** Load the chosen sound / music packs when they change. */
async function applySoundPacks(force = false) {
  const s = state.settings;
  const key = `${s.soundPack || ''}|${s.musicPack || ''}`;
  if (!force && key === packsKey) return;
  packsKey = key;
  let soundsIn;
  soundsLoading = new Promise((resolve) => (soundsIn = resolve));
  const job = (async () => {
    try {
      await setSoundPacks(await withBuiltinPacks(await api.soundPacks()), s.soundPack, s.musicPack, soundsIn);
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

function profileRenderSettings(){
  const p=state.games.find(g=>g.id===state.rev5SelectedGame)?.customProfile||{};
  const s={...state.settings};
  for(const k of ['performanceMode','launcherResolution','launcherHz'])if(p[k]!==undefined)s[k]=p[k];
  applyRenderSettings(s);
}
let renderProfileTimer;
const scheduleProfileRender=()=>{clearTimeout(renderProfileTimer);renderProfileTimer=setTimeout(profileRenderSettings,180);};
on('rev5-profile',scheduleProfileRender);on('games',scheduleProfileRender);
function applySettings() {
  const s = state.settings;
  profileRenderSettings();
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
  document.body.classList.toggle('reduce-motion', !!s.reduceMotion || !!s.maxPerformance);
  syncEffects();
  document.documentElement.classList.toggle('font-sst', s.font === 'sst');
  applyAppearance();
  configureSound(s);
  applySoundPacks();
  updateAmbient();
  background.setMode((s.reduceMotion || s.maxPerformance) && s.background === 'animated' ? 'static' : s.background);
  heroBg.setMotion(s.heroMotion !== false && !s.reduceMotion);
  updateClocks();
}

function updateClocks() {
  const s = state.settings;
  const now = new Date();
  const text = now.toLocaleTimeString(language(), { hour: 'numeric', minute: '2-digit', hour12: !s.clock24 });
  document.querySelectorAll('[data-clock]').forEach((el) => {
    el.textContent = text;
    el.style.visibility = s.showClock === false ? 'hidden' : '';
  });
}

let awaySince = 0;

/*
 * A fresh audio output made ahead, not by the first button press (making an
 * audio context takes WebView2 8-20 ms: that press lagged), in the first idle
 * moment (right away it was a hitch in the return itself). Not while the
 * launcher still counts as asleep (it's called again when it wakes); before
 * its window has the focus again, a little later (the wake and the focus
 * arrive in either order).
 */
function warmAudio(tries = 0) {
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 300));
  idle(() => {
    probe('warmAudio', { asleep: !!state.asleep, focused: state.window.focused });
    if (state.asleep) return;
    if (state.window.focused === false) {
      if (tries < 10) setTimeout(() => warmAudio(tries + 1), 300);
      return;
    }
    unlockAudio();
  }, { timeout: 1500 });
}

let returnCandidate=false,returnFallback=0;
function syncLauncherEffects(){
  const gated=managedLauncherEffects(state)&&!launcherEffectsAllowed(state,document.hidden);
  const root=document.documentElement;
  if(gated&&!root.classList.contains('rev18-effects-paused')){
    for(const el of document.querySelectorAll('.fx-wave'))el.remove();
  }
  root.classList.toggle('rev18-effects-paused',gated);
  setFocusRingsParked(gated);
  setEffectsSleeping(gated||(!managedLauncherEffects(state)&&!!state.asleep));
}
function applyWindow() {
  // Back from a game (or anything else that kept the launcher in the background
  // for a while): start with a fresh audio output.
  if (state.window.focused === false) {
    clearTimeout(returnFallback);
    awaySince=awaySince||Date.now();
    returnCandidate ||= state.running.size>0;
  } else if (awaySince) {
    if(returnCandidate&&state.running.size&&Date.now()-awaySince>150){
      clearTimeout(returnFallback);
      returnFallback=setTimeout(()=>{if(!booting&&state.window.focused!==false)softReturnFromGame();},75);
    }
    returnCandidate=false;
    if (Date.now() - awaySince > 5000) {
      resetAudio();
      warmAudio();
    }
    awaySince = 0;
  }
  const windowed = !state.window.fullscreen;
  document.documentElement.classList.toggle('windowed', windowed);
  document.body.classList.toggle('windowed', windowed);
  // Pause the ambient music while another app (e.g. a game) has focus.
  updateAmbient();
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

let booting = true;
let bootHandler = null;
let quick = null;

async function main() {
  await loadState();
  // With controller passthrough the helper brings the controller's presses (see input.js).
  if (!state.settings.controllerPassthrough) useGamepadApi();
  appliedLanguage = state.settings.language || 'auto';
  await setLanguage(appliedLanguage);
  let reopen = null;
  try {
    reopen = JSON.parse(sessionStorage.getItem('reopen') || 'null');
    sessionStorage.removeItem('reopen');
  } catch {}
  loadDiscord();
  loadFriends();
  applySettings();
  applyWindow();
  syncLauncherEffects();
  background.init();
  installRev5();
  installPrewarming();
  watchFocusRings();
  initToasts();
  initFocusWave();

  const home = new HomeView(router);
  router.register(home);
  router.register(new LibraryView(router));
  router.register(new SettingsView(router));
  router.register(new HubView(router));
  router.register(new DownloadsView(router));
  router.register(new GalleryView(router));
  router.register(new StoreView(router));
  router.register(new StoreAppView(router));
  // A Steam game's page in the store (Options › View in Steam Store).
  on('open-store', (p) => p && p.appid && router.open('storeapp', { appid: String(p.appid) }));
  quick = new QuickMenu(router);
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
    // ✕ on what's focused: its ring answers the press, as on the PS5.
    if (action === 'confirm' && !(meta && meta.repeat)) { pressRing(); pulseConfirm(); }
    if (action === 'guide') {
      quick.toggle();
      return;
    }
    const o = topOverlay();
    if (o) {
      o.handle(action, meta);
      return;
    }
    const v = router.current;
    if (v && v.handle(action, meta)) return;
    if (action === 'back' && router.back()) sfx.back();
  });

  on('settings', applySettings);
  on('window', applyWindow);
  on('running',()=>{if(state.window.focused===false&&state.running.size)returnCandidate=true;});
  on('theme-music', updateAmbient);
  // In-game sleep: close the audio output (the next sound opens a fresh one).
  installEffects();
  syncLauncherEffects();
  for(const event of ['sleep','window','settings'])on(event,syncLauncherEffects);
  document.addEventListener('visibilitychange',syncLauncherEffects);
  on('sleep', (asleep) => (asleep ? resetAudio() : warmAudio()));
  on('clock', updateClocks);
  setInterval(updateClocks, 5000);

  // Guide button read natively (works for every controller type).
  api.on('pad:action', (a) => {
    const action = typeof a === 'string' ? a : a && a.action;
    if (action === 'guide') {
      // (While booting it goes to the boot screens: the cold boot asks for it.)
      externalAction('guide');
    } else if (action && ((state.passthrough && state.passthrough.enabled) || padFallback || passthroughStarting)) externalAction(action, { repeat: !!(a && a.repeat), kind: a && a.kind });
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
    api.padFallback(on).catch(() => {});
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
      useGamepadApi();
      setPadFallback(true);
      setGamepadProbe(() => {
        setPadFallback(false);
        setGamepadPolling(true);
      });
    } else if (!padFallback) {
      // Passthrough is off, or it couldn't start: the launcher reads controllers itself.
      // (Right after startup it isn't on yet either; then it is about to start.)
      const starting = state.settings.controllerPassthrough && st && !st.error && !['missing', 'nodriver', 'error', 'denied'].includes(st.viiper) && !['missing', 'denied', 'error'].includes(st.hidhide);
      passthroughStarting = starting;
      if (!starting) useGamepadApi();
      setGamepadPolling(true);
    }
    emit('passthrough');
  };
  api.on('passthrough:state', applyPassthrough);
  api.passthroughStatus().then(applyPassthrough).catch(() => {});
  initDualsense();
  // Requests from the in-game overlay ("Home", "Game Library", closing a game…),
  // and Home put back up when a game closes. Coming from a game, the page
  // comes in with a transition (arriveFromGame).
  let lastExit = null;
  on('game-exited', (e) => (lastExit = { id: e.id, at: Date.now() }));
  api.on('navigate', (nav) => {
    if (!nav || booting) return;
    clearTimeout(returnFallback);
    const exited = lastExit && Date.now() - lastExit.at < 6000 ? lastExit.id : null;
    const playing = [...state.running].find((id) => id !== exited) || null;
    const gameId = exited || playing;
    if (exited) lastExit = null;
    while (topOverlay()) topOverlay().close();
    if (nav.view === 'home') router.home(nav.params || {});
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
      ? waitForHandoffPaint().then(() =>
          // (Its window is gone within a few ms of being told; the call itself
          // returns later, after the game's resumed.)
          Promise.race([api.launcherDrawn().catch(() => {}), new Promise((r) => setTimeout(r, 40))])
        )
      : null;
    if (gameId) {
      const game = state.games.find((g) => g.id === gameId);
      const tile = nav.view === 'home' ? document.querySelector('.home-view .tile.sel .tile-inner') : null;
      // From the in-game menu, the wave starts at the button pressed there (Home).
      // (With its picture up there, the in-game menu's window plays it: `covered`.)
      const from = nav.fromOverlay && !exited ? nav.from || { x: 0.5, y: 0.5 } : null;
      const under = !!nav.covered && !exited;
      arriveFromGame(game, { closed: !!exited, to: tile, from, frame: exited ? null : nav.frame || null, wait: revealed, under });
    }
  });

  installGameSessionNotifications({ state, on, pushNotification, t });
  on('gamepad', (e) => controllerNotice(e));

  setupDragDrop();
  window.__app = { router, state };
  startHitchLog(router);
  startDebug('main', router);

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
  const welcome = state.settings.welcomeScreen !== false && !reopen && !needSetup;
  // The PS5's cold boot: when Windows started the launcher (the Run key's
  // --autostart), not when it's opened by hand; and once when this intro is
  // new to the install (INTRO): a new install's first start, where it leads
  // into the setup's language step as a new PS5's first boot does, or the
  // first start after updating from an older version. Once per window.
  const introDue = (Number(state.settings.introSeen) || 0) < INTRO;
  const coldBoot = (state.settings.coldBootEveryStart !== false || !!state.info.autostart || introDue) && state.settings.coldBoot !== false && !reopen && !sessionStorage.getItem('coldBooted');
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
  if (resumeSetup === null) await Promise.race([Promise.all([soundsLoading, !reopen && state.settings.uiSounds !== false && ps5ChimeReady()]), sleep(2000)]);
  // The home screen is drawn behind the stage before its intro, so the intro
  // doesn't wait for it (css/boot.css): once the welcome screen has come in,
  // or at once when the intro follows in a moment.
  setTimeout(() => document.body.classList.add('views-ready'), welcome ? 1500 : 0);
  // Home is up: the controller's battery pops up under the clock, and only
  // then "Updating library" if the library is still being scanned. As on the
  // PS5, where Home's build-in lets notifications through as its hub comes
  // in (playBootIntro's settled; 1.5 s after the intro at most).
  let homeUp = false;
  const notifyHomeUp = () => {
    if (homeUp) return;
    homeUp = true;
    if (!needSetup && !reopen) padStatus();
    releaseProgress();
  };
  await runBoot({
    welcome,
    coldBoot,
    whatsNew,
    quiet: !!reopen,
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
      padStatus();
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

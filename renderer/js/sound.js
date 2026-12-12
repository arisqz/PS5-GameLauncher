// Synthesised UI sounds + an optional generative ambient pad (no audio files),
// and the player for game theme music.

import { probe } from './probe.js';
import { feel, configureHaptics } from './haptics.js';

let ctx = null;
let master = null;
let sfxBus = null;
let reverb = null;
let enabled = true;
let volume = 0.6;
const EXTRA_AUDIO_PREFIX = 'builtin:extra-audio-';
const audioAssetUrl = (file) => new URL(`../sounds/generated/${file}`, import.meta.url);
let availableAudio;
export function generatedAudioAvailable() {
  return availableAudio ??= fetch(audioAssetUrl('pack.json')).then((res) => res.ok ? res.json() : null).then((pack) => pack?.version === 1).catch(() => false);
}
const EXTRA_MUSIC=[['classic','Classic'],['azure','Azure'],['pulse','Pulse'],['crystal','Crystal'],['retro','Retro'],['minimal','Minimal']];
export const EXTRA_NAV=[
  ['windows','Default'],['classic','Classic'],['silk','Silk'],['click','Click'],
  ['glass','Glass'],['orbit','Orbit'],['console_soft','Console Soft'],
  ['console_digital','Console Digital'],['velvet','Velvet'],['mist','Mist'],
  ['ripple','Ripple'],['muted','Muted'],
];
const navKeys=new Set(['move','tick','tab','slider','type','kbMove','kbPanel']);
const navBuffers=new Map();
let extraNav='windows', lastExtraNav=-Infinity;
function extraCue(id){
  if(id==='windows'||id==='muted'||!EXTRA_NAV.some(([key])=>key===id))return null;
  if(!navBuffers.has(id)){
    const file=id==='classic'?'classic_select.ogg':`nav_${id}.ogg`;
    const pending=generatedAudioAvailable().then((available) => available ? loadBuffer(EXTRA_AUDIO_PREFIX+'nav',file) : null).catch(()=>{navBuffers.delete(id);return null;});
    navBuffers.set(id,pending);
    pending.then(buffer=>{if(buffer&&navBuffers.get(id)===pending)navBuffers.set(id,buffer);});
  }
  return navBuffers.get(id);
}
export async function previewExtraNav(id){
  if(!enabled||!volume)return;
  const buffer=await extraCue(id);
  if(buffer&&enabled&&volume&&extraNav===id)playBuffer(buffer,.45);
}
function playExtraNav(key){
  if(!navKeys.has(key)||extraNav==='windows')return false;
  if(!enabled||!volume||extraNav==='muted')return true;
  const buffer=navBuffers.get(extraNav);
  if(!buffer||typeof buffer.then==='function')return false;
  const now=performance.now();
  if(now-lastExtraNav>=70){lastExtraNav=now;playBuffer(buffer,.45);}
  return true;
}

/**
 * The audio graph mixes at the output device's rate, and every decoded sound is
 * kept at it. A device set to 96 or 192 kHz made that 2-4 times the memory
 * (29 MB for a Steam Deck sound pack at 192 kHz) and the work, for nothing
 * anyone can hear (the sounds are 44.1/48 kHz). There it mixes at half the
 * device's rate (48 kHz at least), and Chromium converts for the device.
 *
 * Not lower: Chromium opens the device with the graph's buffer size in frames
 * (10 ms of the graph's rate), and when that lands on the device's smallest
 * period (2.5 ms: 480 frames at 192 kHz, i.e. a 48 kHz graph), it switches the
 * device's whole Windows audio engine to it. Every app's sound blipped at that
 * switch (on opening the launcher and on closing it). Half the rate asks for
 * 5 ms, which leaves the engine alone with the same 10 ms buffer.
 */
// (Once the device's rate is known, the graph is made at its rate straight
// away: making an audio context takes WebView2 8-20 ms, so not twice.)
let graphRate = 0;
function newContext() {
  const t0 = performance.now();
  const c = makeContext();
  probe('audioContext', { ms: Math.round((performance.now() - t0) * 100) / 100, rate: c.sampleRate });
  return c;
}
function makeContext() {
  if (graphRate) return new AudioContext({ sampleRate: graphRate });
  const c = new AudioContext();
  if (c.sampleRate <= 48000) return c;
  graphRate = Math.max(48000, c.sampleRate / 2);
  c.close().catch(() => {});
  return new AudioContext({ sampleRate: graphRate });
}

function ensure() {
  if (!ctx) {
    ctx = newContext();
    master = ctx.createGain();
    master.gain.value = 1;
    master.connect(ctx.destination);
    sfxBus = ctx.createGain();
    sfxBus.gain.value = volume;
    sfxBus.connect(master);
    reverb = makeReverb(2.6);
    const wet = ctx.createGain();
    wet.gain.value = 0.22;
    reverb.connect(wet).connect(master);
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

// The reverb's decaying noise, made once per rate (a fresh graph reuses it).
const reverbNoise = new Map();
function makeReverb(seconds) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  const key = `${ctx.sampleRate}:${seconds}`;
  let noise = reverbNoise.get(key);
  if (!noise) {
    noise = [0, 1].map(() => {
      const d = new Float32Array(len);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.2);
      return d;
    });
    reverbNoise.set(key, noise);
  }
  noise.forEach((d, c) => buf.copyToChannel(d, c));
  const conv = ctx.createConvolver();
  conv.buffer = buf;
  return conv;
}

function tone({ freq, to, type = 'sine', dur = 0.08, gain = 0.2, attack = 0.003, delay = 0, wet = 0.4, filter = null }) {
  const c = ensure();
  const t = c.currentTime + delay;
  const osc = c.createOscillator();
  const g = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  let node = osc;
  if (filter) {
    const f = c.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = filter;
    osc.connect(f);
    node = f;
  }
  node.connect(g);
  g.connect(sfxBus);
  if (wet > 0) {
    const w = c.createGain();
    w.gain.value = wet;
    g.connect(w).connect(reverb);
  }
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

function noise({ dur = 0.3, gain = 0.08, from = 400, to = 4000, q = 1.2, delay = 0 }) {
  const c = ensure();
  const t = c.currentTime + delay;
  const len = Math.floor(c.sampleRate * dur);
  const buf = c.createBuffer(1, len, c.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  const src = c.createBufferSource();
  src.buffer = buf;
  const f = c.createBiquadFilter();
  f.type = 'bandpass';
  f.Q.value = q;
  f.frequency.setValueAtTime(from, t);
  f.frequency.exponentialRampToValueAtTime(to, t + dur);
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + dur * 0.35);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f).connect(g).connect(sfxBus);
  const w = c.createGain();
  w.gain.value = 0.3;
  g.connect(w).connect(reverb);
  src.start(t);
}

/* ------------------------------------------------------------------ */
/* Sound themes (Steam Deck Audio Loader packs)                        */
/* ------------------------------------------------------------------ */

// Which pack file plays for which UI sound; the first file the pack has wins.
// The PS5's own sounds (sounds/ps5, see ps5Sounds()) go by the names of its
// psfx_* sounds, a Steam Deck Audio Loader pack's by the Deck's.
const PACK_SOUNDS = {
  move: ['focus_move.wav', 'deck_ui_navigation.wav'],
  tick: ['focus_move.wav', 'deck_ui_tile_scroll.wav', 'deck_ui_navigation.wav'],
  select: ['enter.wav', 'deck_ui_default_activation.wav', 'confirmation_positive.wav'],
  back: ['cancel.wav', 'deck_ui_out_of_game_detail.wav', 'deck_ui_hide_modal.wav'],
  toggleOn: ['switch_on.wav', 'deck_ui_switch_toggle_on.wav'],
  toggleOff: ['switch_off.wav', 'deck_ui_switch_toggle_off.wav', 'deck_ui_switch_toggle_on.wav'],
  bump: ['cannot_move_focus.wav', 'deck_ui_bumper_end_02.wav', 'bumper_end.wav'],
  open: ['open_dialog.wav', 'deck_ui_show_modal.wav'],
  close: ['cancel.wav', 'deck_ui_hide_modal.wav'],
  menuIn: ['open_control_center.wav', 'deck_ui_side_menu_fly_in.wav', 'deck_ui_show_modal.wav'],
  menuOut: ['close_control_center.wav', 'deck_ui_side_menu_fly_out.wav', 'deck_ui_hide_modal.wav'],
  notify: ['informative_toasts_something_to_read.wav', 'deck_ui_toast.wav'],
  message: ['informative_toasts_something_to_read.wav', 'deck_ui_message_toast.wav', 'deck_ui_toast.wav'],
  launch: ['enter.wav', 'deck_ui_launch_game.wav'],
  error: ['error.wav', 'confirmation_negative.wav'],
  tab: ['change_space.wav', 'deck_ui_tab_transition_01.wav'],
  detailIn: ['enter.wav', 'deck_ui_into_game_detail.wav'],
  sliderUp: ['slider_level_meter.wav', 'deck_ui_slider_up.wav'],
  sliderDown: ['slider_level_meter.wav', 'deck_ui_slider_down.wav'],
  type: ['text_input.wav', 'deck_ui_typing.wav'],
  // Only the PS5 has these; other themes play the nearest one above.
  optionsOpen: ['open_option_menu.wav'],
  optionsClose: ['close_option_menu.wav'],
  errorDialog: ['open_error_dialog.wav'],
  yes: ['yes_in_dialog.wav'],
  no: ['no_in_dialog.wav'],
  checkOn: ['checkbox_on.wav'],
  checkOff: ['checkbox_off.wav'],
  kbMove: ['focus_move_in_keyboard.wav'],
  kbBack: ['backspace.wav'],
  kbOpen: ['open_osk.wav'],
  kbPanel: ['change_panel.wav'],
  screenshot: ['take_screenshot.wav'],
  partyJoin: ['join_party.wav'],
  partyLeave: ['leave_party.wav'],
  toastAction: ['interactive_toasts_something_to_do.wav'],
  toastError: ['error_toasts_something_is_broken.wav'],
  trophy: ['trophy_toast.wav'],
  platinum: ['platinum_trophy_toast.wav', 'trophy_toast.wav'],
  neutral: ['neutral_in_dialog.wav'],
  kbError: ['error_in_text_box.wav'],
  home: ['open_home.wav'],
  logOut: ['log_out.wav'],
  boot: ['sfx_coldboot.wav'],
  initialBoot: ['sfx_initialboot.wav'],
  warmBoot: ['sfx_warmboot.wav'],
};

let pack = null; // { id, files: Set, ignore: Set, mappings, buffers: Map, gain }
let music = null; // { id, buffer, loop, gain }
let soundPackRequest=0;
// 'boot' while the boot screens are up, 'home' from Home on. own: the boot
// screens play the PS5's own onboarding track whatever music is chosen, even
// with the menu music off (the cold boot: nobody is signed in yet on a PS5).
let musicScene = 'home';
let sceneOwn = false;
const PS5_MUSIC = 'builtin:ps5-music';
// The PS5's own boot sounds, when this PC has them (sounds/ps5): its cold boot
// chime and its onboarding track ({ loop, gain, buffer }). Loaded for the boot
// screens only, let go at Home (the track is large).
let ps5Boot = null; // { chime, chimeGain, track }
let ps5BootLoad = null; // { chime: Promise, track: Promise }
// The PS5's own sounds for moments the chosen theme has none for (Home coming
// up), when this PC has them: key -> { buffer, gain }, loaded with the theme.
const PS5_FALLBACK = { home: 'open_home.wav' };
const ps5Fallback = new Map();

async function loadBuffer(id, file) {
  // A release's copy has the PS5's large sounds as Ogg Opus (pack.json's
  // "encoded": WAV name -> file, scripts/release-assets.js).
  if(id.startsWith(EXTRA_AUDIO_PREFIX)){
    const res = await fetch(audioAssetUrl(file));
    if(!res.ok)throw new Error(file);
    return ensure().decodeAudioData(await res.arrayBuffer());
  }
  if (id.startsWith('builtin:')) {
    const m = await ps5Sounds();
    if (m && m.encoded && m.encoded[file]) file = m.encoded[file];
  }
  const url = id.startsWith('builtin:') ? `sounds/ps5/${file}` : window.appUrl(`app://sounds/${encodeURIComponent(id)}/${encodeURIComponent(file)}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(file);
  return ensure().decodeAudioData(await res.arrayBuffer());
}

/**
 * Apply the chosen sound and music packs (ids from Settings, metadata from
 * api.soundPacks()). Missing or ignored sounds keep the built-in ones.
 * onSounds: called once the sound theme is in, before the music loads.
 */
export async function setSoundPacks(list, soundId, musicId, onSounds = () => {}) {
  const request=++soundPackRequest;
  const find = (id) => (id && list.find((p) => p.id === id)) || null;
  const sp = find(soundId);
  if (!sp) pack = null;
  else if (!pack || pack.id !== sp.id) {
    const next = { id: sp.id, files: new Set(sp.files), ignore: new Set(sp.ignore || []), mappings: sp.mappings || {}, buffers: new Map(), gain: dbToGain(sp.gainDb) };
    const wanted = new Set();
    for (const names of Object.values(PACK_SOUNDS)) for (const f of names) if (next.files.has(f)) wanted.add(f);
    for (const arr of Object.values(next.mappings)) if (Array.isArray(arr)) arr.forEach((f) => next.files.has(f) && wanted.add(f));
    await Promise.all([...wanted].map((f) => loadBuffer(sp.id, f).then((b) => next.buffers.set(f, b)).catch(() => {})));
    if(request===soundPackRequest)pack=next;
  }
  await loadPs5Fallback();
  onSounds();
  if(request!==soundPackRequest)return {sound:!!pack,music:!!music};
  const mp = find(musicId);
  const musicFile = mp && (mp.musicFile || mp.files.find((f) => /^menu_music\./i.test(f)));
  if (!musicFile) music = null;
  else if (!music || music.id !== mp.id) {
    try {
      const buffer=await loadBuffer(mp.id,musicFile);
      if(request===soundPackRequest)music={id:mp.id,buffer,loop:mp.loop||null,gain:dbToGain(mp.gainDb)};
    } catch {
      if(request===soundPackRequest)music=null;
    }
  }
  // (The PS5's music on the boot screens: its onboarding track there.)
  if (musicScene === 'boot' && music && music.id === PS5_MUSIC) await loadPs5Boot().track;
  return { sound: !!pack, music: !!music };
}

async function loadPs5Fallback() {
  const [m, boot] = await ps5BootSounds();
  await Promise.all(
    Object.entries(PS5_FALLBACK).map(async ([key, file]) => {
      if (packHas(key)) return ps5Fallback.delete(key);
      if (ps5Fallback.has(key)) return;
      const sidecar = key === 'home' && boot?.boot?.home === file;
      if (!m?.ui?.includes(file) && !sidecar) return;
      const buffer = await loadBuffer('builtin:ps5', file).catch(() => null);
      if (buffer) ps5Fallback.set(key, { buffer, gain: dbToGain(m?.uiGainDb ?? boot?.uiGainDb) });
    })
  );
}

/** Play a sound's buffer at a gain, `delay` seconds from now (on the audio clock). */
function playBuffer(buffer, gain, delay = 0) {
  const c = ensure();
  const src = c.createBufferSource();
  const g = c.createGain();
  src.buffer = buffer;
  g.gain.value = gain;
  src.connect(g).connect(sfxBus);
  src.start(c.currentTime + delay);
}

async function loadLooseBootAudio(stem) {
  for (const ext of ['ogg', 'wav']) {
    const buffer = await loadBuffer('builtin:ps5', stem + '.' + ext).catch(() => null);
    if (buffer) return buffer;
  }
  return null;
}

let ps5BootMeta = null;
function ps5BootSounds() {
  if (!ps5BootMeta) ps5BootMeta = fetch('sounds/ps5/boot-pack.json')
    .then(r => r.ok ? r.json() : null).catch(() => null);
  return Promise.all([ps5Sounds(), ps5BootMeta]);
}

function loadPs5Boot() {
  if (!ps5BootLoad) {
    const box = (ps5Boot = { chime: null, chimeGain: 1, track: null });
    let chime, track;
    ps5BootLoad = {
      get chime() {
        return chime ??= ps5BootSounds().then(async ([full, boot]) => {
          const m = boot?.boot?.cold ? boot : full;
          const name = m?.boot?.cold;
          box.chime = (name ? await loadBuffer('builtin:ps5', name).catch(() => null) : null)
            || await loadLooseBootAudio('sfx_coldboot');
          box.chimeGain = dbToGain(m?.uiGainDb);
        });
      },
      get track() {
        return track ??= ps5BootSounds().then(async ([full, boot]) => {
          const t = boot?.music?.onboarding || full?.music?.onboarding;
          const buffer = (t?.file ? await loadBuffer('builtin:ps5', t.file).catch(() => null) : null)
            || await loadLooseBootAudio('bgm_onboarding');
          if (buffer) box.track = { loop: t || null, gain: dbToGain(t?.gainDb), buffer };
        });
      },
    };
  }
  return ps5BootLoad;
}

/** Resolves once the PS5's cold boot chime has loaded (or isn't on this PC). */
export function ps5ChimeReady() {
  return loadPs5Boot().chime;
}

/**
 * The menu music's place: 'boot' for the boot screens (the cold boot and the
 * user select), or 'home'. own: they play the PS5's onboarding track whatever
 * music is chosen and whether the menu music is on (the cold boot); otherwise
 * only with the PS5's music chosen. Loads it first; the next setAmbient
 * crossfades. Home lets the PS5's boot sounds go again.
 */
export async function setMusicScene(scene, { own = false } = {}) {
  musicScene = scene;
  sceneOwn = scene === 'boot' && own;
  if (scene !== 'boot') {
    ps5Boot = null;
    ps5BootLoad = null;
  } else if (own || (music && music.id === PS5_MUSIC)) await loadPs5Boot().track;
}

/** The boot screens play the PS5's onboarding track whatever the menu music setting (the cold boot's). */
export function ps5BootMusic() {
  return musicScene === 'boot' && sceneOwn && !!(ps5Boot && ps5Boot.track);
}

/** The track the menu music plays now: { key, buffer, loop, gain, boot }. */
function musicTrack() {
  const t = musicScene === 'boot' && ps5Boot && ps5Boot.track;
  if (t && (sceneOwn || (music && music.id === PS5_MUSIC))) return { key: 'ps5:boot', buffer: t.buffer, loop: t.loop, gain: t.gain, boot: true };
  return music ? { key: music.id, buffer: music.buffer, loop: music.loop, gain: music.gain, boot: false } : null;
}

/** The sound pack in use (id), or null for the built-in sounds. */
export function soundPackId() {
  return pack ? pack.id : null;
}

export function hasMusicPack() {
  return !!music;
}

/** Play the pack's version of a UI sound. Returns false when the built-in one should play. */
function packSound(key) {
  if (!pack) return false;
  for (const name of PACK_SOUNDS[key] || []) {
    if (pack.ignore.has(name)) continue;
    const mapped = pack.mappings[name];
    const pick = Array.isArray(mapped) && mapped.length ? mapped[Math.floor(Math.random() * mapped.length)] : name;
    const buf = pack.buffers.get(pick) || pack.buffers.get(name);
    if (!buf) continue;
    const c = ensure();
    const src = c.createBufferSource();
    src.buffer = buf;
    if (pack.gain === 1) src.connect(sfxBus);
    else {
      const g = c.createGain();
      g.gain.value = pack.gain;
      src.connect(g).connect(sfxBus);
    }
    src.start();
    return true;
  }
  return false;
}

/** Whether the theme in use has its own sound for this (the PS5's own events). */
function packHas(key) {
  return !!pack && (PACK_SOUNDS[key] || []).some((name) => !pack.ignore.has(name) && pack.buffers.has(name));
}

function dbToGain(db) {
  return db ? Math.pow(10, db / 20) : 1;
}

/* The PS5's own sounds ------------------------------------------------
 * scripts/ps5-sounds.js makes sounds/ps5/ from a PS5 firmware dump (Sony's
 * sounds: they stay on the PC they were made on, out of git). With them,
 * Settings offers its UI sounds as the "PlayStation 5" theme (and the 30th
 * Anniversary PS1-PS4 cursor sounds as themes of their own), and its
 * home-screen music. */
let ps5Meta = null;
export function ps5Sounds() {
  if (!ps5Meta) ps5Meta = fetch('sounds/ps5/pack.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return ps5Meta;
}

const PS5_THEMES = [
  ['ps5', 'PlayStation 5', ''],
  ['ps5-ps1', 'PlayStation (30th Anniversary)', '1_'],
  ['ps5-ps2', 'PlayStation 2 (30th Anniversary)', '2_'],
  ['ps5-ps3', 'PlayStation 3 (30th Anniversary)', '3_'],
  ['ps5-ps4', 'PlayStation 4 (30th Anniversary)', '4_'],
];

/** The installed packs, after the PS5's own when this copy has them. */
export async function withBuiltinPacks(list) {
  const m = await ps5Sounds();
  const extraTracks = (await generatedAudioAvailable() ? EXTRA_MUSIC : []).map(([id,name])=>{
    const file=`music_${id}.ogg`;
    return {id:EXTRA_AUDIO_PREFIX+'music-'+id,name:name,author:'Synthesized',builtin:true,music:true,files:[file],musicFile:file,gainDb:-3.74};
  });
  if (!m) return [...list,...extraTracks];
  const files = [...m.ui, ...Object.values(m.boot || {})];
  const out = PS5_THEMES.filter(([, , pre]) => !pre || files.includes(`${pre}focus_move.wav`)).map(([id, name, pre]) => ({
    id: `builtin:${id}`,
    name,
    author: 'PS5 system',
    builtin: true,
    ui: true,
    files,
    gainDb: m.uiGainDb,
    // The 30th Anniversary themes change the cursor, accept and back sounds only.
    mappings: pre ? Object.fromEntries(['focus_move', 'enter', 'cancel'].map((k) => [`${k}.wav`, [`${pre}${k}.wav`]])) : {},
  }));
  const home = m.music && m.music.home;
  if (home) out.push({ id: PS5_MUSIC, name: 'PlayStation 5', author: 'PS5 system', builtin: true, music: true, files: [home.file], musicFile: home.file, loop: home, gainDb: home.gainDb });
  return [...out, ...list, ...extraTracks];
}

let lastMove = 0;
let lastError = 0;

export const sfx = {
  // The PS5's own events: other themes play the nearest everyday sound.
  optionsOpen(sub = false) {
    if (!enabled) return;
    if (!packHas('optionsOpen')) return this.open();
    // (A side menu's own sound is its row's accept.)
    if (!sub) packSound('optionsOpen');
  },
  optionsClose(sub = false) {
    if (!enabled) return;
    if (!sub && packSound('optionsClose')) return;
    this.back();
  },
  errorDialog() {
    if (!enabled || packSound('errorDialog')) return;
    this.error();
  },
  yes() {
    if (!enabled || packSound('yes')) return;
    this.select();
  },
  no() {
    if (!enabled || packSound('no')) return;
    this.back();
  },
  check(on = true) {
    if (!enabled || packSound(on ? 'checkOn' : 'checkOff')) return;
    this.toggle(on);
  },
  kbMove() {
    if (!enabled) return;
    if (!packHas('kbMove')) return this.move();
    const now = performance.now();
    if (now - lastMove < 28) return;
    lastMove = now;
    packSound('kbMove');
  },
  kbBack() {
    if (!enabled || packSound('kbBack')) return;
    this.type();
  },
  kbOpen() {
    if (!enabled || packSound('kbOpen')) return;
    this.open();
  },
  kbPanel() {
    if (!enabled || packSound('kbPanel')) return;
    this.tab();
  },
  screenshot() {
    if (!enabled || packSound('screenshot')) return;
    this.select();
  },
  partyJoin() {
    if (!enabled || packSound('partyJoin')) return;
    this.select();
  },
  partyLeave() {
    if (!enabled || packSound('partyLeave')) return;
    this.back();
  },
  toastAction() {
    if (!enabled || packSound('toastAction')) return;
    this.message();
  },
  // A trophy's pop-up (a Steam achievement unlocked): the platinum's for the
  // one that completes the game.
  trophy(complete = false) {
    if (!enabled || packSound(complete ? 'platinum' : 'trophy')) return;
    this.notify();
  },
  toastError() {
    // (The error tone that just played for the same failure is enough.)
    if (!enabled || performance.now() - lastError < 400) return;
    if (packSound('toastError')) return;
    this.notify();
  },
  // A dialog's neutral button (an OK that only closes it).
  neutral() {
    if (!enabled || packSound('neutral')) return;
    this.select();
  },
  // The keyboard: a key that can't be used, or no room for more text.
  kbError() {
    if (!enabled || packSound('kbError')) return;
    this.bump();
  },
  // The home screen's start-up animation (after the welcome screen, or the boot).
  home() {
    if (!enabled || packSound('home')) return;
    // (The PS5's own when the theme has none and this PC has it.)
    const f = ps5Fallback.get('home');
    if (f) playBuffer(f.buffer, f.gain);
  },
  logOut() {
    if (!enabled || packSound('logOut')) return;
    this.back();
  },
  initialBoot() {
    if (!enabled || packSound('initialBoot')) return;
    this.boot();
  },
  startup(initial = false) {
    if (!enabled) return;
    const chime = ps5Boot?.chime;
    if (chime) playBuffer(chime, ps5Boot.chimeGain);
    else if (initial) this.initialBoot();
    else this.boot();
  },
  // The cold boot: the PS5's own chime whatever the sound theme, when this PC
  // has it (ps5ChimeReady), else the theme's start-up sound; `delay` s from now.
  coldBoot(delay = 0) {
    if (!enabled) return;
    const chime = ps5Boot && ps5Boot.chime;
    if (chime) playBuffer(chime, ps5Boot.chimeGain, delay);
    else setTimeout(() => this.boot(), delay * 1000);
  },
  warmBoot() {
    if (!enabled || packSound('warmBoot')) return;
    this.boot();
  },
  move() {
    if (!enabled) return;
    const now = performance.now();
    if (now - lastMove < 28) return;
    lastMove = now;
    if (packSound('move')) return;
    tone({ freq: 2350, dur: 0.035, gain: 0.07, wet: 0.15 });
    tone({ freq: 1175, type: 'triangle', dur: 0.06, gain: 0.05, wet: 0.2 });
  },
  tick() {
    if (!enabled || packSound('tick')) return;
    tone({ freq: 1900, dur: 0.03, gain: 0.05, wet: 0.1 });
  },
  select() {
    if (!enabled || packSound('select')) return;
    tone({ freq: 1318.5, dur: 0.12, gain: 0.09, wet: 0.35 });
    tone({ freq: 1975.5, dur: 0.18, gain: 0.07, delay: 0.045, wet: 0.45 });
  },
  back() {
    if (!enabled || packSound('back')) return;
    tone({ freq: 1046.5, dur: 0.09, gain: 0.08, wet: 0.3 });
    tone({ freq: 784, dur: 0.14, gain: 0.07, delay: 0.04, wet: 0.35 });
  },
  toggle(on = true) {
    if (!enabled || packSound(on ? 'toggleOn' : 'toggleOff')) return;
    tone({ freq: 1567.98, dur: 0.07, gain: 0.08, type: 'triangle', wet: 0.2 });
  },
  bump() {
    if (!enabled || packSound('bump')) return;
    tone({ freq: 190, to: 120, dur: 0.12, gain: 0.16, type: 'sine', wet: 0.05 });
  },
  open() {
    if (!enabled || packSound('open')) return;
    noise({ dur: 0.38, gain: 0.05, from: 300, to: 3200 });
    tone({ freq: 880, dur: 0.22, gain: 0.05, delay: 0.08, wet: 0.6 });
    tone({ freq: 1318.5, dur: 0.3, gain: 0.04, delay: 0.14, wet: 0.7 });
  },
  close() {
    if (!enabled || packSound('close')) return;
    noise({ dur: 0.3, gain: 0.04, from: 2800, to: 400 });
  },
  notify() {
    if (!enabled || packSound('notify')) return;
    tone({ freq: 1760, dur: 0.25, gain: 0.07, wet: 0.6 });
    tone({ freq: 2349.3, dur: 0.4, gain: 0.06, delay: 0.09, wet: 0.7 });
  },
  launch() {
    if (!enabled || packSound('launch')) return;
    noise({ dur: 1.2, gain: 0.05, from: 200, to: 6000, q: 0.8 });
    [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((f, i) => tone({ freq: f, dur: 0.9, gain: 0.05, delay: i * 0.07, wet: 0.8, type: 'triangle', filter: 4000 }));
  },
  boot() {
    if (!enabled || packSound('boot')) return;
    [261.63, 392, 523.25, 659.25, 987.77].forEach((f, i) => tone({ freq: f, dur: 2.8, gain: 0.035, attack: 0.6, delay: i * 0.12, wet: 1, type: 'sine' }));
  },
  menuIn() {
    if (!enabled || packSound('menuIn')) return;
    this.open();
  },
  menuOut() {
    if (!enabled || packSound('menuOut')) return;
    this.close();
  },
  message() {
    if (!enabled || packSound('message')) return;
    this.notify();
  },
  tab() {
    if (!enabled || packSound('tab')) return;
    this.select();
  },
  detailIn() {
    if (!enabled || packSound('detailIn')) return;
    this.select();
  },
  slider(up = true) {
    if (!enabled || packSound(up ? 'sliderUp' : 'sliderDown')) return;
    this.tick();
  },
  type() {
    if (!enabled || packSound('type')) return;
    this.tick();
  },
  error() {
    if (!enabled) return;
    lastError = performance.now();
    if (packSound('error')) return;
    tone({ freq: 330, dur: 0.16, gain: 0.1, type: 'triangle', wet: 0.2 });
    tone({ freq: 247, dur: 0.22, gain: 0.1, type: 'triangle', delay: 0.11, wet: 0.2 });
  },
};

/* The PS5 plays a haptic with many of its sounds (haptics.js), whichever sound
 * theme is in use and whether or not UI sounds are on; by the sound's name.
 * Only the outermost call counts (a missing sound falls back to another). */
const HAPTICS = {
  move: 'focus_move',
  tick: 'focus_move',
  select: 'enter',
  launch: 'enter',
  detailIn: 'enter',
  back: 'cancel',
  close: 'cancel',
  bump: 'cannot_move_focus',
  open: 'open_dialog',
  menuIn: 'open_control_center',
  menuOut: 'close_control_center',
  notify: 'informative_toasts_something_to_do',
  message: 'informative_toasts_something_to_do',
  toastAction: 'interactive_toasts_something_to_do',
  toastError: 'error_toasts_something_is_broken',
  error: 'error',
  errorDialog: 'open_error_dialog',
  tab: 'change_space',
  slider: 'slider_level_meter',
  type: 'text_input',
  kbMove: 'focus_move_in_keyboard',
  kbBack: 'backspace',
  kbPanel: 'change_panel',
  screenshot: 'take_screenshot',
  toggle: (on = true) => (on ? 'switch_on' : 'switch_off'),
  check: (on = true) => (on ? 'checkbox_on' : 'checkbox_off'),
};
let inSfx = 0;
for (const [key, fn] of Object.entries(sfx)) {
  sfx[key] = function (...args) {
    if (inSfx === 0) {
      const h = HAPTICS[key];
      feel(typeof h === 'function' ? h(...args) : h);
    }
    inSfx++;
    try {
      if(playExtraNav(key))return;
      return fn.apply(this, args);
    } finally {
      inSfx--;
    }
  };
}

export function configureSound(s) {
  const { uiSounds, uiVolume } = s;
  configureHaptics(s);
  enabled = uiSounds !== false;
  volume = Math.max(0, Math.min(1, (uiVolume ?? 60) / 100));
  const next=EXTRA_NAV.some(([id])=>id===s.navigationTone)?s.navigationTone:'windows';
  if(next!==extraNav){extraNav=next;lastExtraNav=-Infinity;}
  if(enabled&&volume)extraCue(extraNav);
  if (sfxBus) sfxBus.gain.setTargetAtTime(volume, ctx.currentTime, 0.05);
}

/* ------------------------------------------------------------------ */
/* Ambient pad                                                         */
/* ------------------------------------------------------------------ */

const CHORDS = [
  [146.83, 220, 277.18, 329.63], // Dmaj9-ish
  [123.47, 185, 246.94, 293.66], // Bm7
  [110, 164.81, 220, 277.18], // A
  [130.81, 196, 246.94, 329.63], // Cmaj7
];

let amb = null;
let musicPosition = null; // Retained across focus loss and audio-output resets.

function rememberMusicPosition() {
  if (!amb || !amb.buffer || !ctx) return;
  const duration = amb.buffer.duration;
  let at = amb.offset + Math.max(0, ctx.currentTime - amb.startedAt);
  // (A track with loop points plays its start once, then goes round between them.)
  const l = amb.loop;
  if (l && l.loopEnd > l.loopStart) {
    if (at > l.loopEnd) at = l.loopStart + ((at - l.loopStart) % (l.loopEnd - l.loopStart));
  } else at = duration > 0 ? at % duration : 0;
  musicPosition = { buffer: amb.buffer, offset: Math.min(at, duration) };
}

function stopAmbient(fade = 0.8) {
  if (!amb) return;
  probe('ambientStop');
  rememberMusicPosition();
  const a = amb;
  amb = null;
  a.out.gain.setTargetAtTime(0.0001, ctx.currentTime, fade);
  clearInterval(a.timer);
  clearInterval(a.sparkle);
  setTimeout(() => a.voices.forEach((v) => v.forEach((o) => o.stop())), fade * 5000);
}

/**
 * The menu music fades out at once (inaudible in about 0.7 s) and starts from
 * its beginning next time: the boot screens are done, Home's music follows.
 */
export function fadeOutMusic() {
  stopAmbient(0.14);
  musicPosition = null;
}

export function setAmbient(on, vol = 0.35) {
  if (!on) {
    stopAmbient();
    return;
  }
  const c = ensure();
  // The track changed (a music pack finished loading, or was switched, or Home
  // took over from the boot screens' track): crossfade.
  const cur = musicTrack();
  const track = cur ? cur.key : null;
  if (amb && amb.track !== track) stopAmbient();
  if (amb) {
    amb.out.gain.setTargetAtTime(cur ? vol * cur.gain : vol * 0.5, c.currentTime, 0.5);
    return;
  }
  const out = c.createGain();
  out.gain.value = 0.0001;
  out.connect(master);
  if (cur) {
    const src = c.createBufferSource();
    src.buffer = cur.buffer;
    src.loop = true;
    if (cur.loop && cur.loop.loopEnd > cur.loop.loopStart) {
      src.loopStart = cur.loop.loopStart;
      src.loopEnd = cur.loop.loopEnd;
    }
    src.connect(out);
    // Buffer sources are single-use. Recreate one at the paused offset rather
    // than restarting the track, even when resetAudio rebuilt the context.
    // (Another track's place is let go: it may hold the boot track.)
    const offset = musicPosition?.buffer === cur.buffer ? musicPosition.offset : 0;
    musicPosition = null;
    src.start(0, offset);
    amb = { out, voices: [[src]], timer: null, sparkle: null, track, buffer: cur.buffer, loop: cur.loop, offset, startedAt: c.currentTime };
    // The PS5's tracks come in at their full level from their first note, as on
    // the PS5 (they open softly by themselves); otherwise the music fades in.
    if ((cur.boot || cur.key === PS5_MUSIC) && offset === 0) out.gain.setValueAtTime(vol * cur.gain, c.currentTime);
    else out.gain.setTargetAtTime(vol * cur.gain, c.currentTime, 1.2);
    return;
  }
  musicPosition = null;
  const wet = c.createGain();
  wet.gain.value = 0.6;
  out.connect(wet).connect(reverb);
  const lp = c.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 900;
  lp.Q.value = 0.4;
  lp.connect(out);
  const lfo = c.createOscillator();
  const lfoGain = c.createGain();
  lfo.frequency.value = 0.05;
  lfoGain.gain.value = 380;
  lfo.connect(lfoGain).connect(lp.frequency);
  lfo.start();

  const voices = [];
  const gains = [];
  for (let i = 0; i < 4; i++) {
    const g = c.createGain();
    g.gain.value = 0.05;
    g.connect(lp);
    const oscs = [-6, 6].map((det) => {
      const o = c.createOscillator();
      o.type = i === 0 ? 'sine' : 'triangle';
      o.detune.value = det;
      o.frequency.value = CHORDS[0][i];
      o.connect(g);
      o.start();
      return o;
    });
    voices.push(oscs);
    gains.push(g);
  }
  voices.push([lfo]);
  let step = 0;
  const change = () => {
    step = (step + 1) % CHORDS.length;
    const t = c.currentTime;
    CHORDS[step].forEach((f, i) => voices[i].forEach((o) => o.frequency.setTargetAtTime(f, t, 1.6)));
  };
  const sparkle = () => {
    const chord = CHORDS[step];
    const f = chord[Math.floor(Math.random() * chord.length)] * (Math.random() < 0.5 ? 4 : 8);
    const t = c.currentTime;
    const o = c.createOscillator();
    const g = c.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.018, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 2.4);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + 2.5);
  };
  amb = { out, voices, timer: setInterval(change, 9000), sparkle: setInterval(sparkle, 2300), track: null };
  out.gain.setTargetAtTime(vol * 0.5, c.currentTime, 1.5);
}

/* ------------------------------------------------------------------ */
/* Game theme music (thememusic.js decides what plays)                 */
/* ------------------------------------------------------------------ */

// A song is streamed from an audio element routed through the audio graph (its
// own gain, then the theme's), not decoded up front: decoding a whole song took
// over a second before the first note.
const THEME_FADE_IN = 1.6;
const THEME_FADE_OUT = 0.9;
const THEME_LOOP_FADE = 2.5; // the song crossfades into its own start where it loops
const THEME_MAX = 120; // s of a song played before it goes round again
let outgoingThemes = new Set();
let theme = null; // { key, url, out, timer, voices: [{ el, src, g }] }
let onThemeLost = null;

/**
 * Fade a theme in (and keep it looping); whatever played before fades out.
 * url: the song (a blob: URL). offset: where to start (picking up after a pause).
 */
export function playTheme(key, url, vol, { offset = 0, fadeIn = THEME_FADE_IN, fadeOut = THEME_FADE_OUT } = {}) {
  const c = ensure();
  if (theme && theme.key === key) {
    theme.out.gain.setTargetAtTime(vol, c.currentTime, 0.3);
    return;
  }
  stopTheme(fadeOut);
  const out = c.createGain();
  out.gain.value = vol;
  out.connect(master);
  theme = { key, url, out, timer: null, voices: [] };
  themeVoice(theme, offset, fadeIn);
}

/** One round of the loop, from `offset` into the song to its end (or THEME_MAX). */
function themeVoice(th, offset, fadeIn) {
  const c = ctx;
  const el = new Audio(th.url);
  el.preload = 'auto';
  const src = c.createMediaElementSource(el);
  const g = c.createGain();
  g.gain.value = 0;
  src.connect(g).connect(th.out);
  const v = { el, src, g };
  th.voices.push(v);
  el.addEventListener(
    'loadedmetadata',
    () => {
      if (theme !== th || ctx !== c) return dropVoice(v);
      const end = Math.min(el.duration || THEME_MAX, THEME_MAX);
      const from = offset % end;
      if (from) el.currentTime = from;
      el.play().catch(() => {});
      const t = c.currentTime;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(1, t + Math.min(fadeIn, (end - from) / 4));
      // The next round starts at the top of the song while this one fades out.
      const xf = Math.min(THEME_LOOP_FADE, end / 4, (end - from) / 2);
      th.timer = setTimeout(() => {
        if (theme !== th || ctx !== c) return;
        fadeVoice(v, xf);
        setTimeout(()=>{th.voices=th.voices.filter(x=>x!==v);},xf*1000+150);
        themeVoice(th, 0, xf);
      }, Math.max(0, (end - from - xf) * 1000));
    },
    { once: true }
  );
}

function fadeVoice(v, secs) {
  if (ctx) {
    const t = ctx.currentTime;
    v.g.gain.cancelScheduledValues(t);
    v.g.gain.setValueAtTime(v.g.gain.value, t);
    v.g.gain.linearRampToValueAtTime(0, t + secs);
  }
  setTimeout(() => dropVoice(v), secs * 1000 + 100);
}

function dropVoice(v) {
  v.el.pause();
  v.el.removeAttribute('src');
  v.el.load();
  try {
    v.src.disconnect();
  } catch {}
}

/** Fade the theme out quickly; where it was (s into the song), to pick up from there. */
export function pauseTheme() {
  const th = theme;
  if (!th) return 0;
  const cur = th.voices[th.voices.length - 1];
  const pos = cur ? cur.el.currentTime || 0 : 0;
  stopTheme(0.35);
  return pos;
}

export function stopTheme(fade = THEME_FADE_OUT) {
  const th = theme;
  theme = null;
  if(fade===0){for(const old of outgoingThemes){old.voices.forEach(dropVoice);try{old.out.disconnect();}catch{}}outgoingThemes.clear();}
  if (!th) return;
  clearTimeout(th.timer);
  if (!ctx) return th.voices.forEach(dropVoice);
  const t = ctx.currentTime;
  th.out.gain.cancelScheduledValues(t);
  th.out.gain.setValueAtTime(th.out.gain.value, t);
  th.out.gain.linearRampToValueAtTime(0, t + fade);
  if(fade===0){th.voices.forEach(dropVoice);try{th.out.disconnect();}catch{};return;}
  outgoingThemes.add(th);
  setTimeout(() => { if(!outgoingThemes.delete(th))return;th.voices.forEach(dropVoice); try { th.out.disconnect(); } catch {} }, fade * 1000 + 100);
}

export function setThemeVolume(vol) {
  if (theme && ctx) theme.out.gain.setTargetAtTime(vol, ctx.currentTime, 0.2);
}

/** Called when resetAudio() cut a theme off, so it can start again. */
export function setThemeLostHandler(fn) {
  onThemeLost = fn;
}

/**
 * Throw the audio graph away; the next sound builds a fresh one. Used when the
 * launcher comes back from a game and when the audio device changes: games can
 * change or take over the output, and a stale Chromium output stream then plays
 * UI sounds with a faint ghost copy about a second later.
 */
export function resetAudio() {
  if (!ctx) return;
  rememberMusicPosition();
  const old = ctx;
  ctx = null;
  master = null;
  sfxBus = null;
  reverb = null;
  if (amb) {
    clearInterval(amb.timer);
    clearInterval(amb.sparkle);
    amb = null;
  }
  if (theme) {
    clearTimeout(theme.timer);
    theme.voices.forEach(dropVoice); // their sound went to the old graph
    theme = null;
    if (onThemeLost) setTimeout(onThemeLost, 0);
  }
  old.close().catch(() => {});
}

if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    graphRate = 0; // another device: its rate is looked at again
    resetAudio();
  });
}

export function unlockAudio() {
  ensure();
}

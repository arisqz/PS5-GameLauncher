// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Now-playing media, system volume and display brightness, backed by the
// native helper in the main process. Media is only polled while something on
// screen is watching it.

import { api, state, emit, pushNotification } from './state.js';
import { t } from './i18n.js';

export const sys = {
  media: null, // last media state from the helper
  mediaApp: null, // session the user picked (null = automatic)
  art: null, // cover art data URL
  artKey: null,
  volume: null,
  muted: false,
  outputs: null, // playback devices [{ id, name, desc, adapter, default }]
  inputs: null, // recording devices (microphones), the same shape
  displays: null, // [{ name, percent, method }]
  nightLight: undefined, // undefined = loading, null = use Windows Settings
  hdr: null, // [{ name, supported, on }] per display, null = not read yet
  bt: null, // { available, on, devices: [...] }
  btScan: null, // { scanning, devices: [...] }
};

/* ------------------------------------------------------------------ */
/* Playback clock                                                      */
/* ------------------------------------------------------------------ */

// Apps only refresh their timeline now and then, and right after a play/pause
// they keep reporting the old position for a moment. We run our own clock and
// only accept a reported position once the app has published a fresh one.
const clock = { key: null, pos: 0, at: 0, playing: false, changedAt: 0 };
let pending = null; // expected status after one of our own commands
const playbackJobs = new Map(); // one serialized playback request per media app
const PLAYBACK_COOLDOWN_MS = 500;
const playbackAcceptedAt = new Map();

function clockNow() {
  return clock.pos + (clock.playing ? (Date.now() - clock.at) / 1000 : 0);
}

function syncClock(st) {
  if (!st || !st.active) return;
  const now = Date.now();
  const key = `${st.app}|${st.key}`;
  const playing = st.status === 'Playing';
  const reported = (st.position || 0) + (playing && st.updated && st.updated <= now ? (now - st.updated) / 1000 : 0);
  if (clock.key === null || key !== clock.key) {
    const first = clock.key === null;
    // On a track change the app may still report the previous track's timeline.
    const stale = !first && (!st.updated || now - st.updated > 2500);
    Object.assign(clock, { key, pos: stale ? 0 : reported, at: now, playing, changedAt: stale ? now : 0 });
    return;
  }
  if (playing !== clock.playing) {
    // Status changed outside the launcher; the app's timeline may already be
    // from around the moment it happened, so allow a little slack.
    Object.assign(clock, { pos: clockNow(), at: now, playing, changedAt: now - 1500 });
  }
  const fresh = st.updated && st.updated > clock.changedAt;
  if (fresh && Math.abs(reported - clockNow()) > 0.8) Object.assign(clock, { pos: reported, at: now });
}

/** Jump the local clock (used while seeking). */
export function seekLocal(sec) {
  Object.assign(clock, { pos: Math.max(0, sec), at: Date.now(), changedAt: Date.now() });
  emit('media', sys.media);
}

let watchers = 0;
let timer = null;
let polling = false;
let appVolPending = null; // { app, value, until }: the media app's volume we just set

export async function pollMedia() {
  if (polling) return sys.media;
  polling = true;
  try {
    const pendingAtStart = pending;
    const st = await api.media(sys.mediaApp, sys.artKey);
    st.receivedAt = Date.now();
    // The app's volume we just set: a poll that started before can't know it yet.
    if (appVolPending) {
      if (Date.now() > appVolPending.until) appVolPending = null;
      else if (st.active && st.app === appVolPending.app) st.appVolume = appVolPending.value;
    }
    // Our own play/pause may not have reached the app yet — keep showing it.
    if (pending && st.active && st.app === pending.app) {
      // A poll started before a click cannot acknowledge that newer request.
      if (!pending.sending && (Date.now() > pending.until || (pending === pendingAtStart && st.status === pending.status))) pending = null;
      else st.status = pending.status;
    }
    syncClock(st);
    if (st.art) {
      // Never mount a broken image in Home, the media card or the full player.
      const cover = new Image();
      cover.src = st.art;
      try {
        await cover.decode();
        sys.art = st.art;
      } catch {
        sys.art = null;
      }
    }
    if ((st.artKey || null) !== sys.artKey) {
      sys.artKey = st.artKey || null;
      if (!st.artKey) sys.art = null;
    }
    delete st.art;
    sys.media = st;
    emit('media', st);
  } catch {
    sys.media = { active: false, sessions: [], error: true };
    emit('media', sys.media);
  } finally {
    polling = false;
  }
  return sys.media;
}

/** Start polling while the returned function has not been called. */
export function watchMedia() {
  watchers++;
  if (watchers === 1) {
    pollMedia();
    timer = setInterval(() => {
      if (!document.hidden && !state.asleep) pollMedia();
    }, 1000);
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    watchers = Math.max(0, watchers - 1);
    if (!watchers) {
      clearInterval(timer);
      timer = null;
    }
  };
}

export function mediaPosition() {
  const m = sys.media;
  if (!m || !m.active) return 0;
  const pos = clockNow();
  return Math.max(0, m.duration > 0 ? Math.min(pos, m.duration) : pos);
}

export async function mediaCommand(action, value) {
  const m = sys.media;
  if (!m || !m.active) return;
  if (action === 'toggle') {
    const now = Date.now();
    // Ignore extra clicks before changing either the UI/clock or native playback.
    // Keep the guard active for slow requests too; ignored clicks are not queued.
    if (playbackJobs.has(m.app) || now - (playbackAcceptedAt.get(m.app) ?? -Infinity) < PLAYBACK_COOLDOWN_MS) return;
    playbackAcceptedAt.set(m.app, now);
    // Optimistic update so the button responds instantly; the clock simply
    // freezes / resumes where it is.
    m.status = m.status === 'Playing' ? 'Paused' : 'Playing';
    Object.assign(clock, { pos: clockNow(), at: now, playing: m.status === 'Playing', changedAt: now });
    emit('media', m);
    return requestPlayback(m);
  } else if (action === 'seek') {
    seekLocal(value);
  }
  try {
    await api.mediaCommand(m.app, action, value);
  } catch {}
  setTimeout(pollMedia, action === 'toggle' ? 400 : 700);
}

// Use explicit target states: repeated native toggles can race the app's
// delayed status updates. While one request runs, retain only the latest intent.
function requestPlayback(m) {
  const request = { app: m.app, status: m.status, sending: true, until: Infinity };
  pending = request;
  const existing = playbackJobs.get(m.app);
  if (existing) {
    existing.request = request;
    return existing.promise;
  }
  const job = { request };
  playbackJobs.set(m.app, job);
  job.promise = (async () => {
    while (true) {
      const sent = job.request;
      let ok = false;
      try {
        ok = (await api.mediaCommand(sent.app, sent.status === 'Playing' ? 'play' : 'pause')) !== false;
      } catch {}
      if (job.request !== sent) continue;
      if (pending === sent) {
        if (ok) {
          sent.sending = false;
          sent.until = Date.now() + 2500;
        } else {
          pending = null;
        }
      }
      playbackJobs.delete(sent.app);
      setTimeout(pollMedia, ok ? 400 : 0);
      return;
    }
  })();
  return job.promise;
}

export function selectSession(appId) {
  sys.mediaApp = appId;
  sys.artKey = null;
  sys.art = null;
  return pollMedia();
}

export function appName(id) {
  if (!id) return 'Media';
  const known = {
    'spotify.exe': 'Spotify',
    spotify: 'Spotify',
    chrome: 'Google Chrome',
    msedge: 'Microsoft Edge',
    brave: 'Brave',
    opera: 'Opera',
    '308046b0af4a39cb': 'Firefox',
    'vlc.exe': 'VLC',
    'tidal.exe': 'TIDAL',
    'amazon music.exe': 'Amazon Music',
  };
  const low = id.toLowerCase();
  if (known[low]) return known[low];
  if (low.includes('zunemusic')) return 'Media Player';
  if (low.includes('zunevideo')) return 'Movies & TV';
  if (low.includes('applemusic')) return 'Apple Music';
  if (low.includes('spotify')) return 'Spotify';
  const base = id.split('!').pop().split('\\').pop().replace(/\.exe$/i, '');
  return base.replace(/^[A-Za-z0-9]+\./, '').replace(/_[a-z0-9]{10,}$/i, '') || id;
}

export function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/* ------------------------------------------------------------------ */
/* Volume                                                              */
/* ------------------------------------------------------------------ */

export async function loadVolume() {
  try {
    const v = await api.getVolume();
    sys.volume = v.volume;
    sys.muted = v.muted;
  } catch {
    sys.volume = null;
  }
  emit('volume');
  return sys.volume;
}

export function setVolume(v) {
  sys.volume = Math.max(0, Math.min(100, Math.round(v)));
  if (sys.muted && v > 0) setMute(false);
  emit('volume');
  return api.setVolume(sys.volume).catch(() => {});
}

/**
 * The playing app's own volume, { volume, muted } (Windows' per-app level in
 * the Volume Mixer); null when that app has no audio session right now.
 */
export function mediaVolume() {
  const m = sys.media;
  return (m && m.active && m.appVolume) || null;
}

/** Change only the playing app's volume (the Music card); the system volume stays as it is. */
export function setMediaVolume(v) {
  const m = sys.media;
  const cur = mediaVolume();
  if (!cur) return Promise.resolve(false);
  const value = Math.max(0, Math.min(100, Math.round(v)));
  m.appVolume = { volume: value, muted: value > 0 ? false : cur.muted };
  appVolPending = { app: m.app, value: m.appVolume, until: Date.now() + 1500 };
  emit('media', m);
  return api.setAppVolume(m.app, value).catch(() => false);
}

export function setMute(m) {
  sys.muted = !!m;
  emit('volume');
  return api.setMute(sys.muted).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Playback device                                                     */
/* ------------------------------------------------------------------ */

export async function loadOutputs() {
  try {
    sys.outputs = await api.audioOutputs();
  } catch {
    sys.outputs = [];
  }
  emit('outputs');
  return sys.outputs;
}

export function currentOutput() {
  return (sys.outputs || []).find((d) => d.default) || null;
}

/** "Speakers" + "Realtek(R) Audio" from "Speakers (Realtek(R) Audio)". */
export function outputLabel(d) {
  return { name: d.desc || d.name, sub: d.adapter || '' };
}

export function outputIcon(d) {
  const t = `${d.desc} ${d.name} ${d.adapter}`.toLowerCase();
  if (/head(phone|set)|earphone|airpods|buds|hands-free/.test(t)) return 'headphones';
  if (/^\d+ - |hdmi|displayport|monitor|\btv\b|nvidia high definition|amd high definition|intel\(r\) display audio/.test(t)) return 'display';
  return 'speaker';
}

export async function setOutput(id) {
  const prev = sys.outputs;
  if (prev) sys.outputs = prev.map((d) => ({ ...d, default: d.id === id }));
  emit('outputs');
  try {
    await api.setAudioOutput(id);
  } catch (err) {
    sys.outputs = prev;
    emit('outputs');
    throw err;
  }
  // Volume and mute belong to the device, so read them again.
  loadVolume();
}

/* ------------------------------------------------------------------ */
/* Recording device (microphone)                                       */
/* ------------------------------------------------------------------ */

export async function loadInputs() {
  try {
    sys.inputs = await api.audioInputs();
  } catch {
    sys.inputs = [];
  }
  emit('inputs');
  return sys.inputs;
}

export function currentInput() {
  return (sys.inputs || []).find((d) => d.default) || null;
}

export function inputIcon(d) {
  const t = `${d.desc} ${d.name} ${d.adapter}`.toLowerCase();
  if (/head(phone|set)|earphone|airpods|buds|hands-free/.test(t)) return 'headset';
  return 'mic';
}

export async function setInput(id) {
  const prev = sys.inputs;
  if (prev) sys.inputs = prev.map((d) => ({ ...d, default: d.id === id }));
  emit('inputs');
  try {
    await api.setAudioInput(id);
  } catch (err) {
    sys.inputs = prev;
    emit('inputs');
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Brightness                                                          */
/* ------------------------------------------------------------------ */

export async function loadBrightness() {
  try {
    sys.displays = await api.getBrightness();
  } catch {
    sys.displays = [];
  }
  emit('brightness');
  return sys.displays;
}

export function setBrightness(index, v) {
  v = Math.max(0, Math.min(100, Math.round(v)));
  if (!sys.displays) return;
  if (index < 0) sys.displays.forEach((d) => (d.percent = v));
  else if (sys.displays[index]) sys.displays[index].percent = v;
  emit('brightness');
  return api.setBrightness(v, index).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Night Light                                                         */
/* ------------------------------------------------------------------ */

// Don't show a change until Windows confirms it. A write supersedes any
// outstanding refresh, including reads started before opening the panel.
let nightRead = null;
let nightWrite = null;

function applyNightLight(result) {
  const value = result?.available === true && typeof result.on === 'boolean' ? result.on : null;
  if (sys.nightLight !== value) {
    sys.nightLight = value;
    emit('nightlight');
  }
  return value;
}

export function loadNightLight() {
  if (nightWrite || nightRead) return nightWrite || nightRead;
  const read = Promise.resolve().then(() => api.getNightLight()).catch(() => null).then((result) => {
    if (nightRead !== read) return sys.nightLight;
    nightRead = null;
    return applyNightLight(result);
  });
  nightRead = read;
  return read;
}

export function setNightLight(on) {
  if (nightWrite) return nightWrite;
  if (typeof on !== 'boolean' || typeof sys.nightLight !== 'boolean') return;
  nightRead = null;
  nightWrite = Promise.resolve().then(() => api.setNightLight(on)).catch(() => null).then((result) => {
    const actual = applyNightLight(result);
    if (actual !== on) {
      pushNotification({ error: true, title: 'Night Light', body: 'Windows could not change Night Light.', icon: 'nightLight' });
    }
    return actual;
  }).finally(() => { nightWrite = null; });
  return nightWrite;
}

export function openNightLightSettings() {
  return api.openExternal('ms-settings:nightlight');
}

/* ------------------------------------------------------------------ */
/* HDR                                                                 */
/* ------------------------------------------------------------------ */

export async function loadHdr() {
  try {
    sys.hdr = (await api.getHdr()) || [];
  } catch {
    sys.hdr = [];
  }
  emit('hdr');
  return sys.hdr;
}

/** The displays that can show HDR. */
export function hdrDisplays() {
  return (sys.hdr || []).map((d, index) => ({ ...d, index })).filter((d) => d.supported);
}

/** Windows' "Use HDR" for one display (index into sys.hdr). The screen goes dark for a moment while it switches. */
export async function setHdr(index, on) {
  if (sys.hdr && sys.hdr[index]) sys.hdr[index] = { ...sys.hdr[index], on: !!on };
  emit('hdr');
  try {
    await api.setHdr(!!on, index);
  } catch (err) {
    pushNotification({ error: true, title: 'HDR', body: cleanError(err), icon: 'display' });
  }
  // What Windows ended up with (a display can refuse).
  setTimeout(loadHdr, 1500);
}

/* ------------------------------------------------------------------ */
/* Bluetooth                                                           */
/* ------------------------------------------------------------------ */

function cleanError(err) {
  return String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

let btLoading = null;

export function loadBluetooth() {
  if (btLoading) return btLoading;
  btLoading = api
    .btState()
    .then((st) => {
      // Keep "busy" flags for devices we are working on.
      const busy = new Map(((sys.bt && sys.bt.devices) || []).filter((d) => d.busy).map((d) => [d.id, d.busy]));
      st.devices = (st.devices || []).map((d) => (busy.has(d.id) ? { ...d, busy: busy.get(d.id) } : d));
      st.devices.sort((a, b) => b.connected - a.connected || a.name.localeCompare(b.name));
      sys.bt = st;
    })
    .catch((err) => {
      sys.bt = { available: false, on: false, devices: [], error: cleanError(err) };
    })
    .finally(() => {
      btLoading = null;
      emit('bluetooth');
    });
  return btLoading;
}

/** Re-read a few times while Windows finishes connecting / pairing. */
function followUp(times = [1500, 4000, 8000]) {
  times.forEach((t) => setTimeout(loadBluetooth, t));
}

export async function setBluetooth(on) {
  if (sys.bt) {
    sys.bt.on = !!on;
    emit('bluetooth');
  }
  try {
    const res = await api.btRadio(!!on);
    if (res && res !== 'Allowed') pushNotification({ title: 'Bluetooth', body: t("Windows didn't allow this ({reason}).", { reason: res }), icon: 'bluetooth' });
  } catch (err) {
    pushNotification({ error: true, title: 'Bluetooth', body: cleanError(err), icon: 'bluetooth' });
  }
  followUp([800, 2500]);
}

function markBusy(dev, label) {
  const d = sys.bt && sys.bt.devices.find((x) => x.id === dev.id);
  if (d) d.busy = label;
  emit('bluetooth');
}

export async function connectDevice(dev, connect = true) {
  markBusy(dev, connect ? 'Connecting…' : 'Disconnecting…');
  try {
    await api.btConnect(dev.address, connect);
  } catch (err) {
    pushNotification({ error: true, title: dev.name, body: cleanError(err), icon: 'bluetooth' });
  }
  // The request is asynchronous on Windows' side — watch the status settle.
  setTimeout(() => markBusy(dev, null), 9000);
  followUp([1500, 3500, 6000, 9500]);
}

export async function unpairDevice(dev) {
  markBusy(dev, 'Removing…');
  try {
    const res = await api.btUnpair(dev.id);
    pushNotification({ error: res !== 'Unpaired', title: dev.name, body: res === 'Unpaired' ? 'Device forgotten.' : t("Can't forget the device ({reason}).", { reason: res }), icon: 'bluetooth' });
  } catch (err) {
    pushNotification({ error: true, title: dev.name, body: cleanError(err), icon: 'bluetooth' });
  }
  markBusy(dev, null);
  loadBluetooth();
}

let scanTimer = null;
let scanRevision = 0;

export async function startScan() {
  const revision = ++scanRevision;
  clearInterval(scanTimer);
  scanTimer = null;
  sys.btScan = { scanning: true, devices: [] };
  emit('btscan');
  try {
    await api.btScan('start');
  } catch (err) {
    if (revision !== scanRevision) return;
    sys.btScan = { scanning: false, devices: [], error: cleanError(err) };
    emit('btscan');
    return;
  }
  // Leaving the page while discovery starts must not restart polling.
  if (revision !== scanRevision) return;
  let scanBusy = false;
  scanTimer = setInterval(async () => {
    if (scanBusy) return;
    scanBusy = true;
    try {
      const r = await api.btScan('results');
      if (revision !== scanRevision) return;
      const pairing = new Map(((sys.btScan && sys.btScan.devices) || []).filter((d) => d.busy).map((d) => [d.id, d.busy]));
      r.devices = (r.devices || []).map((d) => (pairing.has(d.id) ? { ...d, busy: pairing.get(d.id) } : d));
      sys.btScan = r;
      emit('btscan');
      if (!r.scanning) {
        clearInterval(scanTimer);
        scanTimer = null;
      }
    } catch (err) {
      // bluetoothctl can start successfully, then lose the BlueZ service.
      // End that search so Search Again is usable and polling stops.
      if (revision !== scanRevision || state.info.platform !== 'linux') return;
      sys.btScan = { scanning: false, devices: [], error: cleanError(err) };
      stopScan();
      emit('btscan');
    } finally {
      scanBusy = false;
    }
  }, 1500);
}

export function stopScan() {
  scanRevision++;
  clearInterval(scanTimer);
  scanTimer = null;
  if (sys.btScan && sys.btScan.scanning) {
    sys.btScan.scanning = false;
    emit('btscan');
  }
  api.btScan('stop').catch(() => {});
}

export async function pairDevice(dev) {
  const d = sys.btScan && sys.btScan.devices.find((x) => x.id === dev.id);
  if (d) d.busy = 'Pairing…';
  emit('btscan');
  try {
    const res = await api.btPair(dev.id);
    const ok = res === 'Paired' || res === 'AlreadyPaired';
    pushNotification({ error: !ok, title: dev.name, body: ok ? 'Paired and ready to use.' : t('Pairing failed ({reason}). Make sure the device is in pairing mode.', { reason: res }), icon: 'bluetooth' });
    if (ok && sys.btScan) sys.btScan.devices = sys.btScan.devices.filter((x) => x.id !== dev.id);
  } catch (err) {
    pushNotification({ error: true, title: dev.name, body: cleanError(err), icon: 'bluetooth' });
  }
  if (d) d.busy = null;
  emit('btscan');
  followUp([500, 3000, 7000]);
}

export function deviceIcon(dev) {
  const n = (dev.name || '').toLowerCase();
  if (dev.kind === 'audio') return /speaker|charge|flip|boom|soundbar|xtreme|pulse|go\b|sound/.test(n) ? 'speaker' : 'headphones';
  return { gamepad: 'gamepad', keyboard: 'keyboard', mouse: 'mouse', phone: 'phone', computer: 'display', input: 'gamepad' }[dev.kind] || 'bluetooth';
}

export function deviceStatus(dev) {
  if (dev.busy) return dev.busy;
  return dev.connected ? 'Connected' : 'Not connected';
}

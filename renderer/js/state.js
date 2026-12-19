// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Central app state + a tiny event bus. Everything that talks to the main
// process goes through window.api (see main/preload.js).

import { t } from './i18n.js';

export const api = window.api;

// Keep the recorder and its dependencies out of the normal startup graph.
export function watchDebug(page, router) {
  const off = on('settings', load);
  function load() {
    if (!state.settings.debugMode) return;
    off();
    import('./debug.js').then(m => m.startDebug(page, router)).catch(e => console.error('Debug recorder failed to load', e));
  }
  load();
}

export const state = {
  settings: {},
  games: [],
  info: {},
  running: new Set(),
  runningSince: {}, // gameId -> timestamp the session started
  notifications: [],
  scan: { active: false },
  downloads: { items: [] }, // Steam updates (main/steamdownloads.js)
  window: { fullscreen: true, focused: true },
};

const listeners = new Map();

export function on(evt, fn) {
  if (!listeners.has(evt)) listeners.set(evt, new Set());
  listeners.get(evt).add(fn);
  return () => listeners.get(evt).delete(fn);
}

export function emit(evt, data) {
  for (const fn of listeners.get(evt) || []) {
    try {
      fn(data);
    } catch (err) {
      console.error(`[bus] ${evt} handler failed`, err);
    }
  }
}

export async function loadState() {
  const s = await api.getState();
  state.settings = s.settings;
  state.games = s.games;
  state.info = s.info;
  setRunning(s.running || []);
  if (s.window) state.window = s.window;

  api.on('library:changed', (games) => {
    state.games = games;
    emit('games');
  });
  api.on('settings:changed', (settings) => {
    state.settings = settings;
    emit('settings', null);
  });
  api.on('scan:progress', (p) => {
    state.scan = p;
    emit('scan', p);
  });
  api.on('game:running', (list) => {
    setRunning(list);
    emit('running');
  });
  api.on('window:state', (w) => {
    state.window = w;
    emit('window', w);
  });
  api.on('notify', (n) => pushNotification(n));
  // Recording / clips (OBS): state for the capture menu and Settings › Captures.
  api.on('capture:state', (s) => {
    state.capture = s;
    emit('capture-state', s);
  });
  // The newest clip / screenshot (the quick menu shows it as a card).
  api.on('capture:saved', (c) => {
    state.lastCapture = c;
    emit('capture-saved', c);
  });
  api.captureLast().then((c) => c && !state.lastCapture && (state.lastCapture = c)).catch(() => {});
  api.on('game:exited', (e) => emit('game-exited', e));
  api.on('downloads:state', (d) => {
    state.downloads = d || { items: [] };
    emit('downloads');
  });
  api.downloadsState().then((d) => {
    if (!d) return;
    state.downloads = d;
    emit('downloads');
  }).catch(() => {});
  // A game is in front and nothing of ours is on screen: drop audio output and polling.
  api.on('app:sleep', (on) => {
    state.asleep = !!on;
    document.body.classList.toggle('asleep', state.asleep);
    emit('sleep', state.asleep);
  });
}

function setRunning(list) {
  const items = (list || []).map((x) => (typeof x === 'string' ? { id: x, since: Date.now() } : x));
  state.running = new Set(items.map((x) => x.id));
  state.runningSince = Object.fromEntries(items.map((x) => [x.id, x.since]));
}

/** The game that is running now (most recently started), or null. */
export function currentGame() {
  let best = null;
  for (const id of state.running) {
    const g = state.games.find((x) => x.id === id);
    if (g && (!best || (state.runningSince[id] || 0) > (state.runningSince[best.id] || 0))) best = g;
  }
  return best;
}

export async function refreshInfo() {
  const info = await api.getInfo();
  Object.assign(state.info, info);
  return state.info;
}

let settingGen = 0;

export async function setSetting(key, value) {
  const tok = ++settingGen;
  state.settings = { ...state.settings, [key]: value };
  emit('settings', key);
  const saved = await api.setSettings({ [key]: value });
  if (tok === settingGen && saved) state.settings = saved;
}

/** Notification kinds, for Settings › Notifications. */
export const NOTIFICATION_KINDS = ['discord', 'party', 'controller', 'game', 'capture', 'downloads', 'library', 'system'];

function kindOf(n) {
  if (n.kind) return n.kind;
  if (n.icon === 'party') return 'party';
  if (['library', 'check', 'refresh', 'image'].includes(n.icon)) return 'library';
  return 'system';
}

export function pushNotification(n) {
  const item = { id: Math.random().toString(36).slice(2), time: Date.now(), read: false, icon: 'bell', ...n };
  item.kind = kindOf(item);
  state.notifications.unshift(item);
  state.notifications = state.notifications.slice(0, 40);
  emit('notifications', item);
  if (!n.silent) emit('toast', item);
  return item;
}

/* ------------------------------------------------------------------ */
/* Game helpers                                                        */
/* ------------------------------------------------------------------ */

export function artUrl(game, key) {
  const f = game && game.art && game.art[key];
  if (!f) return null;
  return window.appUrl(`app://art/${encodeURIComponent(game.id.replace(/[^a-z0-9_-]/gi, '_'))}/${encodeURIComponent(f)}?v=${game.artVersion || 0}`);
}

export function lastActive(g) {
  return Math.max(g.lastPlayed || 0, g.steamLastPlayed || 0);
}

export function playtimeOf(g) {
  return Math.max(g.steamPlaytime || 0, g.playtime || 0);
}

// Emulated consoles: the badge on a game, and the console's name.
const PLATFORM_LABELS = { switch: 'SWITCH', switch2: 'SWITCH 2', ps1: 'PS1', ps2: 'PS2', ps3: 'PS3', ps4: 'PS4', ps5: 'PS5', gc: 'GAMECUBE', wii: 'WII', wiiu: 'WII U' };
const CONSOLE_NAMES = { ps1: 'PlayStation', ps2: 'PlayStation 2', ps3: 'PlayStation 3', ps4: 'PlayStation 4', ps5: 'PlayStation 5', gc: 'Nintendo GameCube', wii: 'Wii', wiiu: 'Wii U' };

export function sourceLabel(g) {
  if (g.source === 'steam') return 'STEAM';
  if (g.source === 'epic') return 'EPIC';
  if (g.source === 'xbox') return 'XBOX';
  if (g.source === 'ubisoft') return 'UBISOFT';
  if (g.source === 'emulator') return PLATFORM_LABELS[g.platform] || 'EMULATOR';
  if (g.launch && /^steam:/.test(g.launch.target || '')) return 'STEAM';
  return 'PC';
}

export function sourceName(g) {
  if (g.source === 'emulator') {
    if (g.platform === 'switch' || g.platform === 'switch2') return t(g.platform === 'switch2' ? 'Nintendo Switch 2 ({emulator})' : 'Nintendo Switch ({emulator})', { emulator: g.emulator || 'Emulator' });
    return t('{console} ({emulator})', { console: t(CONSOLE_NAMES[g.platform] || 'Emulator'), emulator: g.emulator || 'Emulator' });
  }
  return t({ steam: 'Steam', epic: 'Epic Games', xbox: 'Xbox', ubisoft: 'Ubisoft Connect', folder: 'Shortcut folder', manual: 'Added manually' }[g.source] || 'PC');
}

export function gamesIn(category) {
  return state.games.filter((g) => (g.category || 'game') === category);
}

// Reuse the locale's numeric comparator across Home, previews and Library.
const byNameCollator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

export function sortGames(list, mode) {
  const arr = list.slice();
  const byName = (a, b) => byNameCollator.compare(a.name, b.name);
  if (mode === 'name') arr.sort(byName);
  else if (mode === 'added') arr.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0) || byName(a, b));
  else if (mode === 'playtime') arr.sort((a, b) => playtimeOf(b) - playtimeOf(a) || byName(a, b));
  else {
    const recency = (g) => Math.max(lastActive(g), g.addedAt || 0);
    arr.sort((a, b) => recency(b) - recency(a) || byName(a, b));
  }
  return arr;
}

/** False for Steam games the account owns that aren't on this PC (they can be downloaded). */
export function isInstalled(g) {
  return !g || g.installed !== false;
}

export function homeGames(category) {
  const limit = state.settings.homeCount || 12;
  const list = gamesIn(category).filter((g) => !g.hidden && isInstalled(g));
  const sorted = sortGames(list, state.settings.homeSort || 'recent');
  const pinned = sorted.filter((g) => g.pinnedHome);
  if (!pinned.length || sorted.length <= limit) return sorted.slice(0, limit);
  const topIds = new Set(sorted.slice(0, limit).map((g) => g.id));
  const extraPinned = pinned.filter((g) => !topIds.has(g.id));
  if (!extraPinned.length) return sorted.slice(0, limit);
  const keepCount = Math.max(0, limit - extraPinned.length);
  const baseIds = new Set(sorted.slice(0, keepCount).map((g) => g.id));
  for (const g of extraPinned) baseIds.add(g.id);
  return sorted.filter((g) => baseIds.has(g));
}

export function findGame(id) {
  return state.games.find((g) => g.id === id);
}

/** A Steam update to do, or a Steam / Epic download under way, for this game, or null. */
export function downloadFor(game) {
  if (!game) return null;
  return (state.downloads.items || []).find((d) => d.gameId === game.id || (!d.gameId && game.steamAppId && d.appid === String(game.steamAppId))) || null;
}

/** Downloads that are happening (not just updates waiting to be started). */
export function activeDownloads() {
  return (state.downloads.items || []).filter((d) => d.status !== 'available' && d.status !== 'error');
}

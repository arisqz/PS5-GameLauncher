// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Central app state + a tiny event bus. Everything that talks to the main
// process goes through window.api (see main/preload.js).

import { ACTIVE } from './ui/downloadBatch.js';
import { steamFilter } from './steamView.js';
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
  recentDownloads: null, // null until the first transfer, [] until a store confirms completion
  scan: { active: false },
  downloads: { items: [] }, // active store downloads (Steam, Epic, Xbox)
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

let library = [];
let visibleGame = null;
let viewGeneration = 0;
function projectLibrary() {
  if (!visibleGame) { state.games = library; return; }
  const times = state.settings.profileSteamId64 && state.steamView?.times;
  state.games = [];
  for (const g of library) {
    if (!state.running.has(g.id) && !visibleGame(g)) continue;
    if (times && g.source === 'steam') {
      const [steamPlaytime, steamLastPlayed] = times[g.steamAppId] || [0, 0];
      state.games.push({...g, steamPlaytime, steamLastPlayed});
    } else state.games.push(g);
  }
}
export async function refreshSteamView(mode = 'view') {
  const gen = ++viewGeneration;
  const s = state.settings;
  const view = (s.profileSteamId64 || s.filterExpiredSteam) && api.steamProfileView
    ? await api.steamProfileView(mode).catch(e => {
        if (mode === 'sync') throw e;
        return {};
      }) : null;
  if (gen !== viewGeneration) return;
  state.steamView = view;
  visibleGame = view ? steamFilter(s, view) : null;
  projectLibrary();
  emit('games');
}
export async function loadState({ overlay = false } = {}) {
  const s = await api.getState();
  state.settings = s.settings;
  library = s.games;
  await refreshSteamView();
  state.info = s.info;
  setRunning(s.running || []);
  if (s.window) state.window = s.window;

  api.on('library:changed', (games) => {
    library = games;
    projectLibrary();
    emit('games');
  });
  api.on('settings:changed', (settings) => {
    const previous = state.settings;
    state.settings = settings;
    if (previous.profileSteamId64 !== settings.profileSteamId64 || previous.filterExpiredSteam !== settings.filterExpiredSteam) {
      refreshSteamView();
      emit('profile-changed');
    }
    emit('settings', null);
  });
  api.on('scan:progress', (p) => {
    state.scan = p;
    if (p?.active === false && (state.settings.profileSteamId64 || state.settings.filterExpiredSteam)) refreshSteamView();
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
  watchDownloads(overlay);
  // A game is in front and nothing of ours is on screen: drop audio output and polling.
  api.on('app:sleep', (on) => {
    state.asleep = !!on;
    document.body.classList.toggle('asleep', state.asleep);
    emit('sleep', state.asleep);
  });
}

function watchDownloads(overlay) {
  const key = 'ps5.downloads.recent';
  const restore = () => {
    try {
      const rows = JSON.parse(localStorage.getItem(key));
      if (Array.isArray(rows)) state.recentDownloads = rows.filter(d => d?.appid && typeof d.name === 'string').slice(0, 20);
    } catch {}
  };
  const save = rows => {
    state.recentDownloads = rows;
    if (!overlay) {
      try { localStorage.setItem(key, JSON.stringify(rows)); } catch {}
    }
  };
  restore();
  // Only the main window receives store completion events and writes history.
  if (overlay) {
    window.addEventListener('storage', e => {
      if (e.key !== key) return;
      restore();
      emit('downloads');
    });
  } else {
    on('notifications', n => {
      if (!n.completedDownload) return;
      const row = { appid: n.completedDownload, gameId: n.gameId, name: n.body || n.title };
      const older = (state.recentDownloads || []).filter(d => d.appid !== row.appid && (!row.gameId || d.gameId !== row.gameId));
      save([row, ...older.slice(0, 19)]);
      emit('downloads');
    });
  }

  let previous = null;
  const update = snapshot => {
    state.downloads = snapshot || { items: [] };
    const queue = queuedDownloads();
    if (queue.length && !state.recentDownloads) save([]);
    const added = previous && !overlay ? queue.filter(d => !previous.has(d.appid) && d.status !== 'paused') : [];
    previous = new Set(queue.map(d => d.appid));
    emit('downloads');
    for (const d of added) {
      pushNotification({
        kind: 'downloads', icon: 'download', gameId: d.gameId, downloadId: d.appid,
        template: 'B', interactive: true, title: d.name, body: 'Added to [Downloads/Uploads].',
      });
    }
  };
  api.on('downloads:state', update);
  api.downloadsState().then(d => {
    if (!previous) update(d);
  }).catch(() => { previous ??= new Set(); });
}

// A Steam install waiting for confirmation has not entered the store queue yet.
export function queuedDownloads() {
  return (state.downloads.items || []).filter(d => d.appid && ACTIVE.has(d.status) && d.status !== 'starting');
}

let runningRevision = 0;
export async function refreshRunning() {
  const revision = runningRevision;
  const list = await api.gamesRunning();
  if (revision !== runningRevision || !Array.isArray(list)) return;
  setRunning(list);
  emit('running');
}
function setRunning(list) {
  runningRevision++;
  const items = (list || []).map((x) => (typeof x === 'string' ? { id: x, since: Date.now() } : x));
  state.running = new Set(items.map((x) => x.id));
  state.activeGame = items.find(x => x.active)?.id;
  if (visibleGame) projectLibrary();
  state.runningSince = Object.fromEntries(items.map((x) => [x.id, x.since]));
}

/** Prefer the foreground session, falling back to the newest game. */
export function currentGame() {
  const active = state.activeGame && state.running.has(state.activeGame) && state.games.find(g => g.id === state.activeGame);
  if (active) return active;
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

const PLATFORM_LABELS = { switch: 'SWITCH', switch2: 'SWITCH 2', ps1: 'PS1', ps2: 'PS2', ps3: 'PS3', ps4: 'PS4', ps5: 'PS5', vita: 'PS VITA', '3ds': '3DS', gc: 'GAMECUBE', wii: 'WII', wiiu: 'WII U' };
const CONSOLE_NAMES = { ps1: 'PlayStation', ps2: 'PlayStation 2', ps3: 'PlayStation 3', ps4: 'PlayStation 4', ps5: 'PlayStation 5', vita: 'PlayStation Vita', '3ds': 'Nintendo 3DS', gc: 'Nintendo GameCube', wii: 'Wii', wiiu: 'Wii U' };

export function sourceLabel(g) {
  if (g.source === 'steam') return 'STEAM';
  if (g.source === 'epic') return 'EPIC';
  if (g.source === 'xbox') return 'XBOX';
  if (g.source === 'ubisoft') return 'UBISOFT';
  if (g.source === 'lutris') return 'LUTRIS';
  if (g.source === 'gog') return 'GOG';
  if (g.source === 'emulator') return PLATFORM_LABELS[g.platform] || 'EMULATOR';
  if (g.launch && /^steam:/.test(g.launch.target || '')) return 'STEAM';
  return 'PC';
}

// Adapted from ByTiku’s v2.1.0 fork (issue #52).
export function getCollections() {
  try {
    const arr = JSON.parse(localStorage.getItem('ps5.collections.' + (state.settings.profileId || 'p1')) || '[]');
    return Array.isArray(arr) ? arr.filter((c) => c && /^col_[a-z0-9]+$/.test(c.id) && typeof c.name === "string" && Array.isArray(c.gameIds)) : [];
  } catch { return []; }
}

export function saveCollections(cols) {
  try { localStorage.setItem('ps5.collections.' + (state.settings.profileId || 'p1'), JSON.stringify(cols)); } catch {}
  emit('collections');
}

export function createCollection(name) {
  const clean = (name || '').trim();
  if (!clean) return null;
  const cols = getCollections();
  const existing = cols.find((c) => c.name.toLowerCase() === clean.toLowerCase());
  if (existing) return existing;
  const col = { id: 'col_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: clean, gameIds: [] };
  cols.push(col);
  saveCollections(cols);
  return col;
}

export function toggleGameInCollection(colId, gameId) {
  const cols = getCollections();
  const col = cols.find((c) => c.id === colId);
  if (!col) return false;
  if (!Array.isArray(col.gameIds)) col.gameIds = [];
  const idx = col.gameIds.indexOf(gameId);
  const added = idx < 0;
  if (added) col.gameIds.push(gameId);
  else col.gameIds.splice(idx, 1);
  saveCollections(cols);
  return added;
}

export function deleteCollection(colId) {
  saveCollections(getCollections().filter((c) => c.id !== colId));
}

export function renameCollection(colId, newName) {
  const clean = (newName || '').trim();
  if (!clean) return;
  const cols = getCollections();
  const col = cols.find((c) => c.id === colId);
  if (col) { col.name = clean; saveCollections(cols); }
}

export function sourceName(g) {
  if (g.source === 'emulator') {
    if (g.platform === 'switch' || g.platform === 'switch2') return t(g.platform === 'switch2' ? 'Nintendo Switch 2 ({emulator})' : 'Nintendo Switch ({emulator})', { emulator: g.emulator || 'Emulator' });
    return t('{console} ({emulator})', { console: t(CONSOLE_NAMES[g.platform] || 'Emulator'), emulator: g.emulator || 'Emulator' });
  }
  return t({ steam: 'Steam', epic: 'Epic Games', xbox: 'Xbox', ubisoft: 'Ubisoft Connect', gog: 'GOG Galaxy', folder: 'Shortcut folder', manual: 'Added manually' }[g.source] || 'PC');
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

/** False for Steam, Epic, or Xbox games the account owns that aren't on this PC (they can be downloaded). */
export function isInstalled(g) {
  return !g || g.installed !== false;
}

export function homeGames(category) {
  const limit = state.settings.homeCount || 12;
  const list = gamesIn(category).filter((g) => !g.hidden && isInstalled(g));
  const sorted = sortGames(list, state.settings.homeSort || 'recent');
  const pinned = sorted.filter((g) => g.pinnedHome);
  if (!pinned.length || sorted.length <= limit) return sorted.slice(0, limit);
  // Reserve every pinned slot first, then fill the remaining slots in the selected order.
  const keep = new Set(pinned.slice(0, limit).map((g) => g.id));
  for (const g of sorted) {
    if (keep.size >= limit) break;
    keep.add(g.id);
  }
  return sorted.filter((g) => keep.has(g.id));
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
  return (state.downloads.items || []).filter((d) => ACTIVE.has(d.status));
}

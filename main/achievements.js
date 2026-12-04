// Steam achievements for a game, shown the PS5's trophy way (the hub's
// trophy chip and card, renderer/js/ui/achievements.js for the list, and the
// trophy pop-up when one unlocks). Nothing here touches the game.
//
// They're read first from the Steam client's own files on this PC, which need
// no key and no network: appcache\stats\UserGameStatsSchema_<app>.bin (the
// list: names and descriptions in Steam's languages, icons, which are hidden)
// and UserGameStats_<account>_<app>.bin (which are unlocked, as the bits of a
// stat, and when). Both are Steam's binary KeyValues.
// When this PC has no copy for the account (a game only played elsewhere),
// Steam's Web API fills in with the key from Settings › Steam Friends:
// GetSchemaForGame and GetPlayerAchievements (that one needs the profile's
// Game Details to be public). How rare each one is comes from
// GetGlobalAchievementPercentagesForApp, which needs no key.
// While a Steam game runs, its stats file is watched (Steam rewrites it when
// the game stores its stats) and, with a key, the Web API is asked every
// minute; each newly unlocked achievement pops up as a trophy notification.

const fs = require('fs');
const path = require('path');
const scanner = require('./scanner');
const { steamAccounts } = require('./steamowned');

const API = 'https://api.steampowered.com';
const CDN = 'https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps';
const STEAM64 = 76561197960265728n;
const FRESH = 60 * 1000; // a game's list read less than this long ago is used as it is
const RARITY_FRESH = 6 * 60 * 60 * 1000;
const FILE_POLL = 2000; // the stats file of a running game
const WEB_POLL = 60 * 1000; // the Web API, for a running game (with a key)
// The interface's languages as Steam names them.
const LANGS = { en: 'english', de: 'german', fr: 'french', es: 'spanish', pt: 'brazilian' };

/** Steam's binary KeyValues: maps of strings, numbers and maps. */
function readKv(buf) {
  let o = 0;
  const str = () => {
    const e = buf.indexOf(0, o);
    if (e < 0) throw new Error('bad KeyValues');
    const s = buf.toString('utf8', o, e);
    o = e + 1;
    return s;
  };
  const map = (depth) => {
    const out = {};
    while (o < buf.length) {
      const type = buf[o++];
      if (type === 8 || type === 11) return out;
      const k = str();
      if (type === 0) out[k] = depth < 32 ? map(depth + 1) : {};
      else if (type === 1) out[k] = str();
      else if (type === 2 || type === 4 || type === 6) {
        out[k] = buf.readInt32LE(o);
        o += 4;
      } else if (type === 3) {
        out[k] = buf.readFloatLE(o);
        o += 4;
      } else if (type === 7 || type === 10) {
        out[k] = Number(buf.readBigUInt64LE(o));
        o += 8;
      } else if (type === 5) {
        let e = o;
        while (e + 1 < buf.length && (buf[e] || buf[e + 1])) e += 2;
        out[k] = buf.toString('utf16le', o, e);
        o = e + 2;
      } else throw new Error(`bad KeyValues type ${type}`);
    }
    return out;
  };
  return map(0);
}

/** A text in the language wanted (Steam keeps one per language, plus a token). */
function pick(v, lang) {
  if (v == null) return '';
  if (typeof v !== 'object') return String(v);
  if (v[lang]) return String(v[lang]);
  if (v.english) return String(v.english);
  const k = Object.keys(v).find((x) => x !== 'token');
  return k ? String(v[k]) : '';
}

class SteamAchievements {
  /** friends: SteamFriends (its Web API key and the account's SteamID). */
  constructor({ send, friends, library, enabled = () => true }) {
    this.send = send;
    this.enabled = enabled; // Settings › Users and Accounts › Achievements
    this.friends = friends;
    this.library = library;
    this.cache = new Map(); // appId|lang -> result
    this.rarities = new Map(); // appId -> { at, map }
    this.watches = new Map(); // appId -> { gameId, name, timer, webTimer, mtime, have:Set, lang }
    this.steamPath = null;
    this.lang = 'english';
  }

  async paths() {
    if (!this.steamPath) this.steamPath = await scanner.findSteamPath();
    if (!this.steamPath) throw new Error('Steam was not found on this PC.');
    const { active } = await steamAccounts(this.steamPath);
    return { dir: path.join(this.steamPath, 'appcache', 'stats'), account: active };
  }

  /** From the Steam client's files: the list, and which are unlocked if this PC has the account's copy. */
  async local(appId, lang) {
    const { dir, account } = await this.paths();
    let schema;
    try {
      schema = readKv(await fs.promises.readFile(path.join(dir, `UserGameStatsSchema_${appId}.bin`)));
    } catch {
      return null;
    }
    const root = schema[appId] || Object.values(schema).find((v) => v && typeof v === 'object') || {};
    let user = null;
    if (account) {
      try {
        user = readKv(await fs.promises.readFile(path.join(dir, `UserGameStats_${account}_${appId}.bin`))).cache || null;
      } catch {}
    }
    const list = [];
    // (Number-like keys come in numeric order: Steam's own order.)
    for (const [statId, stat] of Object.entries(root.stats || {})) {
      if (!stat || typeof stat !== 'object' || !stat.bits || typeof stat.bits !== 'object') continue;
      const mine = (user && user[statId]) || {};
      const data = Number(mine.data || 0) >>> 0;
      const times = mine.AchievementTimes || {};
      for (const [bit, a] of Object.entries(stat.bits)) {
        if (!a || typeof a !== 'object' || !a.name) continue;
        const d = a.display || {};
        const b = Number(bit);
        const achieved = b >= 0 && b < 32 && ((data >>> b) & 1) === 1;
        list.push({
          id: String(a.name),
          name: pick(d.name, lang) || String(a.name),
          desc: pick(d.desc, lang),
          hidden: Number(d.hidden) === 1,
          icon: d.icon ? `${CDN}/${appId}/${d.icon}` : null,
          iconGray: d.icon_gray ? `${CDN}/${appId}/${d.icon_gray}` : null,
          achieved,
          time: achieved && times[bit] ? Number(times[bit]) * 1000 : 0,
        });
      }
    }
    return { list, known: !!user };
  }

  async api(method, params) {
    let res;
    try {
      res = await fetch(`${API}/${method}/?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(12000) });
    } catch {
      throw new Error('Steam can’t be reached. Check the internet connection.');
    }
    if (res.status === 403 || res.status === 401) throw Object.assign(new Error('Steam didn’t share your achievements. In Steam › Profile › Edit Profile › Privacy Settings, set Game Details to Public.'), { private: true });
    if (res.status === 429) throw new Error('Steam asked to slow down. Try again in a minute.');
    if (res.status === 400) throw Object.assign(new Error('This game has no achievements on Steam.'), { none: true });
    if (!res.ok) throw new Error(`Steam answered ${res.status}. Try again in a moment.`);
    return res.json();
  }

  /** Which are unlocked, from the Web API (null without a key). */
  async webUnlocked(appId) {
    const key = this.friends.key();
    if (!key) return null;
    const me = await this.friends.steamId();
    const j = await this.api('ISteamUserStats/GetPlayerAchievements/v1', { key, steamid: me, appid: appId });
    const ps = j && j.playerstats;
    if (!ps || ps.success === false) throw Object.assign(new Error('Steam didn’t share your achievements. In Steam › Profile › Edit Profile › Privacy Settings, set Game Details to Public.'), { private: true });
    return new Map((ps.achievements || []).map((a) => [String(a.apiname), { achieved: a.achieved === 1, time: a.unlocktime ? a.unlocktime * 1000 : 0 }]));
  }

  /** The list from the Web API (null without a key). */
  async webSchema(appId, lang) {
    const key = this.friends.key();
    if (!key) return null;
    const j = await this.api('ISteamUserStats/GetSchemaForGame/v2', { key, appid: appId, l: lang });
    const defs = (j && j.game && j.game.availableGameStats && j.game.availableGameStats.achievements) || [];
    return defs.map((a) => ({
      id: String(a.name),
      name: a.displayName || String(a.name),
      desc: a.description || '',
      hidden: a.hidden === 1,
      icon: a.icon || null,
      iconGray: a.icongray || null,
      achieved: false,
      time: 0,
    }));
  }

  /** How many players have each one (percent), from Steam; kept for a few hours. */
  async rarity(appId) {
    const c = this.rarities.get(appId);
    if (c && Date.now() - c.at < RARITY_FRESH) return c.map;
    try {
      const j = await this.api('ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2', { gameid: appId });
      const list = (j && j.achievementpercentages && j.achievementpercentages.achievements) || [];
      const map = new Map(list.map((a) => [String(a.name), Number(a.percent)]));
      this.rarities.set(appId, { at: Date.now(), map });
      return map;
    } catch {
      return c ? c.map : null;
    }
  }

  /**
   * A game's achievements: { appId, total, unlocked, percent, known, source,
   * list: [{ id, name, desc, hidden, icon, iconGray, achieved, time, rarity }],
   * updated, error }. known: whether which ones are unlocked is known (Steam's
   * copy on this PC, or the Web API). rarity: also ask Steam how rare they are.
   */
  async get(appId, { refresh = false, lang = 'en', rarity = false } = {}) {
    appId = String(appId || '');
    if (!/^\d+$/.test(appId)) throw new Error('Not a Steam game.');
    const sl = LANGS[lang] || 'english';
    this.lang = sl;
    const ck = `${appId}|${sl}`;
    let out = this.cache.get(ck);
    if (!out || refresh || Date.now() - out.updated > FRESH) out = await this.read(appId, sl, refresh);
    if (rarity && out.total) {
      const map = await this.rarity(appId);
      if (map) out = { ...out, list: out.list.map((a) => ({ ...a, rarity: map.has(a.id) ? map.get(a.id) : null })) };
    }
    this.cache.set(ck, out);
    return out;
  }

  async read(appId, lang, refresh) {
    let error = null;
    let source = 'local';
    let local = null;
    try {
      local = await this.local(appId, lang);
    } catch (err) {
      error = err.message;
    }
    let list = local ? local.list : [];
    let known = !!(local && local.known);
    const key = !!this.friends.key();
    if (key && (!local || !list.length)) {
      try {
        const web = await this.webSchema(appId, lang);
        if (web && web.length) {
          list = web;
          source = 'steam';
        }
      } catch (err) {
        if (!err.none) error = err.message;
      }
    }
    if (key && list.length && (!known || refresh)) {
      try {
        const got = await this.webUnlocked(appId);
        if (got) {
          // Either side unlocked it: the PC's copy can be behind, or ahead of Steam's servers.
          list = list.map((a) => {
            const w = got.get(a.id);
            return w && w.achieved ? { ...a, achieved: true, time: Math.max(a.time || 0, w.time || 0) } : a;
          });
          known = true;
          if (source === 'local' && !local.known) source = 'steam';
        }
      } catch (err) {
        if (!known) error = err.message;
      }
    }
    const unlocked = list.filter((a) => a.achieved).length;
    return {
      appId,
      total: list.length,
      unlocked,
      percent: list.length ? Math.floor((unlocked / list.length) * 100) : 0,
      known,
      source,
      key,
      list,
      updated: Date.now(),
      error: list.length ? (known ? null : error) : error,
    };
  }

  /* -------------------------------------------------------------- */
  /* Unlocks while a game runs                                       */
  /* -------------------------------------------------------------- */

  /** The monitor's running games changed: watch the Steam ones, stop the rest (after a last look). */
  onRunning(list) {
    const now = new Map();
    for (const r of list || []) {
      const g = this.library.find(r.id);
      if (g && g.steamAppId && /^\d+$/.test(String(g.steamAppId))) now.set(String(g.steamAppId), g);
    }
    if (!this.enabled()) now.clear();
    for (const [appId, g] of now) if (!this.watches.has(appId)) this.watch(appId, g).catch(() => {});
    for (const appId of [...this.watches.keys()]) {
      if (now.has(appId)) continue;
      const w = this.watches.get(appId);
      this.watches.delete(appId);
      clearInterval(w.timer);
      clearInterval(w.webTimer);
      // Steam writes the stats as the game closes, too.
      setTimeout(() => this.check(appId, w).catch(() => {}), 5000);
    }
  }

  async watch(appId, g) {
    const w = { gameId: g.id, name: g.name, timer: 0, webTimer: 0, mtime: 0, have: null, busy: false };
    this.watches.set(appId, w);
    const first = await this.read(appId, this.lang, false).catch(() => null);
    if (!first || !first.total) {
      // No achievements here (or not readable yet): only the file is watched, in case it appears.
      w.have = new Set();
    } else w.have = new Set(first.list.filter((a) => a.achieved).map((a) => a.id));
    w.mtime = await this.statsTime(appId);
    if (this.watches.get(appId) !== w) return;
    w.timer = setInterval(async () => {
      const m = await this.statsTime(appId);
      if (m && m !== w.mtime) {
        w.mtime = m;
        this.check(appId, w).catch(() => {});
      }
    }, FILE_POLL);
    if (this.friends.key()) w.webTimer = setInterval(() => this.check(appId, w, true).catch(() => {}), WEB_POLL);
  }

  async statsTime(appId) {
    try {
      const { dir, account } = await this.paths();
      if (!account) return 0;
      return (await fs.promises.stat(path.join(dir, `UserGameStats_${account}_${appId}.bin`))).mtimeMs;
    } catch {
      return 0;
    }
  }

  /** Read the game's achievements again; each one unlocked since pops up. */
  async check(appId, w, web = false) {
    if (w.busy) return;
    w.busy = true;
    try {
      const now = await this.read(appId, this.lang, web);
      if (!now.total || !now.known) return;
      const fresh = now.list.filter((a) => a.achieved && !w.have.has(a.id));
      fresh.forEach((a) => w.have.add(a.id));
      this.cache.set(`${appId}|${this.lang}`, now);
      if (!fresh.length) return;
      this.send('achievements:changed', { appId, gameId: w.gameId });
      // The newest last (the pop-ups stack newest on top).
      fresh.sort((a, b) => (a.time || 0) - (b.time || 0));
      // The one that completes the game pops up as the PS5's platinum does.
      const all = now.unlocked >= now.total;
      for (const [i, a] of fresh.entries()) {
        this.send('notify', {
          title: w.name,
          body: a.name,
          image: a.icon,
          icon: 'trophy',
          kind: 'trophy',
          template: 'B',
          appId,
          achievementId: a.id,
          complete: all && i === fresh.length - 1,
        });
      }
    } finally {
      w.busy = false;
    }
  }

  stop() {
    for (const w of this.watches.values()) {
      clearInterval(w.timer);
      clearInterval(w.webTimer);
    }
    this.watches.clear();
  }
}

module.exports = { SteamAchievements, readKv };

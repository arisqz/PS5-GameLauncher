// Epic Games downloads: installs and updates under way in the Epic Games
// Launcher (the new one, %LOCALAPPDATA%\com.epicgames.eglv2), for the
// Downloads screen, the game hub and the tiles' progress bars. Everything is
// read from the launcher's own log (the newest logs\EpicGamesLauncher_*.log);
// nothing is sent to Epic and its auth folder isn't read.
//
//  - "ProductState transition ... new_state=X ... app_id=ns:item:appName":
//    Queued, Installing / Updating (downloading), Paused / CanResumeInstall,
//    CanLaunch (done).
//  - "(Install|Update) prepared, requesting the first chunk ... bytes=N": how
//    much this download fetches.
//  - "event Download.Started / Paused / Ended ... attempt_id=.. bytes_transferred=N".
//
// The launcher doesn't log a running byte count, so progress in between comes
// from EpicGamesLauncher.exe's network I/O (the helper's procIo, read about
// once a second while something downloads), as for Steam.
// (Port: src-tauri/src/epicdownloads.rs.)

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const BUSY_POLL = 1000;
const IDLE_POLL = 5000;
const FIRST_READ = 32 * 1024 * 1024; // at most this much of a log is read when we start looking at it
const PROCESS = 'epicgameslauncher'; // lower case, no .exe, as the monitor and procIo name it

const base = () => path.join(process.env.LOCALAPPDATA || '', 'com.epicgames.eglv2');

/** The launcher's product state -> our status (null: nothing to show). */
function statusOf(state) {
  switch (state) {
    case 'Queued':
    case 'WaitingForDiskSpace':
      return 'queued';
    case 'Installing':
    case 'Updating':
    case 'Downloading':
      return 'downloading';
    case 'Verifying':
    case 'Repairing':
    case 'Moving':
      return 'installing';
    case 'Paused':
    case 'CanResumeInstall':
    case 'CanResumeUpdate':
      return 'paused';
    default:
      return null;
  }
}

/** "2026-12-05T20:19:51.676053Z" (UTC) -> ms since 1970. */
function utcMs(line) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?/.exec(line);
  if (!m) return Date.now();
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], m[7] ? +m[7].padEnd(3, '0') : 0);
}

function fields(line) {
  const out = {};
  for (const m of line.matchAll(/\b([a-z_]+)=("[^"]*"|\S+)/g)) out[m[1]] = m[2].startsWith('"') && m[2].endsWith('"') ? m[2].slice(1, -1) : m[2];
  return out;
}

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

class EpicDownloads {
  /**
   * @param {object} o
   * @param {import('./library').Library} o.library
   * @param {{ request(cmd: string, args?: object, timeout?: number): Promise<any>, available(): boolean }} o.system
   * @param {{ procNames?: Map<string, number[]> }} o.monitor
   * @param {(channel: string, payload: any) => void} o.send
   * @param {() => object} o.state the whole downloads state (Steam's and these)
   * @param {() => void} [o.installed] a game finished installing (the library looks again)
   */
  constructor({ library, system, monitor, send, state, installed }) {
    Object.assign(this, { library, system, monitor, send, state, installed });
    this.log = null;
    this.pos = 0;
    this.products = new Map(); // app key -> { state, total, install, preparedAt, attempt, since }
    this.attempts = new Map(); // attempt id -> { key, bytes }: Paused / Ended events of this log
    this.io = null; // { t, pid, other }
    this.samples = [];
    this.speed = 0;
    this.live = new Map(); // app key -> { done, other, pid, total, last }
    this.notified = new Map(); // appid -> { status, gameId, name, install }
    this.lastSig = '';
    this.timer = null;
    this.stopped = false;
  }

  available() {
    try {
      return fs.statSync(path.join(base(), 'logs')).isDirectory();
    } catch {
      return false;
    }
  }

  start() {
    if (!this.available()) return;
    this.stopped = false;
    const tick = async () => {
      if (this.stopped) return;
      let busy = false;
      try {
        await this.readLog();
        busy = this.running() && [...this.products.values()].some((p) => ['downloading', 'installing', 'queued'].includes(statusOf(p.state)));
        if (busy) await this.sampleIo();
        else {
          this.samples = [];
          this.speed = 0;
        }
        this.announce();
        this.publish();
      } catch (err) {
        console.warn('[epic downloads]', err);
      }
      if (!this.stopped) this.timer = setTimeout(tick, busy ? BUSY_POLL : IDLE_POLL);
    };
    tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  running() {
    const names = this.monitor.procNames;
    return names ? names.has(PROCESS) : false;
  }

  /* ---------------------------------------------------------------- */
  /* The log                                                           */
  /* ---------------------------------------------------------------- */

  async newestLog() {
    const dir = path.join(base(), 'logs');
    let best = null;
    for (const name of await fsp.readdir(dir).catch(() => [])) {
      const n = name.toLowerCase();
      if (!n.startsWith('epicgameslauncher') || !n.endsWith('.log')) continue;
      const st = await fsp.stat(path.join(dir, name)).catch(() => null);
      if (st && (!best || st.mtimeMs > best.mtime)) best = { file: path.join(dir, name), mtime: st.mtimeMs };
    }
    return best && best.file;
  }

  /** Reads what the launcher wrote since the last look (a new log: its last FIRST_READ bytes). */
  async readLog() {
    const file = await this.newestLog();
    if (!file) return;
    const st = await fsp.stat(file).catch(() => null);
    if (!st) return;
    const len = st.size;
    if (this.log !== file || len < this.pos) {
      // The launcher started again (a new log): what the old one said is over.
      this.log = file;
      this.pos = Math.max(0, len - FIRST_READ);
      this.products.clear();
      this.attempts.clear();
      this.live.clear();
    }
    if (len <= this.pos) return;
    const fh = await fsp.open(file, 'r').catch(() => null);
    if (!fh) return;
    try {
      const buf = Buffer.alloc(len - this.pos);
      const { bytesRead } = await fh.read(buf, 0, buf.length, this.pos);
      // Whole lines only: the rest is read next time.
      const end = buf.subarray(0, bytesRead).lastIndexOf(10);
      if (end < 0) return;
      this.pos += end + 1;
      for (const line of buf.subarray(0, end).toString('utf8').split(/\r?\n/)) this.parseLine(line);
    } finally {
      await fh.close().catch(() => {});
    }
  }

  parseLine(line) {
    const state = line.includes('category=Library.ProductStateChanged');
    const prepared = line.includes('category=Download.InstallPrepared') || line.includes('category=Download.UpdatePrepared');
    const event = line.includes('category=Download.Started') || line.includes('category=Download.Paused') || line.includes('category=Download.Ended');
    if (!state && !prepared && !event) return;
    const at = utcMs(line);
    const f = fields(line);
    if (state) {
      if (!f.app_id || !f.new_state) return;
      let p = this.products.get(f.app_id);
      if (!p || !statusOf(p.state)) {
        // Something new starts: forget the last download's numbers.
        p = { state: '', total: 0, install: false, preparedAt: 0, attempt: '', since: at };
        this.products.set(f.app_id, p);
      }
      p.state = f.new_state;
      if (!statusOf(p.state)) {
        p.total = 0;
        p.attempt = '';
      }
    } else if (prepared) {
      if (!f.app_id) return;
      const p = this.product(f.app_id);
      p.total = Number(f.bytes) || 0;
      p.install = line.includes('category=Download.InstallPrepared');
      p.preparedAt = at;
      this.live.delete(f.app_id);
    } else {
      if (!f.namespace_id || !f.item_id || !f.app_name || !f.attempt_id) return;
      const key = `${f.namespace_id}:${f.item_id}:${f.app_name}`;
      if (line.includes('category=Download.Started')) this.product(key).attempt = f.attempt_id;
      else {
        const a = this.attempts.get(f.attempt_id) || { key, bytes: 0 };
        a.bytes = Math.max(a.bytes, Number(f.bytes_transferred) || 0);
        this.attempts.set(f.attempt_id, a);
      }
    }
  }

  product(key) {
    let p = this.products.get(key);
    if (!p) {
      p = { state: '', total: 0, install: false, preparedAt: 0, attempt: '', since: Date.now() };
      this.products.set(key, p);
    }
    return p;
  }

  /* ---------------------------------------------------------------- */
  /* Progress                                                          */
  /* ---------------------------------------------------------------- */

  async sampleIo() {
    if (!this.system.available()) return;
    try {
      const list = await this.system.request('procIo', { name: PROCESS }, 3000);
      const p = (list || []).sort((x, y) => y.other - x.other)[0];
      if (!p) return;
      const now = { t: Date.now(), pid: p.pid, other: Number(p.other) };
      if (this.io && this.io.pid !== now.pid) {
        // The launcher restarted: its counters started again from zero.
        this.samples = [];
        this.live.clear();
      }
      this.samples = this.samples.filter((x) => now.t - x.t <= 30000);
      this.samples.push(now);
      const first = this.samples.find((x) => now.t - x.t <= 4000);
      if (first && now.t - first.t >= 900) this.speed = Math.max(0, (now.other - first.other) / ((now.t - first.t) / 1000));
      this.io = now;
    } catch {}
  }

  /**
   * The launcher's traffic counter when a download was prepared: from the
   * samples taken around then, or (it started before we looked) everything
   * but what the session's other downloads fetched.
   */
  anchor(key, p, io) {
    const same = this.samples.filter((x) => x.pid === io.pid);
    const before = same.filter((x) => x.t <= p.preparedAt).pop();
    const after = same.find((x) => x.t >= p.preparedAt);
    if (before && after && after.t - before.t <= 10000) {
      const k = after.t > before.t ? (p.preparedAt - before.t) / (after.t - before.t) : 0;
      return { done: 0, other: before.other + (after.other - before.other) * k, pid: io.pid, total: p.total, last: 0 };
    }
    let others = 0;
    for (const [id, a] of this.attempts) if (id !== p.attempt || a.key !== key) others += a.bytes;
    const done = Math.min(Math.max(0, io.other - others), p.total * 0.98);
    return { done, other: io.other, pid: io.pid, total: p.total, last: done };
  }

  /** Epic games being installed or updated, shaped like SteamDownloads' items. */
  items() {
    if (!this.log || ![...this.products.values()].some((p) => statusOf(p.state))) return [];
    const games = this.library.games;
    const running = this.running();
    const out = [];
    let taken = false; // the traffic goes to one download (the launcher fetches one at a time)
    const keys = [...this.products.keys()].sort((a, b) => this.products.get(b).preparedAt - this.products.get(a).preparedAt);
    for (const key of keys) {
      const p = this.products.get(key);
      let status = statusOf(p.state);
      if (!status) {
        this.live.delete(key);
        continue;
      }
      const appName = key.split(':').pop();
      // Add-ons and other parts of a game have no tile of their own.
      const game = games.find((g) => g.id === `epic-${appName}`);
      if (!game) continue;
      if (!running && status !== 'paused') status = 'paused'; // the launcher closed in the middle: it picks up again when it starts
      let done = 0;
      let bps = 0;
      let phase = '';
      if (status === 'downloading' && !p.total) phase = 'preparing';
      const io = this.io && Date.now() - this.io.t < 10000 ? this.io : null;
      if (status === 'downloading' && p.total > 0 && !taken && io) {
        const l = this.live.get(key);
        if (!l || l.pid !== io.pid || l.total !== p.total) this.live.set(key, this.anchor(key, p, io));
        const lv = this.live.get(key);
        taken = true;
        done = Math.max(0, lv.done + io.other - lv.other);
        bps = this.speed;
        if (done >= p.total) {
          // Everything is in: the launcher puts the files together.
          status = 'installing';
          phase = 'committing';
          bps = 0;
        }
        done = Math.min(done, p.total);
        lv.last = done;
      } else {
        // Paused or queued again: where it got to.
        const lv = this.live.get(key);
        if (lv && lv.total === p.total) done = Math.min(lv.last, p.total);
      }
      out.push({
        appid: `epic:${appName}`,
        source: 'epic',
        gameId: game.id,
        name: game.name,
        status,
        phase,
        install: p.install || game.installed === false,
        total: p.total,
        done,
        stageTotal: 0,
        staged: 0,
        speed: Math.round(bps),
        eta: bps > 0 && p.total > done ? Math.round((p.total - done) / bps) : null,
        error: '',
        scheduled: 0,
        launcherRunning: running,
        since: p.preparedAt || p.since,
      });
    }
    return out;
  }

  /* ---------------------------------------------------------------- */
  /* Telling the interface                                             */
  /* ---------------------------------------------------------------- */

  publish() {
    const list = this.items();
    const busy = list.some((i) => i.status === 'downloading' || i.status === 'installing');
    const sig = JSON.stringify(list.map((i) => [i.appid, i.status, i.phase, i.total, i.launcherRunning, busy ? Math.round(i.done / 1e5) : i.done]));
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this.send('downloads:state', this.state());
  }

  notify(n) {
    this.send('notify', { icon: 'download', kind: 'downloads', ...n });
  }

  /** "Downloading" when one starts, "Download complete" / "Update complete" when the launcher says it can be played. */
  announce() {
    const list = this.items();
    for (const [appid, was] of this.notified) {
      if (list.some((i) => i.appid === appid)) continue;
      this.notified.delete(appid);
      const appName = appid.replace(/^epic:/, '');
      const finished = [...this.products].some(([k, p]) => k.split(':').pop() === appName && (p.state === 'CanLaunch' || p.state === 'Running'));
      if (!finished) continue;
      this.notify({ title: was.install ? 'Download complete' : 'Update complete', body: was.name, gameId: was.gameId });
      if (was.install && this.installed) this.installed();
    }
    for (const i of list) {
      const was = this.notified.get(i.appid);
      if (was && was.status === i.status) continue;
      this.notified.set(i.appid, { status: i.status, gameId: i.gameId, name: i.name, install: i.install });
      const busy = (x) => x === 'downloading' || x === 'installing';
      if (busy(i.status) && !(was && (busy(was.status) || was.status === 'paused'))) {
        this.notify({ title: i.install ? 'Downloading' : 'Downloading update', body: i.total ? `${i.name} · ${fmtBytes(i.total)}` : i.name, gameId: i.gameId, silent: !was });
      }
    }
  }
}

module.exports = { EpicDownloads, utcMs, statusOf };

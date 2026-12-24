// Bridge to native/syshelper.exe: media sessions, system volume, playback
// devices, monitor brightness and more. The helper is a long-running child process that speaks one JSON
// object per line over stdin/stdout.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');
const { EventEmitter } = require('events');

const NATIVE_DIR = path.join(__dirname, 'native').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
const EXE = path.join(NATIVE_DIR, 'syshelper.exe');
// What the helper writes to stderr: only something going wrong, such as a fatal
// error in libVIIPER (Go prints it there before it aborts the process).
const ERROR_LOG = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'PS5 Game Launcher', 'helper-errors.log') : null;

function errorLog() {
  if (!ERROR_LOG) return 'ignore';
  try {
    fs.mkdirSync(path.dirname(ERROR_LOG), { recursive: true });
    if (fs.existsSync(ERROR_LOG) && fs.statSync(ERROR_LOG).size > 256 * 1024) fs.unlinkSync(ERROR_LOG);
    const fd = fs.openSync(ERROR_LOG, 'a');
    fs.writeSync(fd, `--- ${new Date().toISOString()} helper started\n`);
    return fd;
  } catch {
    return 'ignore';
  }
}

class SystemBridge extends EventEmitter {
  constructor() {
    super();
    this.forward = false;
    this.proc = null;
    this.pending = new Map();
    this.nextId = 1;
    this.failures = 0;
    this.art = { key: null, app: null, data: null };
    this.queues = new Map(); // coalesced setters: name -> { busy, next }
  }

  available() {
    return process.platform === 'win32' && fs.existsSync(EXE);
  }

  start() {
    // Once stopped (the launcher is quitting) it stays stopped: a request made
    // on the way out would otherwise start a new helper that dies half set up.
    if (this.proc || this.stopped || !this.available()) return;
    // detached: keep the helper out of Node's kill-on-close job, so if the
    // launcher ever dies it still gets to resume a paused game before exiting
    // (it exits by itself as soon as its stdin closes).
    const stderr = errorLog();
    const proc = spawn(EXE, [], { windowsHide: true, detached: true, stdio: ['pipe', 'pipe', stderr] });
    if (typeof stderr === 'number') fs.closeSync(stderr); // the helper has its own handle to it
    this.proc = proc;
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.event) {
        // Unsolicited events, e.g. { event: 'guide' } or { event: 'pad', action: 'down' }
        this.emit(msg.event, msg);
        return;
      }
      if (msg.id == null) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error || 'helper error'));
    });
    proc.on('exit', () => {
      if (this.proc === proc) this.proc = null;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('helper exited'));
      }
      this.pending.clear();
      this.failures++;
    });
    proc.on('error', () => {});
    if (this.forward || this.keepForward) setTimeout(() => this.setPadForward(this.forward), 300);
    if (this.passthroughArgs) setTimeout(() => this.request('passthrough', this.passthroughArgs).catch(() => {}), 600);
    if (this.captureButton) setTimeout(() => this.request('captureButton', { value: true }).catch(() => {}), 300);
  }

  request(cmd, args = {}, timeout = 8000) {
    if (!this.available()) return Promise.reject(new Error('System helper is not available'));
    if (this.stopped) return Promise.reject(new Error('System helper is stopped'));
    if (!this.proc) {
      if (this.failures > 5) return Promise.reject(new Error('System helper keeps crashing'));
      this.start();
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${cmd} timed out`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        // id last: an argument must never overwrite the request id.
        this.proc.stdin.write(`${JSON.stringify({ ...args, id, cmd })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** Run setters one at a time and only send the newest value (sliders fire a lot). */
  coalesce(name, value, run) {
    let q = this.queues.get(name);
    if (!q) {
      q = { busy: false, next: undefined, waiters: [] };
      this.queues.set(name, q);
    }
    q.next = value;
    return new Promise((resolve) => {
      q.waiters.push(resolve);
      const pump = async () => {
        if (q.busy || q.next === undefined) return;
        q.busy = true;
        const v = q.next;
        q.next = undefined;
        let result;
        try {
          result = await run(v);
        } catch {
          result = null;
        }
        q.busy = false;
        if (q.next !== undefined) pump();
        else {
          const ws = q.waiters.splice(0);
          ws.forEach((w) => w(result));
        }
      };
      pump();
    });
  }

  /* -------------------------------------------------------------- */

  async media(app, knownKey) {
    const state = await this.request('media', { app: app || '' });
    if (!state || !state.active) return state || { active: false, sessions: [] };
    const artKey = `${state.app}|${state.key}`;
    const attempts = this.art.key === artKey ? this.art.attempts : 0;
    if (!attempts || (!this.art.data && attempts < 4 && Date.now() >= this.art.retry)) {
      const row = await this.request('media', { app: state.app, art: true }).catch(() => null);
      const data = row?.app === state.app && row.key === state.key ? row.art || null : null;
      this.art = { key: artKey, data, attempts: attempts + 1, retry: Date.now() + 2000 * (2 ** attempts) };
    }
    state.artKey = this.art.data ? artKey : null;
    if (knownKey !== artKey && this.art.data) state.art = this.art.data;
    return state;
  }

  mediaCommand(app, action, value) {
    return this.request('mediaCmd', { app: app || '', action, value: value || 0 });
  }

  volume() {
    return this.request('volume');
  }

  setVolume(v) {
    return this.coalesce('volume', v, (x) => this.request('setVolume', { value: Math.round(x) }));
  }

  setMute(m) {
    return this.request('setMute', { value: !!m });
  }

  audioOutputs() {
    return this.request('audioOutputs', {}, 8000);
  }

  setAudioOutput(id) {
    return this.request('setAudioOutput', { device: String(id || '') }, 8000);
  }

  audioInputs() {
    return this.request('audioInputs', {}, 8000);
  }

  setAudioInput(id) {
    return this.request('setAudioInput', { device: String(id || '') }, 8000);
  }

  brightness() {
    return this.request('brightness', {}, 15000);
  }

  setBrightness(v, index = -1) {
    return this.coalesce(`brightness:${index}`, v, (x) => this.request('setBrightness', { value: Math.round(x), index }, 15000));
  }

  nightLight() {
    return this.request('readWindowsNightLight');
  }

  setNightLight(on) {
    return this.request('setWindowsNightLight', { value: on });
  }

  /** HDR per display: [{ name, supported, on }]. */
  hdr() {
    return this.request('hdr');
  }

  /** index: one display (as listed by hdr()), -1 for every one that has HDR. */
  setHdr(on, index = -1) {
    return this.request('setHdr', { value: !!on, index }, 15000);
  }

  bluetooth() {
    return this.request('bt', {}, 20000);
  }

  bluetoothRadio(on) {
    return this.request('btRadio', { value: !!on }, 20000);
  }

  bluetoothConnect(address, connect) {
    return this.request(connect ? 'btConnect' : 'btDisconnect', { address }, 15000);
  }

  bluetoothPair(id) {
    return this.request('btPair', { device: id }, 70000);
  }

  bluetoothUnpair(id) {
    return this.request('btUnpair', { device: id }, 35000);
  }

  bluetoothScan(action) {
    const cmd = { start: 'btScanStart', stop: 'btScanStop' }[action] || 'btScan';
    return this.request(cmd, {}, 10000);
  }

  setPadForward(on) {
    this.forward = !!on;
    return this.request('padForward', { value: this.forward || !!this.keepForward }).catch(() => {});
  }

  /** Keep controller buttons coming even without the overlay (controller passthrough). */
  keepPadForward(on) {
    this.keepForward = !!on;
    return this.setPadForward(this.forward);
  }

  foreground() {
    return this.request('fgGet', {}, 3000).catch(() => null);
  }

  focusWindow(hwnd) {
    if (!hwnd) return Promise.resolve(false);
    return this.request('fgSet', { hwnd: Number(hwnd) }, 3000).catch(() => false);
  }

  stop() {
    this.stopped = true;
    if (this.proc) {
      // Closing stdin makes the helper resume any paused game and exit by itself.
      const proc = this.proc;
      this.proc = null;
      try {
        proc.stdin.end();
      } catch {}
      setTimeout(() => {
        try {
          proc.kill();
        } catch {}
      }, 3000).unref();
    }
  }
}

module.exports = { SystemBridge };

// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import transport from '../scripts/linux-electron/transport.cjs';

function frame(meta, bytes = Buffer.alloc(0)) {
  const header = Buffer.from(JSON.stringify(meta));
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32LE(header.length, 0);
  prefix.writeUInt32LE(bytes.length, 4);
  return Buffer.concat([prefix, header, bytes]);
}

function connect() {
  const requests = [], events = [], errors = [];
  const socket = new Duplex({
    read() {},
    write(line, _, done) { requests.push(JSON.parse(line)); done(); },
  });
  const host = transport(socket, (...args) => events.push(args), e => errors.push(e));
  return { host, socket, requests, events, errors };
}

test('Linux host handles split frames, events, raw media and out-of-order replies', async () => {
  const { host, socket, requests, events } = connect();
  const a = host.request({ op: 'asset', url: 'app://localhost/art/a.png' });
  const b = host.request({ op: 'ipc_bin', channel: 'theme:audio', args: [] });
  assert.deepEqual(requests.map(m => m.id), [1, 2]);
  const bytes = Buffer.from([255, 0, 10, 0, 128]);
  const frames = Buffer.concat([
    frame({ event: 'notify', value: 'こんにちは' }),
    frame({ id: 2, binary: true }, bytes),
    frame({ id: 1, status: 206, headers: { 'content-type': 'image/png' } }, bytes),
  ]);
  for (const byte of frames.subarray(0, 21)) socket.push(Buffer.of(byte));
  socket.push(frames.subarray(21));
  assert.deepEqual(Buffer.from(await b), bytes);
  assert.deepEqual((await a).data, bytes);
  assert.deepEqual(events, [['notify', 'こんにちは']]);
  socket.destroy();
});

test('Backend errors stay scoped to the requesting call and EOF cancels pending requests', async () => {
  const { host, socket, errors } = connect();
  const a = assert.rejects(host.request({ op: 'ipc' }), /missing/);
  const b = assert.rejects(host.request({ op: 'ipc' }), /disconnected/);
  socket.push(frame({ id: 1, error: 'missing' }));
  socket.push(null);
  await Promise.all([a, b]);
  assert.equal(errors.length, 1);
  await assert.rejects(host.request({ op: 'ipc' }), /closed/);
});

test('Corrupt lengths fail before buffering an unbounded payload', async () => {
  const { host, socket } = connect();
  const reply = host.request({ op: 'asset' });
  socket.push(Buffer.alloc(8, 255));
  await assert.rejects(reply, /Invalid launcher reply size/);
});

test('Preload exposes only the launcher bridge to the internal top-level UI', () => {
  const preload = readFileSync(new URL('../scripts/linux-electron/preload.cjs', import.meta.url), 'utf8');
  function open(href, isMainFrame) {
    const exposed = {};
    vm.runInNewContext(preload, {
      location: { href }, process: { isMainFrame },
      require: () => ({
        webUtils: {}, ipcRenderer: { on() {} },
        contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } },
      }),
    });
    return exposed;
  }
  const main = 'app://localhost/ui/index.html';
  assert.deepEqual(open(main, false), {});
  assert.deepEqual(open('https://localhost/ui/index.html', true), {});
  assert.deepEqual(open('app://localhost/art/other.html', true), {});
  const { linuxHost } = open(main, true);
  const popup = open('app://localhost/ui/overlay.html', true).linuxHost;
  assert.equal(popup.webviewWindow.getCurrentWebviewWindow().label, 'overlay');
  assert.equal(typeof popup.ready, 'function');
  assert.equal(popup.pathForFile, undefined);
  assert.equal(linuxHost.ready, undefined);
  assert.deepEqual(open('app://localhost/ui/overlay.html', false), {});
  assert.equal(typeof linuxHost.core.invoke, 'function');
  assert.equal(linuxHost.ipcRenderer, undefined);
});

test('Guide preserves fullscreen and the launcher remembers its mode before a game maps', async () => {
  const main = readFileSync(new URL('../scripts/linux-electron/main.cjs', import.meta.url), 'utf8');
  let dispatch, incoming, fullscreen = true, focused = true, restores = 0;
  const webContents = {
    mainFrame: { url: 'app://localhost/ui/index.html' },
    setWindowOpenHandler() {}, on() {}, send() {},
  };
  let popup, destroyed = 0;
  const sent = [];
  class Window {
    constructor(options) {
      if (options.transparent) {
        popup = this;
        this.webContents = { ...webContents, mainFrame: { url: 'app://localhost/ui/overlay.html' },
          send(...args) { sent.push(args); } };
        assert.equal(options.webPreferences.sandbox, true);
        assert.equal(options.webPreferences.nodeIntegration, false);
      } else this.webContents = webContents;
    }
    getBounds() { return {}; }
    show() {}
    destroy() { destroyed++; }
    isFullScreen() { return fullscreen; }
    setFullScreen(value) { fullscreen = value; }
    isFocused() { return focused; }
    focus() { focused = true; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isDestroyed() { return false; }
    isVisible() { return true; }
    restore() { restores++; }
    minimize() {}
    on() {}
    async loadURL() {}
  }
  const electron = {
    screen: { getDisplayMatching: () => ({ bounds: { width:1280, height:720 } }) },
    app: {
      commandLine: { getSwitchValue: () => '/tmp/profile', hasSwitch: () => false, appendSwitch() {} },
      setPath() {}, enableSandbox() {}, requestSingleInstanceLock: () => true,
      on() {}, whenReady: () => Promise.resolve(),
    },
    session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    ipcMain: { handle: (_, fn) => { dispatch = fn; } },
    BrowserWindow: Window,
  };
  const modules = {
    electron,
    'node:path': await import('node:path'),
    'node:child_process': { spawn: () => ({ on() {}, stdio: [] }) },
    './transport.cjs': (_, fn) => {
      incoming = fn;
      return { state() {}, request: async () => { focused = fullscreen = false; } };
    },
  };
  vm.runInNewContext(main, {
    require: name => modules[name], __dirname: '/app', clearTimeout, setTimeout,
    process: { argv: [], resourcesPath: '/resources' },
  });
  await new Promise(resolve => setImmediate(resolve));
  incoming('host:ready', true);
  incoming('host:window', 'restore');
  assert.equal(restores, 0);
  for (const mode of [true, false]) {
    fullscreen = mode;
    await dispatch({ sender: webContents, senderFrame: webContents.mainFrame }, 'ipc', 'game:launch', ['fixture']);
    incoming('host:window', 'minimize');
    incoming('host:window', 'restore');
    assert.equal(fullscreen, mode);
    assert.equal(focused, true);
  }
  focused = false;
  incoming('game:running', [{id:'fixture'}]);
  incoming('pad:action', 'guide');
  const event = { sender: popup.webContents, senderFrame: popup.webContents.mainFrame };
  await dispatch(event, 'ipc', 'overlay:ready', []);
  assert.equal(sent.at(-1)[1], 'overlay:open');
  await assert.rejects(dispatch(event, 'ipc', 'window:action', ['close']), /Main window/);
  incoming('pad:action', { action:'confirm' });
  assert.equal(sent.at(-1)[1], 'pad:action');
  incoming('game:running', []);
  assert.equal(destroyed, 1);
  await assert.rejects(dispatch(event, 'ipc', 'overlay:ready', []), /Invalid launcher/);
});

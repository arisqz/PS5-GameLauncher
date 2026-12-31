// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = Object.assign(new EventTarget(), { api: { on() {} } });
globalThis.document = Object.assign(new EventTarget(), {
  hasFocus: () => true,
  getElementById: () => null,
  body: { dataset: {}, classList: { add() {} } },
});
globalThis.location = { href: 'http://app.localhost/ui/index.html' };
globalThis.IntersectionObserver = class { observe() {} };
globalThis.ResizeObserver = class { observe() {} };

const { state } = await import('../renderer/js/state.js');
const { buildSchema } = await import('../renderer/js/views/settingsSchema.js');
function settings(platform, features = {}) {
  state.info = { platform, features };
  state.settings = {};
  return new Map(buildSchema({}).map(c => [c.id, c]));
}

test('Linux guide covers supported features and avoids Windows instructions', () => {
  const linux = settings('linux');
  assert.equal(linux.keys().next().value, 'guide');
  const pages = linux.get('guide').sections;
  const text = pages.flatMap(page => page.items().map(row => row.label)).join(' ');
  assert.match(text, /Steam games/);
  assert.match(text, /PipeWire/);
  assert.doesNotMatch(text, /Windows|HidHide|VIIPER|Xbox Game Bar|\.lnk/);
  assert.ok(!pages.some(page => page.label === 'Brightness'));
  assert.ok(settings('linux', { brightness: true }).get('guide').sections.some(page => page.label === 'Brightness'));
});

test('Linux remapping uses an independent opt-in and controller output model', async () => {
  const linux = settings('linux');
  state.info.linuxElectron = 'test';
  const pages = linux.get('accessories').sections;
  const editor = pages.find(s => s.label === 'Controller Layout');
  const rows = editor.items();
  const toggle = rows.find(row => row.label === 'Virtual Controller');
  const output = rows.find(row => row.label === 'Default Output');
  assert.equal(output.get(), 'xbox360');
  assert.equal(toggle.get(), false);
  assert.doesNotMatch(JSON.stringify(rows), /HidHide|VIIPER|Touch Pad Click/);
  assert.ok(pages.find(s => s.label === 'Guide Button').items().some(r => r.key === 'overlay'));
  window.api.passthroughStatus = async () => ({ available: true });
  window.api.setSettings = async patch => ({ ...state.settings, ...patch });
  try {
    await toggle.set(true);
    assert.equal(toggle.get(), true);
    assert.equal(state.settings.controllerPassthrough, undefined);
    await output.set('dualsense');
    assert.equal(state.settings.linuxPadEmulation, 'dualsense');
    assert.equal(state.settings.passthroughEmulation, undefined);
    await toggle.set(false);
    assert.equal(toggle.get(), false);
  } finally {
    delete window.api.passthroughStatus;
    delete window.api.setSettings;
  }
});

test('Per-game Linux model, real controller and default round-trip', async () => {
  const { linuxGamePatch, linuxGameMode } = await import('../renderer/js/linuxPads.js');
  const game = {};
  for (const mode of ['dualshock4', 'real', 'dualsense', 'xbox360', 'default']) {
    Object.assign(game, linuxGamePatch(game, mode));
    assert.equal(linuxGameMode(game), mode);
    assert.equal(linuxGamePatch(game, mode), null);
  }
  assert.equal(linuxGamePatch(game, undefined), null);
  assert.equal(linuxGamePatch(game, 'unsupported'), null);
});

test('Start at Sign-In toggles the stored value in both directions', async t => {
  const { sfx } = await import('../renderer/js/sound.js');
  t.mock.method(sfx, 'toggle', () => {});
  const { activateRow } = await import('../renderer/js/ui/rows.js');
  const startup = settings('linux').get('system').sections.find(s => s.label === 'Startup');
  const row = startup.items().find(d => d?.key === 'launchAtStartup');
  const writes = [];
  window.api.setSettings = async patch => {
    writes.push(patch);
    return { ...state.settings, ...patch };
  };
  try {
    for (const value of [true, false]) {
      await activateRow(row, null, () => {});
      assert.equal(state.settings.launchAtStartup, value);
    }
    assert.deepEqual(writes, [{ launchAtStartup: true }, { launchAtStartup: false }]);
  } finally {
    delete window.api.setSettings;
  }
});

test('a stopped Bluetooth service ends discovery and allows retry on Linux', async t => {
  const { startScan, sys } = await import('../renderer/js/system.js');
  const pages = settings('linux', { bluetooth: true }).get('bluetooth').sections;
  const calls = [];
  let poll;
  t.mock.method(globalThis, 'setInterval', fn => { poll = fn; return 42; });
  const cleared = t.mock.method(globalThis, 'clearInterval', () => {});
  window.api.btScan = async op => {
    calls.push(op);
    if (op === 'results') throw new Error('Failed to connect to bluetoothd.');
  };
  try {
    await startScan();
    await poll();
    assert.deepEqual(calls, ['start', 'results', 'stop']);
    assert.equal(cleared.mock.calls.at(-1).arguments[0], 42);
    assert.equal(sys.btScan.scanning, false);
    assert.ok(pages[1].items().some(r => r.label.includes('bluetoothd')));
    assert.ok(pages[1].items().some(r => r.label === 'Search Again' && !r.disabled));
  } finally {
    delete window.api.btScan;
    sys.btScan = null;
  }
});

test('leaving Bluetooth before discovery starts prevents a late polling timer', async t => {
  const { startScan, stopScan, sys } = await import('../renderer/js/system.js');
  const timer = t.mock.method(globalThis, 'setInterval', () => 42);
  let finish;
  window.api.btScan = async op => {
    if (op === 'start') await new Promise(resolve => { finish = resolve; });
  };
  try {
    const pending = startScan();
    stopScan();
    finish();
    await pending;
    assert.equal(timer.mock.callCount(), 0);
    assert.equal(sys.btScan.scanning, false);
  } finally {
    delete window.api.btScan;
    sys.btScan = null;
  }
});

test('Linux restarts the output stream without allocating a new audio graph per return', async () => {
  const { recoverAudioOutput, resetAudio, unlockAudio } = await import('../renderer/js/sound.js');
  const original = globalThis.AudioContext;
  const calls = [];
  globalThis.AudioContext = class {
    sampleRate = 48000;
    state = 'running';
    constructor() { calls.push('new'); }
    createGain() { return { gain: {}, connect() {} }; }
    async suspend() { calls.push('suspend'); }
    async resume() { calls.push('resume'); }
    async close() { calls.push('close'); }
  };
  try {
    await recoverAudioOutput('linux');
    assert.deepEqual(calls, []);
    unlockAudio();
    await recoverAudioOutput('linux');
    unlockAudio();
    assert.deepEqual(calls, ['new', 'suspend', 'resume']);
    const pending = recoverAudioOutput('linux');
    resetAudio(); // the output device changed while suspension was pending
    unlockAudio();
    await pending;
    assert.deepEqual(calls.slice(3), ['suspend', 'close', 'new']);
    await recoverAudioOutput('win32');
    assert.equal(calls.at(-1), 'close');
  } finally {
    resetAudio();
    if (original === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = original;
  }
});

test('missing Linux tools show instructions without trying to scan', () => {
  const linux = settings('linux');
  for (const [id, tool] of [['network', 'nmcli'], ['bluetooth', 'bluetoothctl']]) {
    const category = linux.get(id);
    category.onEnter?.();
    assert.equal(category.sections.length, 1);
    assert.ok(category.sections[0].items().some(row => row.value?.includes(tool)));
    assert.equal(category.sections[0].onEnter, undefined);
  }
  for (const platform of ['linux', 'win32']) {
    const enabled = settings(platform, { network: true, bluetooth: true });
    assert.ok(enabled.get('bluetooth').sections.some(page => page.label === 'Add a Device'));
    assert.ok(enabled.get('network').sections.some(page => page.label === 'Set Up Internet Connection'));
  }
  const windows = settings('win32');
  assert.ok(windows.get('guide').sections.some(page => page.label === 'Controller in Games'));
  assert.ok(windows.get('bluetooth').sections.length > 1);
});

test('all settings categories are reachable on Linux even without desktop tools', () => {
  const win = settings('win32');
  for (const features of [{}, { audio: true, devices: true, network: true, bluetooth: true, brightness: true }]) {
    const linux = settings('linux', features);
    assert.deepEqual([...linux.keys()], [...win.keys()]);
    for (const category of linux.values()) assert.ok(category.sections.length && category.sections.every(Boolean), category.id);
    const debug = linux.get('system').sections.find(s => s.label === 'Debug');
    assert.deepEqual(debug.items().filter(Boolean).map(row => row.key), ['debugMode']);
    state.settings.debugMode = true;
    assert.deepEqual(debug.items().filter(Boolean).map(row => row.label),
      ['Debug Mode', 'Performance Overlay', 'Export Diagnostic Report']);
  }
});

test('Linux setup and System use the same tool checks, without changing Windows setup', async () => {
  const { setupSteps } = await import('../renderer/js/views/setup.js');
  const linux = settings('linux', { audio: true, devices: false, bluetooth: true });
  const steps = setupSteps();
  assert.deepEqual(steps.map(step => step.id),
    ['language', 'appearance', 'desktopSupport', 'localProfile', 'folders', 'sounds', 'themes']);
  const rows = steps.find(step => step.id === 'desktopSupport').rows();
  assert.deepEqual(rows, linux.get('system').sections.find(s => s.label === 'Desktop Support').items().slice(1));
  assert.equal(rows.find(row => row.label === 'System Volume').value, 'Detected');
  assert.equal(rows.find(row => row.label === 'Audio Devices').value, 'Not detected');
  state.missingAudioPlugins = ['wavparse'];
  const playback = () => steps.find(step => step.id === 'desktopSupport').rows().find(row => row.label === 'Launcher Audio');
  assert.equal(playback().value, 'Missing plugins');
  assert.match(playback().desc, /gst-plugins-good/);
  state.missingAudioPlugins = [];
  assert.equal(playback().value, 'Detected');
  delete state.missingAudioPlugins;
  settings('win32');
  assert.ok(setupSteps().some(s => s.id === 'guideButton'));
  assert.ok(!setupSteps().some(s => s.id === 'desktopSupport'));
});

test('only Linux effect buffers are scaled above 1080p', async () => {
  const { effectPixelRatio } = await import('../renderer/js/ui/ps5light.js');
  const box = { width: 2560, height: 1440 };
  assert.equal(effectPixelRatio(box, 1, true), .75);
  assert.equal(effectPixelRatio(box, 1, false), 1);
  assert.equal(effectPixelRatio({ width: 1280, height: 720 }, 1, true), 1);
  assert.equal(effectPixelRatio({ width: 1920, height: 1080 }, 2, true), 1);
});

test('Linux hat and browser D-pad navigate once, stop on blur and preserve stick input', async () => {
  settings('linux');
  const input = await import('../renderer/js/input.js');
  const pad = { index: 0, connected: true, id: 'GameSir', axes: [0, 0],
    buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) };
  const calls = [];
  const original = Object.getOwnPropertyDescriptor(navigator, 'getGamepads');
  const savedRAF = globalThis.requestAnimationFrame;
  const frames = [];
  Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => [pad] });
  globalThis.requestAnimationFrame = fn => frames.push(fn);
  input.setHandler(action => calls.push(action));
  const hat = dpad => input.linuxDpad({ slot: 1, kind: 'xbox', dpad });
  try {
    input.useGamepadApi();
    frames.shift()(0);
    hat(8);
    pad.buttons[15].pressed = true;
    frames.shift()(10);
    hat(0);
    pad.buttons[15].pressed = false;
    frames.shift()(20);
    hat(4);
    hat(4);
    hat(0);
    pad.axes[1] = -1;
    frames.shift()(30);
    pad.axes[1] = 0;
    pad.connected = false;
    input.linuxButton({ action: 'confirm', kind: 'xbox' });
    pad.connected = true;
    pad.buttons[0].pressed = true;
    frames.shift()(40);
    input.linuxButton({ action: 'confirm', kind: 'xbox' });
    pad.buttons[0].pressed = false;
    frames.shift()(50);
    pad.buttons[0].pressed = true;
    frames.shift()(60);
    window.dispatchEvent(new Event('blur'));
    document.hasFocus = () => false;
    hat(2);
    input.linuxButton({ action: 'back', kind: 'ps' });
    assert.deepEqual(calls, ['right', 'left', 'up', 'confirm', 'confirm']);
  } finally {
    document.hasFocus = () => true;
    input.linuxDpad({ slot: 1, dpad: 0, removed: true });
    if (original) Object.defineProperty(navigator, 'getGamepads', original);
    else delete navigator.getGamepads;
    globalThis.requestAnimationFrame = savedRAF;
  }
});

// Run with Node 22.7+ using node --test tests/renderer.test.mjs.
// No launcher, controllers, artwork or desktop session required.
import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = new EventTarget();
window.api = { on() {} };
globalThis.document = Object.assign(new EventTarget(), {
  hasFocus: () => true,
  body: { dataset: {}, classList: { add() {} } },
});
globalThis.location = { href: 'http://app.localhost/ui/index.html' };
Object.defineProperty(navigator, 'hardwareConcurrency', { value: 8 });

test('a held stick or button does not activate Home when the game loses focus', async () => {
  const frames = [];
  globalThis.requestAnimationFrame = (fn) => frames.push(fn);
  const pad = (index) => ({ index, connected: true, axes: [0, 0], buttons: [{ pressed: false }] });
  const pads = [pad(0), pad(1)];
  navigator.getGamepads = () => pads;
  const input = await import('../renderer/js/input.js');
  const actions = [];
  input.setHandler((action) => actions.push(action));
  input.useGamepadApi();
  function frame(time) {
    assert.equal(frames.length, 1, 'one polling loop');
    frames.shift()(time);
  }
  frame(0);
  pads[0].axes[0] = 1;
  frame(10);
  frame(380);
  assert.deepEqual(actions, ['right', 'right']);

  // WebView2 can stop animation frames immediately on minimize. No poll
  // observes the intermediate unfocused state in this case.
  window.dispatchEvent(new Event('blur'));
  pads[1].buttons[0].pressed = true;
  window.dispatchEvent(new Event('focus'));
  frame(2000);
  frame(2500);
  assert.equal(actions.length, 2);
  pads[0].axes[0] = 0;
  pads[1].buttons[0].pressed = false;
  frame(2600);
  pads[0].axes[1] = -1;
  pads[1].buttons[0].pressed = true;
  frame(2700);
  frame(2800);
  assert.deepEqual(actions, ['right', 'right', 'up', 'confirm']);
  pads.length = 0;
  frame(2900);
  assert.equal(frames.length, 0, 'idle after disconnect');
});

globalThis.OffscreenCanvas = class {};
const pool = [];
globalThis.Worker = class {
  constructor() { pool.push(this); }
  postMessage(msg) { this.msg = msg; }
  terminate() { this.stopped = true; }
  finish() { this.onmessage({ data: { id: this.msg.id } }); }
};

test('worker failure releases queued and in-flight requests so callers can fall back', async () => {
  const { preparePicture, picturesSupported } = await import('../renderer/js/ui/pictures.js');
  const requests = [1, 2, 3].map((n) => preparePicture('tile' + n, { cover: [64, 64] }));
  assert.equal(pool.length, 2);
  pool[0].onerror();
  assert.deepEqual(await Promise.all(requests), [null, null, null]);
  assert.ok(pool.every((w) => w.stopped));
  assert.equal(picturesSupported(), false);
  assert.equal(await preparePicture('next'), null);
});

test('a new hero takes priority and an obsolete one is skipped', async () => {
  const { preparePicture } = await import('../renderer/js/ui/pictures.js?priority');
  const a = preparePicture('first');
  const b = preparePicture('second');
  const tile = preparePicture('tile');
  let selected = 'old';
  const old = preparePicture('old', { width: 1200, wanted: () => selected === 'old' });
  selected = 'new';
  const latest = preparePicture('new', { width: 1200 });
  const [left, right] = pool.slice(-2);
  left.finish();
  assert.ok(left.msg.url.endsWith('/new'));
  right.finish();
  assert.ok(right.msg.url.endsWith('/tile'));
  assert.equal(await old, 'skipped');
  left.finish();
  right.finish();
  await Promise.all([a, b, tile, latest]);
  left.onerror(); // dispose the idle pool
});

test('resize keeps a cover visible until its new bitmap is ready', async () => {
  const { fillPicture } = await import('../renderer/js/ui/pictures.js?resize');
  let observed;
  let notify;
  globalThis.ResizeObserver = class {
    constructor(fn) { notify = fn; }
    observe(target) { observed = target; }
    unobserve() { observed = null; }
  };
  const canvas = {
    isConnected: true,
    getContext: () => ({ transferFromImageBitmap(bmp) { canvas.image = bmp; } }),
  };
  document.querySelectorAll = () => [canvas];
  const size = (width) => {
    assert.equal(observed, canvas);
    notify([{ target: canvas, contentRect: { width, height: width } }]);
  };
  const paint = async (worker, width) => {
    assert.deepEqual(worker.msg.cover, [width, width]);
    worker.onmessage({ data: { id: worker.msg.id, bmp: { width, height: width } } });
    await Promise.resolve();
    assert.equal(canvas.image.width, width);
    assert.equal(observed, null);
  };
  fillPicture(canvas, 'cover');
  size(150);
  const worker = pool.at(-1);
  await paint(worker, 150);
  window.dispatchEvent(new Event('resize'));
  await new Promise((resolve) => setTimeout(resolve, 300));
  size(240);
  assert.equal(canvas.image.width, 150);
  await paint(worker, 240);
  worker.onerror();
});

test('worker creation failure also resolves the first request', async () => {
  const { preparePicture, picturesSupported } = await import('../renderer/js/ui/pictures.js?unavailable');
  globalThis.Worker = class { constructor() { throw new Error('Unavailable'); } };
  assert.equal(await preparePicture('tile'), null);
  assert.equal(picturesSupported(), false);
});

function stubViews() {
  globalThis.Element = globalThis.Node = class {
    style = { setProperty() {} };
    classList = { add() {}, remove() {}, toggle() {} };
    addEventListener() {}
    append() {}
    remove() { this.removed = true; }
    querySelectorAll() { return []; }
  };
  document.getElementById = document.createElement = () => new Node();
  globalThis.ResizeObserver = globalThis.IntersectionObserver = class {};
}

test('a thousand games only mount nearby buttons and release evicted canvases', async () => {
  stubViews();
  const { LibraryView } = await import('../renderer/js/views/library.js');
  const games = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), name: 'Local ' + i }));
  const library = Object.assign(Object.create(LibraryView.prototype), {
    games, visibleRows: 3, gridIndex: 0, zone: 'grid', tiles: new Map(),
    grid: { append() {}, style: {}, classList: { contains: () => false } },
  });
  library.scrollToFocus(true);
  assert.equal(library.tiles.size, 20);
  const first = library.currentTile;
  const canvas = { width: 256, height: 256 };
  first.querySelectorAll = () => [canvas];
  library.setGridIndex(4);
  assert.equal(library.tiles.size, 20);
  for (let row = 1; row < 200; row++) {
    library.setGridIndex(row * 5 + 4);
    assert.ok(library.currentTile, 'focused row has covers');
    assert.ok(library.tiles.size <= 45, 'at most nine rows during forward scroll');
  }
  assert.ok(first.removed);
  assert.deepEqual(canvas, { width: 0, height: 0 });
  assert.equal(library.gridIndex, 999);
  assert.ok(library.tiles.has(999));
  library.setGridIndex(0, true);
  assert.ok(library.tiles.has(0));
  assert.notEqual(library.currentTile, first);
  assert.equal(library.grid.style.transform, '');
  library.dropTiles();
  assert.equal(library.tiles.size, 0);
});

test('library navigation handles a short final row, changes in scale and return from a hidden view', async (t) => {
  stubViews();
  const { LibraryView } = await import('../renderer/js/views/library.js');
  const { sfx } = await import('../renderer/js/sound.js');
  t.mock.method(sfx, 'move', () => {});
  const library = Object.assign(Object.create(LibraryView.prototype), {
    games: Array.from({ length: 72 }, (_, i) => ({ id: String(i), name: 'Local ' + i })),
    grid: { append() {}, style: {}, classList: { contains: () => false } },
    visibleRows: 3, gridIndex: 0, zone: 'grid', tiles: new Map(),
  });
  library.scrollToFocus(true);
  library.visibleRows = 6;
  library.scrollToFocus(true);
  assert.equal(library.tiles.size, 35);
  library.setGridIndex(69, true);
  library.moveGrid(5);
  assert.equal(library.gridIndex, 71);
  library.dropTiles();
  library.scrollToFocus(true);
  assert.ok(library.currentTile);
  library.moveGrid(-5);
  assert.equal(library.gridIndex, 66);
  library.dropTiles();
});

test('an early exit dismisses Starting and allows a retry that resumes an existing game', async (t) => {
  stubViews();
  globalThis.requestAnimationFrame = (fn) => fn();
  document.body.classList.contains = (name) => name === 'reduce-motion';
  const { launchGame } = await import('../renderer/js/ui/gameactions.js');
  const { overlayCount } = await import('../renderer/js/ui/overlay.js');
  const { api, emit, state } = await import('../renderer/js/state.js');
  const { sfx } = await import('../renderer/js/sound.js');
  t.mock.method(sfx, 'launch', () => {});
  const game = { id: 'local', name: 'Local' };
  const watchers = new Set();
  t.mock.method(api, 'on', (event, fn) => {
    if (event === 'game:started') watchers.add(fn);
    return () => watchers.delete(fn);
  });
  let launches = 0;
  api.launch = async (id) => {
    if (++launches !== 2) {
      emit('game-exited', { id });
      return {};
    }
    return { continued: true };
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const launch = launchGame(game);
  await launchGame(game);
  assert.equal(overlayCount(), 1);
  assert.equal(watchers.size, 1);
  t.mock.timers.tick(650);
  await Promise.resolve();
  assert.equal(launches, 1);
  assert.equal(overlayCount(), 1);
  t.mock.timers.tick(1000);
  await launch;
  assert.equal(overlayCount(), 0);
  assert.equal(watchers.size, 0);
  const retry = launchGame(game);
  t.mock.timers.tick(650);
  await retry;
  assert.equal(launches, 2);
  assert.equal(overlayCount(), 0);
  assert.equal(watchers.size, 0);

  // A bootstrap process can exit while the actual game is taking over.
  const handoff = launchGame(game);
  t.mock.timers.tick(650);
  await Promise.resolve();
  state.running.add(game.id);
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(overlayCount(), 1);
  for (const started of watchers) started({ id: game.id });
  await handoff;
  state.running.delete(game.id);
  assert.equal(overlayCount(), 0);
  assert.equal(watchers.size, 0);
});

test('Night Light waits for Windows, coalesces presses and ignores stale refreshes', async () => {
  const { sys, loadNightLight, setNightLight } = await import('../renderer/js/system.js');
  window.api.getNightLight = async () => ({ available: true, on: true });
  assert.equal(await loadNightLight(), true);
  const refresh = Promise.withResolvers();
  const change = Promise.withResolvers();
  const writes = [];
  window.api.getNightLight = () => refresh.promise;
  window.api.setNightLight = (on) => {
    writes.push(on);
    return change.promise;
  };
  const stale = loadNightLight();
  assert.equal(loadNightLight(), stale);
  const pending = setNightLight(false);
  assert.equal(setNightLight(false), pending);
  assert.equal(loadNightLight(), pending);
  assert.equal(sys.nightLight, true);
  change.resolve({ available: true, on: false });
  await pending;
  refresh.resolve({ available: true, on: true });
  await stale;
  assert.deepEqual(writes, [false]);
  assert.equal(sys.nightLight, false);
});

test('Night Light treats unavailable and legacy replies as unknown and offers only its Windows page', async (t) => {
  const { sys, loadNightLight, setNightLight, openNightLightSettings } = await import('../renderer/js/system.js');
  const { state } = await import('../renderer/js/state.js');
  const settings = state.settings;
  state.settings = { ...settings, notifPopups: false };
  t.after(() => { state.settings = settings; });
  let writes = 0;
  window.api.setNightLight = async () => { writes++; return true; };
  for (const result of [null, { available: false, on: false }, { available: true }, { available: true, on: 1 }]) {
    window.api.getNightLight = async () => result;
    assert.equal(await loadNightLight(), null);
    await setNightLight(true);
  }
  assert.equal(writes, 0);
  window.api.getNightLight = async () => ({ available: true, on: false });
  await loadNightLight();
  await setNightLight(true);
  assert.equal(writes, 1);
  assert.equal(sys.nightLight, null);
  assert.equal(state.notifications[0].error, true);
  window.api.openExternal = async (url) => url;
  assert.equal(await openNightLightSettings(), 'ms-settings:nightlight');
  window.api.getNightLight = async () => { throw Error('helper unavailable'); };
  assert.equal(await loadNightLight(), null);
});

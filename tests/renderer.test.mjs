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
    append() {}
    remove() { this.removed = true; }
    querySelectorAll() { return []; }
  };
  document.getElementById = document.createElement = () => new Node();
  globalThis.ResizeObserver = globalThis.IntersectionObserver = class {};
}

test('scrolling a thousand games bounds cover count and revisiting rebuilds evicted rows', async () => {
  stubViews();
  const { LibraryView } = await import('../renderer/js/views/library.js');
  const games = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), name: 'Local ' + i }));
  const library = Object.assign(Object.create(LibraryView.prototype), {
    games,
    gridWrap: { clientHeight: 600 },
    tileEls: games.map(() => ({ querySelector: () => ({ prepend() {} }) })),
    artwork: new Map(),
  });
  library.loadArtworkNearRow(0, 200);
  const first = library.artwork.get(0);
  for (let row = 1; row < 200; row++) {
    library.loadArtworkNearRow(row, 200);
    assert.ok(library.artwork.has(row * 5), 'focused row has covers');
    assert.ok(library.artwork.size <= 45, 'at most nine rows during forward scroll');
  }
  assert.ok(first.removed);
  assert.ok(library.artwork.has(999));
  library.loadArtworkNearRow(0, 200);
  assert.ok(library.artwork.has(0));
  assert.notEqual(library.artwork.get(0), first);
  library.dropArtwork();
  assert.equal(library.artwork.size, 0);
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

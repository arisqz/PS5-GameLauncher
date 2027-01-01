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
  const pad = (index) => ({ index, connected: true, axes: [0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false })) });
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
  pads[0].buttons[16].pressed = true; // Guide is still down after the native hold.
  pads[1].buttons[0].pressed = true;
  window.dispatchEvent(new Event('focus'));
  frame(2000);
  frame(2500);
  assert.equal(actions.length, 2);
  pads[0].buttons[16].pressed = false;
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

  // Keep the native helper active until the browser confirms it sees input.
  // The press that completes the probe must not also be fired by the browser.
  const fallbackPad = pad(2);
  pads.push(fallbackPad);
  let probes = 0;
  input.setGamepadPolling(false);
  input.setGamepadProbe(() => {
    probes++;
    input.setGamepadProbe(null);
    input.setGamepadPolling(true);
  });
  fallbackPad.buttons[0].pressed = true;
  frame(3000);
  assert.equal(probes, 1);
  assert.deepEqual(actions, ['right', 'right', 'up', 'confirm']);
  frame(3016);
  assert.deepEqual(actions, ['right', 'right', 'up', 'confirm']);
  fallbackPad.buttons[0].pressed = false;
  frame(3032);
  fallbackPad.buttons[0].pressed = true;
  frame(3048);
  assert.deepEqual(actions, ['right', 'right', 'up', 'confirm', 'confirm']);
});

globalThis.OffscreenCanvas = class {};
const pool = [];
globalThis.Worker = class {
  constructor() { pool.push(this); }
  postMessage(msg) { this.msg = msg; }
  terminate() { this.stopped = true; }
  finish() { this.onmessage({ data: { id: this.msg.id } }); }
};

test('native fallback probes at a bounded rate and resumes one browser polling loop', async () => {
  const frames = [];
  globalThis.requestAnimationFrame = (fn) => frames.push(fn);
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalGetGamepads = navigator.getGamepads;
  const timers = new Map();
  let nextTimer = 0;
  globalThis.setTimeout = (fn, delay) => {
    const id = ++nextTimer;
    timers.set(id, { fn, delay });
    return id;
  };
  globalThis.clearTimeout = (id) => timers.delete(id);
  const pad = { index: 0, connected: true, axes: [0, 0, 0, 0], buttons: [{ pressed: false, value: 0 }] };
  navigator.getGamepads = () => [pad];
  const input = await import('../renderer/js/input.js?bounded-probe');
  let resumed = 0;
  const frame = (time) => {
    assert.equal(frames.length, 1, 'one polling frame');
    frames.shift()(time);
  };
  const runTimer = () => {
    const entry = timers.entries().next().value;
    assert.ok(entry, 'a probe poll is scheduled');
    timers.delete(entry[0]);
    entry[1].fn();
  };

  try {
    input.useGamepadApi();
    input.setGamepadPolling(false);
    input.setGamepadProbe(() => {
      resumed++;
      input.setGamepadPolling(true);
    });
    frame(0);
    assert.deepEqual([...timers.values()].map(({ delay }) => delay), [17]);
    runTimer();
    pad.buttons[0].pressed = true;
    frame(17);
    assert.equal(resumed, 1);
    assert.equal(frames.length, 1, 'handover leaves only one browser poll pending');
    frame(34);
    assert.equal(frames.length, 1, 'regular polling remains a single loop');
  } finally {
    input.setGamepadProbe(null);
    input.setGamepadPolling(false);
    while (frames.length) frames.shift()(50);
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    navigator.getGamepads = originalGetGamepads;
  }
});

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

test('only one full background decodes while grid tiles can still progress', async () => {
  const { preparePicture } = await import('../renderer/js/ui/pictures.js?heroBusy');
  const start = pool.length;
  const hero = [3840, 2160, .32, .3];
  const a = preparePicture('first', { hero });
  const b = preparePicture('skipped', { hero, wanted: () => false });
  const c = preparePicture('last', { hero });
  assert.equal(pool.length, start + 1);
  const tile = preparePicture('grid', { cover: [120,120], tile: true });
  const [left, right] = pool.slice(start);
  assert.ok(right.msg.url.endsWith('/grid'));
  right.finish();
  left.finish();
  assert.ok(left.msg.url.endsWith('/last'));
  left.finish();
  assert.equal(await b, 'skipped');
  await Promise.all([a, c, tile]);
  left.onerror();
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

test('game tiles draw resized images without bitmaprenderer and recover from a lost context', async (t) => {
  const { fillPicture, tileDiagnostics } = await import('../renderer/js/ui/pictures.js?tiles');
  let resize;
  const previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(fn) { resize = fn; }
    observe() {}
    unobserve() {}
  };
  t.after(() => { globalThis.ResizeObserver = previous; });
  let draws = 0, closed = 0, fallbacks = 0;
  const canvas = Object.assign(new EventTarget(), {
    isConnected: true, tagName: 'CANVAS',
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 110, height: 110, right: 110, bottom: 110 }),
    getContext(type) {
      assert.equal(type, '2d');
      return {
        drawImage(bmp) { assert.equal(bmp.width, 220); draws++; },
        getImageData() { return { data: new Uint8ClampedArray([255, 255, 255, 255]) }; },
      };
    },
  });
  const oldQuery = document.querySelectorAll;
  const oldDpr = window.devicePixelRatio;
  document.querySelectorAll = () => [canvas];
  window.devicePixelRatio = 3;
  globalThis.innerWidth = 1280;
  globalThis.innerHeight = 720;
  t.after(() => {
    document.querySelectorAll = oldQuery;
    window.devicePixelRatio = oldDpr;
    delete globalThis.innerWidth;
    delete globalThis.innerHeight;
  });
  fillPicture(canvas, 'square', { tile: true, fallback: () => fallbacks++ });
  resize([{ target: canvas, contentRect: canvas.getBoundingClientRect() }]);
  const worker = pool.at(-1);
  assert.equal(worker.msg.tile, true);
  assert.deepEqual(worker.msg.cover, [220, 220]);
  assert.equal(tileDiagnostics().pending, 1);
  worker.onmessage({ data: { id: worker.msg.id, bmp: { width: 220, height: 220, close() { closed++; } } } });
  await Promise.resolve();
  assert.equal(draws, 1);
  assert.equal(closed, 1);
  assert.equal(tileDiagnostics().whiteSample, 1);
  assert.equal(fallbacks, 0, 'legitimately white artwork is preserved');
  canvas.dispatchEvent(new Event('contextlost'));
  canvas.dispatchEvent(new Event('contextlost'));
  assert.equal(fallbacks, 1);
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

test('returning from Continue settles the tile and title before Home is revealed', async (t) => {
  stubViews();
  t.mock.method(document, 'getElementById', () => Object.assign(new Node(), { getContext: () => null, querySelector: () => null }));
  const { HomeView } = await import('../renderer/js/views/home.js');
  const layers = new Set(['hub-deep', 'gh-flying', 'scrolled']);
  const canceled = [];
  const calls = [];
  const home = Object.assign(Object.create(HomeView.prototype), {
    el: { classList: { add: (k) => layers.add(k), remove: (...keys) => keys.forEach(k => layers.delete(k)) } },
    gameHead: { children: ['tile', 'name'].map(k => ({
      getAnimations: () => [{ cancel: () => canceled.push(k) }], replaceChildren() {},
    })) },
    flyToken: 3, headKey: 'g:old', zone: 'actions', sel: 0, tab: 'game', selByTab: {},
    items: ['one', 'two'].map(id => ({ key: 'g:' + id, game: { id } })),
    carousel: new Node(), titleEl: new Node(),
    hub: { main: new Node(), setItem: (it, opt) => calls.push([it.key, opt.animate]) },
    updateTitle: animate => calls.push(['title', animate]),
    layout: instant => calls.push(['layout', instant]),
  });
  home.returnToGameTile('one');
  assert.deepEqual([...layers], []);
  assert.deepEqual(canceled, ['tile', 'name']);
  assert.equal(home.flyToken, 4);
  assert.equal(home.headKey, null);
  assert.equal(home.zone, 'carousel');
  assert.deepEqual(calls, [['title', false], ['layout', true]]);
  calls.length = 0;
  home.returnToGameTile('two');
  assert.equal(home.sel, 1);
  assert.deepEqual(calls, [['g:two', false], ['title', false], ['layout', true]]);
});

test('Guide returns show a settled Home under the fade with no second animation', async (t) => {
  stubViews();
  const { arriveFromGame } = await import('../renderer/js/ui/gameactions.js');
  const classes = new Set(['launching', 'arrive-hold', 'arriving']);
  const app = { classList: { remove: (...keys) => keys.forEach(k => classes.delete(k)) } };
  const old = [document.querySelectorAll, document.body.classList.contains];
  t.after(() => { [document.querySelectorAll, document.body.classList.contains] = old; });
  t.mock.method(document, 'getElementById', () => app);
  const oldWave = new Node();
  document.querySelectorAll = () => [oldWave];
  document.body.classList.contains = () => false;
  arriveFromGame({}, { under: true, fromGuide: true });
  assert.equal(classes.size, 0);
  assert.ok(oldWave.removed);
});

test('a late reveal cannot release the next Home transition', async (t) => {
  stubViews();
  const { arriveFromGame } = await import('../renderer/js/ui/gameactions.js');
  const classes = new Set(['launching']);
  const app = { classList: {
    add: (...keys) => keys.forEach(k => classes.add(k)),
    remove: (...keys) => keys.forEach(k => classes.delete(k)),
  } };
  const previous = [document.querySelectorAll, document.body.classList.contains];
  t.after(() => { [document.querySelectorAll, document.body.classList.contains] = previous; });
  t.mock.method(document, 'getElementById', () => app);
  document.querySelectorAll = () => [];
  document.body.classList.contains = () => false;
  let release;
  const first = new Promise(resolve => { release = resolve; });
  arriveFromGame({}, { under: true, wait: first });
  arriveFromGame({}, { under: true, wait: new Promise(() => {}) });
  release();
  await first;
  assert.deepEqual([...classes], ['arriving', 'arrive-hold']);
  document.body.classList.contains = (key) => key === 'reduce-motion';
  arriveFromGame({}, { under: true });
  assert.equal(classes.size, 0);
});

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

test('library grid adapts columns automatically for ultrawide displays and respects manual override', async () => {
  stubViews();
  const { LibraryView } = await import('../renderer/js/views/library.js');
  const { state } = await import('../renderer/js/state.js');
  const prev = state.settings.libraryColumns;
  const origCs = globalThis.getComputedStyle;
  try {
    state.settings.libraryColumns = 'auto';
    globalThis.getComputedStyle = () => ({ fontSize: '10px' });
    const make = (w) => Object.assign(Object.create(LibraryView.prototype), { gridWrap: { clientWidth: w } });
    // 16:9 (1920x1080 -> 192rem): keeps exact 5-column default
    assert.deepEqual(make(1920).gridLayout(), { cols: 5, tile: 29.6, pitch: 32.1 });
    // 21:9 (258rem): expands to 7 full-size columns
    assert.deepEqual(make(2580).gridLayout(), { cols: 7, tile: 29.6, pitch: 32.1 });
    // 32:9 (384rem): expands to 10 full-size columns
    assert.deepEqual(make(3840).gridLayout(), { cols: 10, tile: 29.6, pitch: 32.1 });
    // Manual override fits cleanly without overflowing
    state.settings.libraryColumns = 8;
    const m16 = make(1920).gridLayout();
    assert.equal(m16.cols, 8);
    assert.ok(m16.cols * m16.tile + (m16.cols - 1) * 2.5 <= 158.01);
    const m32 = make(3840).gridLayout();
    assert.deepEqual(m32, { cols: 8, tile: 29.6, pitch: 32.1 });
  } finally {
    state.settings.libraryColumns = prev;
    globalThis.getComputedStyle = origCs;
  }
});

test('Spotify keeps duplicate track positions and queues liked songs from the selected row', async () => {
  const { playbackFor } = await import('../renderer/js/spotify.js');
  const list = [{ uri: 'spotify:track:same', index: 50 }, { uri: 'spotify:track:same', index: 52 }, { uri: 'spotify:track:next', index: 53 }];
  assert.deepEqual(playbackFor({ uri: 'spotify:playlist:one' }, list, 1), {
    contextUri: 'spotify:playlist:one', trackUri: list[1].uri, position: 52,
  });
  assert.deepEqual(playbackFor({ liked: true }, list, 1), { uris: [list[1].uri, list[2].uri] });
});

test('the game card follows the active window and falls back after exit', async () => {
  const { state, currentGame } = await import('../renderer/js/state.js');
  const { games, running, runningSince, activeGame } = state;
  try {
    state.games = [{ id: 'a' }, { id: 'b' }];
    state.running = new Set(['a','b']);
    state.runningSince = { a: 10, b: 20 };
    state.activeGame = 'a';
    assert.equal(currentGame().id, 'a');
    state.running.delete('a');
    assert.equal(currentGame().id, 'b');
  } finally { Object.assign(state, { games, running, runningSince, activeGame }); }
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

test('controller editor keeps game and family layouts independent and enforces valid slider ranges', async t => {
  const { layoutSection } = await import('../renderer/js/views/padLayout.js');
  const { state } = await import('../renderer/js/state.js');
  const { games, settings } = state;
  const old = window.api.setSettings;
  t.after(() => { Object.assign(state, { games, settings }); window.api.setSettings = old; });
  state.settings = {};
  state.games = [{ id: 'one', name: 'First' }, { id: 'two', name: 'Second' }];
  window.api.setSettings = async patch => ({ ...state.settings, ...patch });
  const editor = layoutSection({}, () => null);
  const row = label => editor.items().find(r => r?.label === label);
  assert.equal(row('Test Layout'), undefined);
  await row('Cross').set('b');
  await row('Game').set('one');
  assert.equal(row('Cross').get(), 'b');
  await row('Edit').set('left');
  row('Inner Dead Zone').preview(10);
  assert.equal(row('Inner Dead Zone').get(), 0, 'preview does not save intermediate slider positions');
  await row('Inner Dead Zone').set(15);
  await row('Anti-Dead Zone Buffer').set(20);
  assert.equal(row('Outer Dead Zone').min, 21);
  await row('Outer Dead Zone').set(90);
  assert.equal(row('Inner Dead Zone').max, 89);
  await row('Stick Response Curve').set('custom');
  await row('Curve Exponent').set(150);
  await row('Controller').set('xbox');
  assert.equal(row('Inner Dead Zone').get(), 0);
  await row('Edit').set('buttons');
  await row('A').set('x');
  await row('Edit').set('rt');
  await row('Soft Pull').set('a');
  await row('Game').set('two');
  assert.equal(row('Soft Pull').get(), 'off');
  const all = state.settings.padLayouts;
  assert.deepEqual(all.ps, { buttons: { a: 'b' } });
  assert.equal(all.games.one.ps.left.power, 150);
  assert.equal(all.games.one.ps.buttons.a, 'b');
  assert.equal(all.games.one.xbox.buttons.a, 'x');
  assert.equal(all.games.one.xbox.rt.soft, 'a');
  assert.equal(all.games.two, undefined);
});

test('tester shows the physical dead zone, buffer and automatic bypass', async () => {
  const { stickZone } = await import('../renderer/js/views/padTest.js');
  const raw = { shape: 'raw', inner: 0, outer: 100 };
  assert.deepEqual(stickZone(), raw);
  assert.deepEqual(stickZone({ shape: 'square', inner: 12, outer: 75 }, true), raw);
  assert.deepEqual(stickZone({ shape: 'auto', curve: 'custom', power: 100 }), raw);
  assert.deepEqual(stickZone({ inner: 9, buffer: 16 }), { shape: 'circle', inner: 16, outer: 100 });
  for (const shape of ['square', 'circle', 'cross']) {
    assert.deepEqual(stickZone({ shape, inner: 12, outer: 95 }), { shape, inner: 12, outer: 95 });
  }
});

test('packed tester models cover all assignable physical controls', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const name of ['dualsense', 'xbox']) {
    const b = await readFile(new URL('../renderer/assets/controllers/' + name + '.bin', import.meta.url));
    const count = b.readUInt32LE(0);
    const controls = new Set();
    for (let i = 0; i < count; i++) controls.add(b[4 + 16 * i + 9]);
    for (let id = 1; id <= 17; id++) {
      if (name === 'xbox' && id === 15) continue; // no touchpad
      assert.ok(controls.has(id), name + ' missing control ' + id);
    }
    const indices = b.subarray(4 + 16 * count);
    assert.equal(indices.length % 12, 0);
    for (let i = 0; i < indices.length; i += 4) assert.ok(indices.readUInt32LE(i) < count);
  }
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

test('album covers reject broken data, keep playback active and accept late images', async () => {
  const { sys, pollMedia } = await import('../renderer/js/system.js?art-test');
  const previous = globalThis.Image;
  const media = window.api.media;
  const track = { app: 'Player', key: 'A', active: true, status: 'Playing' };
  const rows = [
    { ...track, art: 'ready', artKey: 'Player|A' },
    { ...track, key: 'B', art: 'corrupt', artKey: 'Player|B' },
    { ...track, key: 'C', artKey: null },
    { ...track, key: 'C', art: 'late', artKey: 'Player|C' },
    { ...track, key: 'C', artKey: 'Player|C' },
    { active: false },
  ];
  try {
    globalThis.Image = class { async decode() { if (this.src === 'corrupt') throw Error('bad cover'); } };
    window.api.media = async () => rows.shift();
    for (const art of ['ready', null, null, 'late', 'late', null]) {
      const current = await pollMedia();
      assert.equal(current.active, rows.length > 0);
      assert.equal(sys.art, art);
    }
  } finally {
    globalThis.Image = previous;
    window.api.media = media;
  }
});

test('game hub logos request CPU-backed worker bitmaps so cached logos survive worker exit (#66)', async (t) => {
  const originalWorker = globalThis.Worker;
  const originalRIC = globalThis.requestIdleCallback;
  const jobs = [];
  globalThis.Worker = class {
    postMessage(msg) {
      jobs.push(msg);
      queueMicrotask(() => this.onmessage({ data: { id: msg.id, bmp: { width: 400, height: 120, close() {} } } }));
    }
    terminate() {}
  };
  globalThis.requestIdleCallback = (fn) => { fn(); return 1; };
  t.after(() => {
    globalThis.Worker = originalWorker;
    globalThis.requestIdleCallback = originalRIC;
  });
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../renderer/js/ui/gamehub.js', import.meta.url), 'utf8');
  assert.match(src, /preparePicture\(url,\s*\{\s*contain:\s*\[1000,\s*360\],\s*tile:\s*true\s*\}\)/);
  assert.match(src, /getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/);
  const { preparePicture } = await import('../renderer/js/ui/pictures.js?logo-cpu-backed');
  const res = await preparePicture('media/logo.png', { contain: [1000, 360], tile: true });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].tile, true);
  assert.deepEqual(jobs[0].contain, [1000, 360]);
  assert.equal(res.bmp.width, 400);
});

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
    _cls = new Set();
    classList = {
      add: (...ks) => ks.forEach((k) => this._cls.add(k)),
      remove: (...ks) => ks.forEach((k) => this._cls.delete(k)),
      toggle: (k, f) => (f === undefined ? (this._cls.has(k) ? (this._cls.delete(k), false) : (this._cls.add(k), true)) : (f ? this._cls.add(k) : this._cls.delete(k), !!f)),
      contains: (k) => this._cls.has(k),
    };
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

test('Close Game dispatches immediately from Home and Quick Menu, once per request', async (t) => {
  stubViews();
  const { closeRunningGame } = await import('../renderer/js/ui/gameactions.js');
  const { QuickMenu } = await import('../renderer/js/views/quickmenu.js');
  const { api, state } = await import('../renderer/js/state.js');
  const { overlayCount } = await import('../renderer/js/ui/overlay.js');
  const game = { id: 'direct' };
  const calls = [];
  const previous = { closeGame: api.closeGame, gamesRunning: api.gamesRunning };
  const running = { running: state.running, runningSince: state.runningSince, activeGame: state.activeGame };
  t.after(() => {
    Object.assign(api, previous);
    Object.assign(state, running);
  });
  api.closeGame = async id => calls.push(id);
  api.gamesRunning = async () => [];
  const pending = closeRunningGame(game);
  assert.deepEqual(calls, ['direct']);
  assert.equal(await closeRunningGame(game), false);
  assert.equal(await pending, true);
  for (const overlay of [false, true]) {
    calls.length = 0;
    const menu = Object.assign(Object.create(QuickMenu.prototype), {
      overlay, ctl: {}, close() { this.ctl = null; },
    });
    const first = menu.closeGame(game);
    const second = menu.closeGame(game);
    assert.deepEqual(calls, ['direct']);
    assert.equal(overlayCount(), 0);
    if (overlay) menu.ctl = { reopened: true };
    await Promise.all([first, second]);
    assert.deepEqual(menu.ctl, overlay ? { reopened: true } : null);
  }
});

test('the closing screen stays with its game through duplicate starts and late exits', async (t) => {
  stubViews();
  globalThis.requestAnimationFrame = (fn) => fn();
  const { isClosingScreen, updateClosingScreen } = await import('../renderer/js/ui/gameactions.js');
  const { topOverlay, overlayCount } = await import('../renderer/js/ui/overlay.js');
  const { state } = await import('../renderer/js/state.js');
  const games = state.games;
  state.games = [{ id: 'one', art: { hero: 'mountain.jpg' }, heroFraming: 'right' }];
  const url = window.appUrl;
  window.appUrl = path => path;
  t.after(() => {
    state.games = games;
    window.appUrl = url;
  });
  t.mock.method(document, 'createElement', tag => Object.assign(new Node(), {
    tag, children: [], append(child) { this.children.push(child); },
    setAttribute(k, v) { this[k] = v; },
  }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const show = (id, active = true) => updateClosingScreen({ id, active });
  assert.equal(isClosingScreen(), false);
  show('one');
  assert.equal(isClosingScreen(), true);
  const first = topOverlay();
  assert.match(first.el.children[0].src, /one\/mountain\.jpg/);
  assert.equal(first.el.children[0].style.objectPosition, '10% 30%');
  assert.equal(first.el.children[1].textContent, 'Closing this game or app...');
  assert.equal(first.el.children[2].className, 'game-closing-bar');
  // Duplicate nav.closing + game:closing active events mount only once.
  show('one');
  assert.equal(topOverlay(), first);
  // Fast exit still holds through the unified 1690 ms minimum display time.
  show('one', false);
  t.mock.timers.tick(1500);
  assert.equal(overlayCount(), 1);
  // Slow exit holds until active:false arrives, then uses the same 1690 ms min.
  show('two');
  assert.equal(first.closed, true);
  assert.equal(topOverlay().el.children.length, 2);
  show('one', false);
  t.mock.timers.tick(3000);
  assert.equal(overlayCount(), 1);
  assert.equal(isClosingScreen(), true);
  show('two', false);
  t.mock.timers.tick(1750);
  assert.equal(overlayCount(), 0);
  assert.equal(isClosingScreen(), false);
  // Return classes on #app settle and clear cleanly after animations finish.
  t.mock.timers.tick(1000);
  const app = document.getElementById('app');
  for (const c of ['closing-out', 'closing-in', 'closing-hero-dark', 'closing-hero-restore', 'closing-ring-hide', 'closing-ring-in']) {
    assert.equal(app.classList.contains(c), false, `expected ${c} cleared`);
  }
});

test('the closing screen reuses the live Home hero when the active tile matches and sequences return classes', async (t) => {
  stubViews();
  globalThis.requestAnimationFrame = (fn) => fn();
  const { updateClosingScreen } = await import('../renderer/js/ui/gameactions.js');
  const { topOverlay } = await import('../renderer/js/ui/overlay.js');
  const { state } = await import('../renderer/js/state.js');
  const games = state.games;
  state.games = [{ id: 'live', art: { hero: 'live.jpg' } }];
  const url = window.appUrl;
  window.appUrl = (p) => p;
  const app = new Node();
  const heroBg = Object.assign(new Node(), { dataset: { heroUrl: 'app://art/live/live.jpg?v=0' } });
  heroBg.classList.add('has-image');
  const selTile = Object.assign(new Node(), { dataset: { gameId: 'live' } });
  const homeEl = Object.assign(new Node(), { querySelector: (s) => (s === '.tile.sel' ? selTile : null) });
  const origGetById = document.getElementById;
  const origQS = document.querySelector;
  const origBodyContains = document.body.classList.contains;
  document.body.classList.contains = () => false;
  document.getElementById = (id) => (id === 'app' ? app : id === 'hero-bg' ? heroBg : origGetById.call(document, id));
  document.querySelector = (s) => (s === '.home-view.active' ? homeEl : origQS.call(document, s));
  t.mock.method(document, 'createElement', tag => Object.assign(new Node(), {
    tag, children: [], append(child) { this.children.push(child); },
    setAttribute(k, v) { this[k] = v; },
  }));
  t.after(() => {
    state.games = games;
    window.appUrl = url;
    document.getElementById = origGetById;
    document.querySelector = origQS;
    document.body.classList.contains = origBodyContains;
  });
  const queue = [];
  let clock = 0;
  let nextId = 1;
  t.mock.method(globalThis, 'setTimeout', (fn, ms = 0) => {
    const id = nextId++;
    queue.push({ id, at: clock + Math.max(0, ms), fn, canceled: false });
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => {
    for (const q of queue) if (q.id === id) q.canceled = true;
  });
  const advance = (ms) => {
    const target = clock + ms;
    while (true) {
      queue.sort((a, b) => a.at - b.at);
      const next = queue.find((q) => !q.canceled && q.at <= target);
      if (!next) break;
      next.canceled = true;
      clock = next.at;
      next.fn();
    }
    clock = target;
  };
  updateClosingScreen({ id: 'live', active: true });
  const ov = topOverlay();
  assert.match(ov.el.className, /\blive-hero\b/);
  assert.equal(ov.el.children.length, 2);
  assert.equal(app.classList.contains('closing-out'), true);
  assert.equal(app.classList.contains('closing-hero-dark'), true);
  assert.equal(app.classList.contains('closing-ring-hide'), true);
  updateClosingScreen({ id: 'live', active: false });
  // Hero begins restoring ~70 ms before overlay release (1690 - 70 = 1620 ms).
  advance(1640);
  assert.equal(app.classList.contains('closing-hero-restore'), true);
  assert.equal(app.classList.contains('closing-out'), true);
  // At release (~1690 ms): #views grows in, ring stays hidden until +287 ms.
  advance(80);
  assert.equal(app.classList.contains('closing-in'), true);
  assert.equal(app.classList.contains('closing-ring-hide'), true);
  advance(300);
  assert.equal(app.classList.contains('closing-ring-hide'), false);
  assert.equal(app.classList.contains('closing-ring-in'), true);
  advance(1000);
  for (const c of ['closing-out', 'closing-in', 'closing-hero-dark', 'closing-hero-restore', 'closing-ring-hide', 'closing-ring-in']) {
    assert.equal(app.classList.contains(c), false, `expected ${c} cleared`);
  }
  // Mismatched live hero URL falls back to explicit artwork instead of reusing stale Home hero.
  heroBg.dataset.heroUrl = 'app://art/other/stale.jpg?v=0';
  updateClosingScreen({ id: 'live', active: true });
  const fallback = topOverlay();
  assert.doesNotMatch(fallback.el.className, /\blive-hero\b/);
  assert.match(fallback.el.children[0].src, /live\/live\.jpg/);
  updateClosingScreen({ id: 'live', active: false });
  advance(2700);
});

test('platform badges render custom vector lettering for all stores/consoles, probe external PS3-5 overrides once, and precede titles on Home', async (t) => {
  stubViews();
  const { platformKey, platformBadgeHtml, platformBadgeEl, probePlatformBadgeAssets } = await import('../renderer/js/ui/badges.js');
  const { HomeView } = await import('../renderer/js/views/home.js');
  const { state, sourceLabel } = await import('../renderer/js/state.js');
  assert.equal(platformKey({ source: 'steam' }), 'steam');
  assert.equal(platformKey({ source: 'manual', launch: { target: 'steam://rungameid/10' } }), 'steam');
  assert.equal(platformKey({ source: 'emulator', platform: 'switch' }), 'switch');
  assert.equal(platformKey({ source: 'emulator', platform: 'switch2' }), 'switch2');
  assert.equal(platformKey({ source: 'emulator', platform: 'ps5' }), 'ps5');
  assert.equal(platformKey({ source: 'emulator', platform: 'unknown' }), 'emulator');
  assert.equal(platformKey({ source: 'pc' }), 'pc');

  const cases = [
    { game: { source: 'steam' }, key: 'steam', tone: 'plat-light' },
    { game: { source: 'epic' }, key: 'epic', tone: 'plat-light' },
    { game: { source: 'xbox' }, key: 'xbox', tone: 'plat-light' },
    { game: { source: 'ubisoft' }, key: 'ubisoft', tone: 'plat-light' },
    { game: { source: 'lutris' }, key: 'lutris', tone: 'plat-light' },
    { game: { source: 'gog' }, key: 'gog', tone: 'plat-light' },
    { game: { source: 'emulator', platform: 'switch' }, key: 'switch', tone: 'plat-dark' },
    { game: { source: 'emulator', platform: 'switch2' }, key: 'switch2', tone: 'plat-light' },
    { game: { source: 'emulator', platform: 'ps1' }, key: 'ps1', tone: 'plat-dark' },
    { game: { source: 'emulator', platform: 'ps2' }, key: 'ps2', tone: 'plat-dark' },
    { game: { source: 'emulator', platform: 'ps3' }, key: 'ps3', tone: 'plat-dark' },
    { game: { source: 'emulator', platform: 'ps4' }, key: 'ps4', tone: 'plat-dark' },
    { game: { source: 'emulator', platform: 'ps5' }, key: 'ps5', tone: 'plat-light' },
    { game: { source: 'emulator', platform: 'vita' }, key: 'vita', tone: 'plat-dark' },
    { game: { source: 'emulator', platform: '3ds' }, key: '3ds', tone: 'plat-dark' },
    { game: { source: 'emulator', platform: 'gc' }, key: 'gc', tone: 'plat-dark' },
    { game: { source: 'emulator', platform: 'wii' }, key: 'wii', tone: 'plat-dark' },
    { game: { source: 'emulator', platform: 'wiiu' }, key: 'wiiu', tone: 'plat-dark' },
    { game: { source: 'emulator', platform: 'dreamcast' }, key: 'emulator', tone: 'plat-dark' },
    { game: { source: 'pc' }, key: 'pc', tone: 'plat-dark' },
  ];
  for (const { game, key, tone } of cases) {
    const label = sourceLabel(game);
    const html = platformBadgeHtml(game);
    assert.match(html, new RegExp(`\\b${tone}\\b`));
    assert.match(html, new RegExp(`\\bplat-${key}\\b`));
    assert.match(html, new RegExp(`data-platform="${key}"`));
    assert.match(html, new RegExp(`aria-label="${label}"`));
    assert.match(html, /<svg class="pb-svg" viewBox="0 0 (\d+) 64"/);
    assert.doesNotMatch(html, /<text\b|pb-mark|pb-label|#e60012/i);
    const vbW = Number(html.match(/viewBox="0 0 (\d+) 64"/)[1]);
    assert.ok(vbW >= 114 && vbW <= 236, `${label} viewBox width ${vbW} out of range`);
    if (key === 'ps3' || key === 'ps4' || key === 'ps5') assert.equal(vbW, 153, `${key} matches 153x64 reference`);
    const pathCount = (html.match(/<path d="/g) || []).length;
    assert.equal(pathCount, label.replace(/\s+/g, '').length, `${label} renders one custom vector path per glyph`);
    if (tone === 'plat-dark') assert.match(html, /class="pb-plate"[^>]*fill="#000" stroke="#fff" stroke-width="2"/);
    else assert.match(html, /class="pb-plate"[^>]*fill="#fcfcfc"\/>/);
    assert.match(html, /class="pb-ink"/);
  }
  const el = platformBadgeEl({ source: 'xbox' }, { compact: true, extraClass: 'lt-badge' });
  assert.match(el.className || '', /\bplat-xbox\b/);
  assert.match(el.className || '', /\bcompact\b/);
  assert.match(el.className || '', /\blt-badge\b/);

  // Persisted setting default, schema placement below homeGameTitle, and CSS accent coverage for all 20 keys.
  const fs = await import('node:fs');
  const defaults = JSON.parse(fs.readFileSync(new URL('../src-tauri/src/default_settings.json', import.meta.url), 'utf8'));
  assert.equal(defaults.platformBadgeStyle, 'mono');
  const schemaSrc = fs.readFileSync(new URL('../renderer/js/views/settingsSchema.js', import.meta.url), 'utf8');
  const iTitle = schemaSrc.indexOf("key: 'homeGameTitle'");
  const iStyle = schemaSrc.indexOf("key: 'platformBadgeStyle'");
  assert.ok(iTitle > 0 && iStyle > iTitle && iStyle - iTitle < 500, 'platformBadgeStyle follows homeGameTitle');
  const baseCss = fs.readFileSync(new URL('../renderer/css/base.css', import.meta.url), 'utf8');
  assert.match(baseCss, /html:not\(\[data-badge-style="accent"\]\)\.plat-art-ps5/);
  assert.match(baseCss, /html\[data-badge-style="accent"\] \.badge\.plat-badge\.plat-steam \{ --pb-bg: #172538; --pb-fg: #fff; --pb-bd: #fff; \}/);
  for (const { key } of cases) {
    assert.match(baseCss, new RegExp(`html\\[data-badge-style="accent"\\] \\.badge\\.plat-badge\\.plat-${key}\\b`), `CSS accent rule for ${key}`);
  }

  // External PS3/PS4/PS5 PNG probing runs once and falls back cleanly when an asset is missing.
  const prevImage = globalThis.Image;
  const prevDocEl = document.documentElement;
  const added = new Set();
  const requests = [];
  t.after(() => {
    globalThis.Image = prevImage;
    document.documentElement = prevDocEl;
  });
  document.documentElement = { classList: { add: (c) => added.add(c), has: (c) => added.has(c) } };
  globalThis.Image = class FakeImage {
    set src(u) {
      requests.push(u);
      if (u.endsWith('ps3.png')) {
        this.naturalWidth = 0;
        this.onerror?.();
      } else {
        this.naturalWidth = 153;
        this.onload?.();
      }
    }
  };
  assert.equal(probePlatformBadgeAssets({ force: true }), true);
  assert.deepEqual(requests.sort(), ['media/ps5badges/ps3.png', 'media/ps5badges/ps4.png', 'media/ps5badges/ps5.png']);
  assert.equal(added.has('plat-art-ps5'), true);
  assert.equal(added.has('plat-art-ps4'), true);
  assert.equal(added.has('plat-art-ps3'), false);
  assert.equal(probePlatformBadgeAssets(), false, 'subsequent probe call is a no-op');
  assert.equal(requests.length, 3);

  const prevMode = state.settings.homeGameTitle;
  t.after(() => { state.settings.homeGameTitle = prevMode; });
  state.settings.homeGameTitle = 'both';
  let capturedHtml = '';
  const nameNode = { textContent: '' };
  const home = Object.assign(Object.create(HomeView.prototype), {
    sel: 0,
    items: [{ type: 'game', game: { id: 'g1', name: 'Metroid Prime', source: 'emulator', platform: 'switch' } }],
    titleEl: {
      set innerHTML(v) { capturedHtml = v; },
      querySelector: (s) => (s === '.tt-name' ? nameNode : null),
      classList: { toggle() {} },
    },
  });
  home.updateTitle(false);
  assert.ok(capturedHtml.indexOf('plat-switch') >= 0 && capturedHtml.indexOf('plat-switch') < capturedHtml.indexOf('tt-name'), 'badge must precede title');
  assert.equal(nameNode.textContent, 'Metroid Prime');
  state.settings.homeGameTitle = 'title';
  home.updateTitle(false);
  assert.equal(capturedHtml, '<span class="tt-name"></span>');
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

import assert from 'node:assert/strict';
import test from 'node:test';
import { getEventListeners } from 'node:events';

test('debug is idle by default, captures safe error locations and releases observers, timers and buffers', async () => {
  const events = [];
  Object.assign(globalThis, { innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1 });
  // Node's EventTarget ignores a boolean capture flag during removal.
  class BrowserWindow extends EventTarget {
    removeEventListener(type, fn, options) {
      super.removeEventListener(type, fn, options === true ? { capture: true } : options);
    }
  }
  globalThis.window = Object.assign(new BrowserWindow(), {
    api: { debugRecord: async rows => events.push(...rows) },
  });
  globalThis.location = { href: 'http://app.localhost/ui/index.html' };
  globalThis.document = Object.assign(new EventTarget(), {
    getElementById: () => null,
    querySelector: () => null,
    body: { dataset: {}, classList: { contains: () => false } },
  });
  let frames = 0, timers = 0, watchers = 0, allocations = 0;
  const originals = { setInterval, clearInterval, Float64Array };
  globalThis.requestAnimationFrame = () => ++frames;
  globalThis.cancelAnimationFrame = () => --frames;
  globalThis.setInterval = () => ++timers;
  globalThis.clearInterval = id => { if (id) --timers; };
  globalThis.Float64Array = class extends originals.Float64Array {
    constructor(n) { super(n); if (n === 32768) allocations++; }
  };
  globalThis.PerformanceObserver = class {
    observe() { watchers++; }
    disconnect() { watchers--; }
  };
  try {
    const { state, emit, watchDebug } = await import('../renderer/js/state.js');
    const { probing } = await import('../renderer/js/probe.js');
    const original = () => {};
    const router = { open: original, back: original, home: original };
    const idle = () => {
      assert.deepEqual([frames, timers, watchers], [0, 0, 0]);
      assert.equal(probing(), false);
      assert.equal(router.open, original);
      for (const type of ['error','unhandledrejection','contextlost','webglcontextlost']) {
        assert.equal(getEventListeners(window,type).length, 0);
      }
    };
    watchDebug('main', router);
    emit('settings');
    idle();
    assert.equal(allocations, 0);
    for (let i = 1; i <= 2; i++) {
      state.settings.debugMode = true;
      emit('settings');
      await import('../renderer/js/debug.js');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(probing(), true);
      assert.equal(frames, 1);
      assert.equal(allocations, i);
      const error = new TypeError('PRIVATE');
      error.stack = 'TypeError: PRIVATE\n at f (http://app.localhost/js/ui/tiles.js:11:23)\n at C:\\Users\\PRIVATE\\secret.js:2:4';
      window.dispatchEvent(Object.assign(new Event('error'), { error, filename:'http://app.localhost/js/ui/tiles.js?token=PRIVATE' }));
      window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason:error }));
      window.dispatchEvent(new Event('contextlost'));
      assert.deepEqual(events.at(-3).stack, ['tiles.js:11:23']);
      assert.equal(events.at(-2).operation, 'promise');
      assert.equal(events.at(-1).operation, 'contextlost');
      assert.ok(!JSON.stringify(events).includes('PRIVATE'));
      state.settings.debugMode = false;
      emit('settings');
      idle();
      window.dispatchEvent(new Event('contextlost'));
      assert.equal(events.length, i*3);
    }
  } finally { Object.assign(globalThis, originals); }
});

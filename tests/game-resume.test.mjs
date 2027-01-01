// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';

test('rapid returns to a game stop each menu track promptly and preserve playback position', async (t) => {
  const starts = [];
  const fades = [];
  let stopped = 0;
  let time = 0;
  globalThis.window = Object.assign(new EventTarget(), { api: {}, appUrl: url => url });
  globalThis.document = new EventTarget();
  globalThis.AudioContext = class {
    sampleRate = 48000;
    get currentTime() { return time; }
    createGain() {
      return {
        connect() {}, disconnect() {},
        gain: { setTargetAtTime(value, at, fade) { if (value === 0.0001) fades.push(fade); } },
      };
    }
    createBufferSource() {
      return { connect() {}, start(at, offset) { starts.push(offset); }, stop() { stopped++; } };
    }
    decodeAudioData() { return { duration: 60 }; }
  };
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) }));
  const { setAmbient, setSoundPacks } = await import('../renderer/js/sound.js');
  await setSoundPacks([{ id: 'test', musicFile: 'test.wav' }], null, 'test', undefined, { overlay: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let i = 0; i < 10; i++) {
    setAmbient(true);
    assert.equal(starts.at(-1), i);
    time++;
    setAmbient(false, 0.35, true);
    setAmbient(false, 0.35, true);
    t.mock.timers.tick(100);
    assert.equal(stopped, i + 1);
    assert.ok(fades[i] > 0 && fades[i] <= 0.02);
    time += 5;
  }
  setAmbient(true);
  setAmbient(false);
  assert.equal(fades.at(-1), 0.8);
});

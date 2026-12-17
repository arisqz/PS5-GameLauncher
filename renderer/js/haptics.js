// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The PS5's menu haptics on a DualSense. The PS5 plays a haptic waveform on the
// controller's voice coils with many of its UI sounds (its *_vibration sounds,
// decoded from a PS5 firmware dump by scripts/ps5-sounds.js into
// sounds/ps5/haptics/: Sony's, so they stay out of git). sound.js calls feel()
// for the sound it plays; the system helper plays the waveform on the
// PlayStation controller pressed last (main/native/syshelper.cs, UiHaptics:
// its audio channels 3-4 over USB, report 0x32 over Bluetooth). Each waveform
// goes to the helper once; it keeps them.

import { api } from './state.js';
import { padHasHaptics } from './input.js';

let on = true;
let gain = 0.3; // Vibration Intensity: the PS5's Strong / Medium / Weak (default: Weak)
let names = null; // Promise<Set>: the waveforms this copy has
const sent = new Set(); // waveforms the helper has
const loading = new Map(); // name -> Promise<base64 PCM>
const lastAt = new Map(); // name -> performance.now() of its last start

const GAINS = { strong: 1, medium: 0.6, weak: 0.3 };

export function configureHaptics({ vibration, vibrationIntensity }) {
  on = vibration !== false;
  gain = GAINS[vibrationIntensity] ?? 0.3;
}

/** How strong the launcher's own vibration is (0 when it's off). */
export function vibrationGain() {
  return on ? gain : 0;
}

function available() {
  if (!names) {
    names = fetch('sounds/ps5/pack.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => new Set(((m && m.haptics) || []).map((f) => f.replace(/^haptics\//, '').replace(/\.wav$/, ''))))
      .catch(() => new Set());
  }
  return names;
}

/**
 * Whether menu haptics replace rumble for the controller in use: a DualSense
 * (a DualShock 4 has no voice coils and gets rumble), with this copy's waveforms.
 */
export function hapticsInUse() {
  return on && padHasHaptics() && !!api.padHaptic;
}

/** A waveform as base64 16-bit stereo 48 kHz PCM, its silent tail cut. */
function pcmOf(name) {
  if (!loading.has(name)) {
    loading.set(
      name,
      fetch(`sounds/ps5/haptics/${name}.wav`)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(name))))
        .then((buf) => {
          const v = new DataView(buf);
          let o = 12;
          while (o + 8 <= buf.byteLength) {
            const id = String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
            const size = v.getUint32(o + 4, true);
            if (id === 'data') {
              const pcm = new Int16Array(buf.slice(o + 8, o + 8 + size));
              let end = pcm.length;
              while (end > 2 && Math.abs(pcm[end - 1]) < 96 && Math.abs(pcm[end - 2]) < 96) end -= 2;
              const bytes = new Uint8Array(pcm.buffer, 0, end * 2);
              let bin = '';
              for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
              return btoa(bin);
            }
            o += 8 + size + (size & 1);
          }
          throw new Error(name);
        })
    );
    loading.get(name).catch(() => loading.delete(name));
  }
  return loading.get(name);
}

/** Plays one of the PS5's haptic waveforms (by its sound's name) on the controller in use. */
export async function feel(name) {
  if (!name || !hapticsInUse()) return;
  const now = performance.now();
  // Moves faster than the PS5's own repeat are one (as their sound).
  if (now - (lastAt.get(name) || 0) < 28) return;
  lastAt.set(name, now);
  try {
    if (!(await available()).has(name)) return;
    if (sent.has(name)) {
      const res = await api.padHaptic({ name, gain });
      if (!res || !res.need) return;
      sent.delete(name); // the helper started over
    }
    await api.padHaptic({ name, pcm: await pcmOf(name), gain });
    sent.add(name);
    loading.delete(name);
  } catch {}
}

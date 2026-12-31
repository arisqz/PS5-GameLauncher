// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Unified input: keyboard, gamepads (standard mapping) and mouse-idle cursor
// hiding. Everything is reduced to semantic actions:
//   up down left right confirm back options guide x y l1 r1 l2 r2 select

import { api, emit, on, state } from './state.js';
import { hapticsInUse, vibrationGain } from './haptics.js';

const KEYS = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Enter: 'confirm',
  NumpadEnter: 'confirm',
  ' ': 'confirm',
  Escape: 'back',
  Backspace: 'back',
  BrowserBack: 'back',
  Home: 'guide',
  F1: 'guide',
  '`': 'guide',
  ContextMenu: 'options',
  F2: 'options',
  PageUp: 'l1',
  PageDown: 'r1',
};
// Letter shortcuts only when no text field has focus.
const LETTER_KEYS = { o: 'options', q: 'l1', e: 'r1', x: 'x', y: 'y', f: 'y', '/': 'search', s: 'search' };

const BUTTONS = {
  0: 'confirm',
  1: 'back',
  2: 'x',
  3: 'y',
  4: 'l1',
  5: 'r1',
  6: 'l2',
  7: 'r2',
  8: 'select',
  9: 'options',
  10: 'l3',
  11: 'r3',
  12: 'up',
  13: 'down',
  14: 'left',
  15: 'right',
  16: 'guide',
  17: 'select',
};

const REPEATABLE = new Set(['up', 'down', 'left', 'right']);
const FIRST_DELAY = 360;

let handler = () => false;
let device = 'keyboard';
let padKind = 'xbox';
// The controller in use has HD haptics (a DualSense; a DualShock 4 has none).
let padHd = false;
let lastPad = null;
const held = new Map(); // action -> { next, count }
let cursorTimer = null;
let suppressMouseUntil = 0;

// The last move (up/down/left/right) and when: the focus ring's arrival flash
// runs in its direction (ui/focusfx.js), and so does the focus wave (ui/overlay.js).
let lastMove = { dir: null, at: 0 };
const DIR_ANGLE = { up: -Math.PI / 2, down: Math.PI / 2, left: Math.PI, right: 0 };
let lastDir = null;

export function setHandler(fn) {
  handler = (action, info) => {
    if (REPEATABLE.has(action)) lastMove = { dir: action, at: performance.now() };
    lastDir = Object.hasOwn(DIR_ANGLE, action) ? { angle: DIR_ANGLE[action], at: performance.now() } : null;
    lastAny = { action, at: performance.now() };
    if (!inputTap) return fn(action, info);
    const t0 = performance.now();
    const r = fn(action, info);
    inputTap(action, info && info.source, t0, performance.now());
    return r;
  };
}

// Debug mode (debug.js): every press with its handling time, and "that was a
// hitch" (F8, or L3 + R3 together outside the on-screen keyboard, which uses
// that pair itself).
let inputTap = null;
let markTap = null;
export function setInputTap(fn) {
  inputTap = fn || null;
}
export function setMarkTap(fn) {
  markTap = fn || null;
}
const stickAt = { l3: 0, r3: 0 };
function markCombo(action) {
  if (!markTap || (action !== 'l3' && action !== 'r3')) return;
  const now = performance.now();
  stickAt[action] = now;
  if (now - stickAt[action === 'l3' ? 'r3' : 'l3'] < 300 && !document.querySelector('.osk, .psb-overlay')) {
    stickAt.l3 = stickAt.r3 = 0;
    markTap('controller');
  }
}

let lastAny = { action: null, at: 0 };
/** The last button pressed and when (performance.now()), for the hitch log. */
export function lastAction() {
  return lastAny;
}

export function recentMove(within = 150) {
  return performance.now() - lastMove.at <= within ? lastMove.dir : null;
}

/**
 * Angle (radians, 0 = right, PI/2 = down) of the move just pressed, or null
 * if the last press (within maxAge ms) wasn't a move.
 */
export function lastMoveAngle(maxAge = 250) {
  return lastDir && performance.now() - lastDir.at <= maxAge ? lastDir.angle : null;
}

export function getDevice() {
  return device;
}

/** 'xbox' | 'ps' | 'keyboard' — used for button prompts. */
export function getPromptStyle(pref = 'auto') {
  if (pref && pref !== 'auto') return pref;
  if (device === 'gamepad') return padKind;
  return 'keyboard';
}

/** Whether the controller in use is a DualSense (HD haptics), not a DualShock 4 or an Xbox pad. */
export function padHasHaptics() {
  return device === 'gamepad' && padKind === 'ps' && padHd;
}

function setDevice(d, kind, hd) {
  const changed = d !== device || (kind && kind !== padKind);
  device = d;
  if (kind) padKind = kind;
  if (hd !== undefined) padHd = !!hd;
  document.body.dataset.input = d;
  if (d !== 'mouse') {
    document.body.classList.add('hide-cursor');
    suppressMouseUntil = performance.now() + 400;
  }
  if (changed) emit('device', { device, padKind });
}

// The Guide button can arrive twice (browser gamepad + native helper).
let lastGuideAt = 0;

function fire(action, source) {
  markCombo(action);
  if (action === 'guide') {
    const now = performance.now();
    if (now - lastGuideAt < 350) return;
    lastGuideAt = now;
  }
  try {
    handler(action, { source, repeat: false });
  } catch (err) {
    console.error('[input] handler error', err);
  }
}

function fireRepeat(action) {
  try {
    handler(action, { source: 'gamepad', repeat: true });
  } catch (err) {
    console.error('[input] handler error', err);
  }
}

function isTyping() {
  const a = document.activeElement;
  return a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && !a.readOnly;
}

/* ------------------------------------------------------------------ */
/* Keyboard                                                            */
/* ------------------------------------------------------------------ */

window.addEventListener(
  'keydown',
  (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'F8' && markTap) {
      e.preventDefault();
      if (!e.repeat) markTap('key');
      return;
    }
    const typing = isTyping();
    let action = KEYS[e.key];
    if (typing) {
      // Inside text fields, only a handful of keys navigate.
      if (!['ArrowUp', 'ArrowDown', 'Escape', 'Enter', 'NumpadEnter', 'F1', 'Home'].includes(e.key)) return;
      if (e.key === 'Home') return;
    } else if (!action) {
      action = LETTER_KEYS[e.key.toLowerCase()];
    }
    if (!action) return;
    e.preventDefault();
    setDevice('keyboard');
    handler(action, { source: 'keyboard', key: e.key, repeat: e.repeat });
  },
  true
);

/* ------------------------------------------------------------------ */
/* Mouse                                                               */
/* ------------------------------------------------------------------ */

window.addEventListener('mousemove', () => {
  if (performance.now() < suppressMouseUntil) return;
  document.body.classList.remove('hide-cursor');
  if (device !== 'mouse') setDevice('mouse');
  document.body.classList.remove('hide-cursor');
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => document.body.classList.add('hide-cursor'), 3500);
});

// Wheel input is intentional even if the pointer hasn't moved since gamepad use.
window.addEventListener('wheel', () => {
  if (device !== 'mouse') setDevice('mouse');
  document.body.classList.remove('hide-cursor');
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => document.body.classList.add('hide-cursor'), 3500);
}, { passive: true, capture: true });

window.addEventListener('mouseup', (e) => {
  if (e.button === 3) {
    e.preventDefault();
    handler('back', { source: 'mouse' });
  }
});

// Right-click opens the options menu for whatever is under the cursor.
window.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (e.target.closest('input, textarea')) return;
  const tile = e.target.closest('.tile:not(.sel)');
  if (tile) tile.click();
  setTimeout(() => handler('options', { source: 'mouse' }), tile ? 60 : 0);
});

/** True if the mouse is the active device (so hover may move focus). */
export function mouseActive() {
  return device === 'mouse' && performance.now() > suppressMouseUntil;
}

/* ------------------------------------------------------------------ */
/* Gamepad                                                             */
/* ------------------------------------------------------------------ */

function kindOf(pad) {
  const id = (pad.id || '').toLowerCase();
  if (/054c|dualsense|dualshock|wireless controller|playstation|ps4|ps5/.test(id)) return 'ps';
  return 'xbox';
}

/** A DualSense or DualSense Edge (054C:0CE6 / 0DF2). */
function hdOf(pad) {
  return /0ce6|0df2|dualsense/.test((pad.id || '').toLowerCase());
}

const prevButtons = new Map(); // pad index -> Set(actions)

// WebKit can see a gamepad yet omit its Linux hat. Keep WebKit for sticks
// and buttons. Only take over the D-pad once evdev proves it sends directions.
const linuxPads = new Map();
const linuxFallback = new Map();
// A hotplugged pad can expose evdev buttons without a Chromium gamepad.
// Prefer the browser for connected devices (including hold/repeat). Suppress
// the same edge if this first press also makes Chromium discover the pad.
export function linuxButton({ action, kind }) {
  if (!pollPads || document.hidden || !document.hasFocus() || state.asleep ||
      connectedPads().some(p => p.kind === kind)) return;
  linuxFallback.set(action, { kind, at: performance.now() });
  externalAction(action, { kind, hd: kind === 'ps' });
}
const directions = ['up', 'down', 'left', 'right'];
let repeatTimer;
function clearLinuxPad() {
  clearTimeout(repeatTimer);
  linuxFallback.clear();
  for (const p of linuxPads.values()) p.mask = 0;
}

function bindBrowserPad(pad) {
  const pads = connectedPads();
  const matches = pads.length === 1 ? pads : pads.filter(p => p.kind === pad.kind);
  pad.index = matches.length === 1 ? matches[0].index : null;
}

export function linuxDpad({ slot, dpad, removed, kind }) {
  if (state.info.platform !== 'linux') return;
  if (removed) {
    linuxPads.delete(slot);
    return;
  }
  if (!pollPads || document.hidden || !document.hasFocus() || state.asleep) return;
  let pad = linuxPads.get(slot);
  if (!pad) {
    if (!dpad) return;
    pad = { mask: 0, kind, index: null };
    linuxPads.set(slot, pad);
  }
  if (pad.index === null && dpad) bindBrowserPad(pad);
  const added = dpad & ~pad.mask;
  pad.mask = dpad;
  for (let i = 0; i < 4; i++) {
    const bit = 1 << i;
    if (!(added & bit)) continue;
    const action = directions[i];
    clearTimeout(repeatTimer);
    // A browser sample can precede the very first native edge.
    const delivered = pad.index !== null ? prevButtons.get(pad.index)?.has(action)
      : [...prevButtons.values()].some(buttons => buttons.has(action));
    if (pad.index !== null) lastPad = pad.index;
    held.delete(action);
    if (!delivered) externalAction(action, { kind, hd: kind === 'ps' });
    let count = 0;
    const repeat = () => {
      if (linuxPads.get(slot) !== pad || !(pad.mask & bit) || !pollPads ||
          document.hidden || !document.hasFocus() || state.asleep) return;
      fireRepeat(action);
      count++;
      repeatTimer = setTimeout(repeat, count > 6 ? 62 : count > 2 ? 85 : 115);
    };
    repeatTimer = setTimeout(repeat, FIRST_DELAY);
  }
}

let pollPads = true;
let pollScheduled = false;
let connectedCount = 0;

function ensurePolling() {
  if (!gamepadApi || pollScheduled || slowPoll) return;
  if (!pollPads && !probe) return;
  if (connectedCount === 0 && !probe) return;
  if (document.hidden || state.asleep) return;
  pollScheduled = true;
  requestAnimationFrame(poll);
}

/** The overlay window gets controller input from the native helper instead. */
export function setGamepadPolling(on) {
  pollPads = !!on;
  if (!pollPads) { held.clear(); clearLinuxPad(); }
  else ensurePolling();
}

let probe = null;
/**
 * While polling is off, call fn once the browser reports a press on any pad
 * (it sees the controller again). The press itself isn't fired twice.
 */
export function setGamepadProbe(fn) {
  probe = fn || null;
  if (probe) ensurePolling();
}

/** Input that arrives from the main process (native controller reading). */
export function externalAction(action, { repeat = false, kind = null, hd } = {}) {
  setDevice('gamepad', kind === 'ps' || kind === 'xbox' ? kind : undefined, kind === 'ps' || kind === 'xbox' ? hd : undefined);
  if (repeat) {
    // The helper repeats a held square or cross too; only where it's asked for.
    if (!REPEATABLE.has(action) && !repeats(action)) return;
    fireRepeat(action);
  } else fire(action, 'gamepad');
}

/*
 * Held buttons other than the directions repeat only while something asks for
 * it, e.g. square on the on-screen keyboard, which then deletes letter after
 * letter like a held Backspace. `test` says whether it still wants that; it
 * returns 'gone' once it never will again.
 */
const repeaters = new Map(); // action -> [test]
export function repeatWhile(action, test) {
  if (!repeaters.has(action)) repeaters.set(action, []);
  repeaters.get(action).push(test);
}
function repeats(action) {
  const list = repeaters.get(action);
  if (!list) return false;
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i]();
    if (r === 'gone') list.splice(i, 1);
    else if (r) return true;
  }
  return false;
}

/*
 * The right stick, -1..1 each way (y down): from the browser's own reading of
 * the controller, or from the helper's (controller passthrough). It moves the
 * pointer on web pages in the launcher (ui/webpointer.js).
 */
const stick = { x: 0, y: 0, at: 0 };
export function rightStick() {
  // The helper says when it's let go; a reading older than that is stale.
  return performance.now() - stick.at < 400 ? { x: stick.x, y: stick.y } : { x: 0, y: 0 };
}
export function externalStick(x, y) {
  stick.x = +x || 0;
  stick.y = +y || 0;
  stick.at = performance.now();
  if (stick.x || stick.y) setDevice('gamepad');
}

let hadFocus = true;
let stickPush = 0; // how far the right stick is pushed this poll (squared)

/** Buttons currently held on all pads (used to swallow presses across focus changes). */
function currentPressed(pad, pressed = new Set()) {
  pressed.clear();
  const btns = pad.buttons;
  let nativeDpad = 0;
  if (linuxPads.size) {
    for (const p of linuxPads.values()) {
      if (p.index === pad.index) nativeDpad = 15;
      else if (p.index === null) nativeDpad |= p.mask;
    }
  }
  for (let i = 0; i < btns.length; i++) {
    if (i >= 12 && i <= 15 && (nativeDpad & (1 << (i - 12)))) continue;
    const a = BUTTONS[i];
    if (a && (btns[i].pressed || btns[i].value > 0.6)) pressed.add(a);
  }
  // Snapshot stick directions too. A held stick must not move Home on wake.
  const ax = pad.axes[0] || 0, ay = pad.axes[1] || 0;
  if (Math.abs(ax) > 0.55 && Math.abs(ax) > Math.abs(ay)) pressed.add(ax < 0 ? 'left' : 'right');
  else if (Math.abs(ay) > 0.55) pressed.add(ay < 0 ? 'up' : 'down');
  return pressed;
}

/*
 * The next poll: with the next frame while the launcher has the focus. Without
 * it (a game or another app in front) nothing is read, only which buttons are
 * held, so a slow beat does, and getting the focus back polls at once. Asking
 * for every frame there kept the whole frame pipeline busy behind games, at
 * the screen's rate (360 times a second on a 360 Hz screen).
 */
let slowPoll = 0;
function pollAgain(focused) {
  if ((!pollPads && !probe) || (connectedCount === 0 && !probe) || document.hidden || state.asleep) {
    pollScheduled = false;
    return;
  }
  // A probe callback may have already scheduled the regular polling loop.
  if (pollScheduled) return;
  if (focused && pollPads) {
    pollScheduled = true;
    requestAnimationFrame(poll);
  } else {
    pollScheduled = false;
    if (!slowPoll) {
      slowPoll = setTimeout(() => {
        slowPoll = 0;
        ensurePolling();
      }, focused && probe ? 17 : 250);
    }
  }
}
function pollNow() {
  if (slowPoll) {
    clearTimeout(slowPoll);
    slowPoll = 0;
  }
  ensurePolling();
}
// No animation frame may run between losing focus and coming back.
function resetHeld() {
  hadFocus = false;
  clearLinuxPad();
  held.clear();
  if (slowPoll) { clearTimeout(slowPoll); slowPoll = 0; }
}
window.addEventListener('blur', resetHeld);
window.addEventListener('focus', pollNow);
// A web page in the launcher (the setup's SteamGridDB view) has the focus.
document.addEventListener('focusin', pollNow);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pollNow();
  else resetHeld();
});
on('sleep', (asleep) => {
  if (!asleep) pollNow();
  else resetHeld();
});

const activeSet = new Set();
// Swap the scratch set with the previous sample instead of allocating at display rate.
let spareButtons = new Set();

function poll(now) {
  pollScheduled = false;
  if ((!pollPads && !probe) || document.hidden || state.asleep) return;
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  let anyConnected = false;
  for (let i = 0; i < pads.length; i++) {
    if (pads[i] && pads[i].connected) { anyConnected = true; break; }
  }
  connectedCount = anyConnected ? 1 : 0;
  if (!anyConnected) {
    held.clear();
    if (probe) pollAgain(false);
    return;
  }
  if (!pollPads) {
    if (probe && document.hasFocus()) {
      for (let pi = 0; pi < pads.length; pi++) {
        const pad = pads[pi];
        if (!pad || !pad.connected) continue;
        const pressed = currentPressed(pad);
        if (!pressed.size) continue;
        prevButtons.set(pad.index, pressed);
        const fn = probe;
        probe = null;
        fn();
        break;
      }
    }
    pollAgain(document.hasFocus());
    return;
  }
  // Chromium keeps reporting the controller to background windows. The launcher
  // must ignore it while a game (or the overlay) has focus — and a button that
  // is still held when we get focus back must not count as a new press.
  // A web page in the launcher (the setup's SteamGridDB view) can have the
  // focus without the launcher losing it.
  const focused = document.hasFocus() || (document.activeElement && document.activeElement.tagName === 'WEBVIEW' && state.window.focused !== false);
  if (!focused || !hadFocus) {
    held.clear();
    for (let pi = 0; pi < pads.length; pi++) {
      const pad = pads[pi];
      if (pad && pad.connected) prevButtons.set(pad.index, currentPressed(pad));
    }
    hadFocus = focused;
    pollAgain(focused);
    return;
  }
  activeSet.clear();
  for (let pi = 0; pi < pads.length; pi++) {
    const pad = pads[pi];
    if (!pad || !pad.connected) continue;
    const prev = prevButtons.get(pad.index) || new Set();
    const pressed = currentPressed(pad, spareButtons);
    const rx = pad.axes[2] || 0, ry = pad.axes[3] || 0;
    // The right stick of the pad pushed furthest.
    const rMag2 = rx * rx + ry * ry;
    if (rMag2 > 0.15 * 0.15 && rMag2 >= stickPush) {
      stickPush = rMag2;
      externalStick(rx, ry);
    }

    for (const a of pressed) {
      if (!prev.has(a)) {
        lastPad = pad.index;
        setDevice('gamepad', kindOf(pad), hdOf(pad));
        if (REPEATABLE.has(a)) {
          // Only one direction auto-repeats at a time.
          for (const k of held.keys()) if (REPEATABLE.has(k)) held.delete(k);
          held.set(a, { next: now + FIRST_DELAY, count: 0 });
        } else if (repeats(a)) held.set(a, { next: now + FIRST_DELAY, count: 0 });
        const edge = linuxFallback.get(a);
        if (edge) linuxFallback.delete(a);
        if (!edge || edge.kind !== kindOf(pad) || performance.now() - edge.at > 150) fire(a, 'gamepad');
      }
      activeSet.add(a);
    }
    prevButtons.set(pad.index, pressed);
    spareButtons = prev;
  }
  // Let go on every pad: the pointer stops.
  if (!stickPush && stick.at && (stick.x || stick.y) && performance.now() - stick.at > 50) externalStick(0, 0);
  stickPush = 0;

  if (held.size) {
    for (const [a, st] of held) {
      if (!activeSet.has(a) || (!REPEATABLE.has(a) && !repeats(a))) {
        held.delete(a);
        continue;
      }
      if (now >= st.next) {
        st.count++;
        st.next = now + (st.count > 6 ? 62 : st.count > 2 ? 85 : 115);
        fireRepeat(a);
      }
    }
  }
  pollAgain(true);
}

/*
 * The browser's Gamepad API starts only when the launcher reads controllers
 * itself. Once a page touches it, Chromium reads every controller through
 * Windows.Gaming.Input for good (even behind a game): with controller
 * passthrough the virtual DualSense's ~1000 reports a second cost ~1.5% of
 * the CPU there, while the helper already brings the controller's presses.
 */
let gamepadApi = false;

export function useGamepadApi() {
  if (gamepadApi) return;
  gamepadApi = true;
  window.addEventListener('gamepadconnected', (e) => {
    connectedCount = 1;
    // On first use evdev may report the direction before WebKit exposes a pad.
    for (const p of linuxPads.values()) if (p.index === null) bindBrowserPad(p);
    emit('gamepad', { connected: true, pad: e.gamepad, kind: kindOf(e.gamepad) });
    pollNow();
  });
  window.addEventListener('gamepaddisconnected', (e) => {
    for (const [slot, p] of linuxPads) if (p.index === e.gamepad.index) linuxPads.delete(slot);
    prevButtons.delete(e.gamepad.index);
    emit('gamepad', { connected: false, pad: e.gamepad, kind: kindOf(e.gamepad) });
  });
  // Check once on init in case a pad is already connected before the event fires.
  try {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (let i = 0; i < pads.length; i++) if (pads[i] && pads[i].connected) { connectedCount = 1; break; }
  } catch {}
  ensurePolling();
}

export function connectedPads() {
  if (!gamepadApi) return [];
  return [...(navigator.getGamepads ? navigator.getGamepads() : [])].filter((p) => p && p.connected).map((p) => ({ index: p.index, id: p.id, kind: kindOf(p) }));
}

/** ui: a menu's own feedback (an edge bump): a DualSense gets the PS5's haptic for it instead (haptics.js). */
export function rumble(strength = 0.25, duration = 40, { ui = false } = {}) {
  if (!gamepadApi || device !== 'gamepad' || lastPad === null) return;
  if (ui && hapticsInUse()) return;
  // Vibration off, or its intensity (Settings › Accessories › Controllers).
  const gain = vibrationGain();
  if (!gain) return;
  const pad = navigator.getGamepads()[lastPad];
  const act = pad && pad.vibrationActuator;
  if (!act || !act.playEffect) {
    if (state.info.platform === 'linux') api.padHaptic({ gain: strength * gain, duration }).catch(() => {});
    return;
  }
  act.playEffect('dual-rumble', { duration, strongMagnitude: strength * 0.4 * gain, weakMagnitude: strength * gain }).catch(() => {});
}

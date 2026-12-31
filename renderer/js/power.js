// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The power options, as the PS5's Power menu (its control centre): rest mode
// first, then turn off, then restart, each with a line on what it does (shown
// under the focused one). For a PC: sleep, turn off and restart, then the
// launcher's own two. The quick menu's Power panel and the welcome screen's
// power button both use them.
//
// Like the PS5, sleep goes at once. Turning off and restarting ask first:
// unlike a PS5, a PC can have unsaved work open in other apps.

import { api, state } from './state.js';
import { confirmDialog } from './ui/dialogs.js';
import { sfx } from './sound.js';

const ask = (title, message, label, fn, quietYes = false) => async () => {
  if (await confirmDialog({ title, message, confirmLabel: label, danger: true, quietYes })) fn();
};

/** Leaving the launcher: the PS5's log-out sound (its body, ~1.5 s), then the window closes. */
export async function exitLauncher() {
  sfx.logOut();
  await new Promise((r) => setTimeout(r, 1500));
  await api.windowAction('close');
}

/**
 * The PC waking up with the launcher on screen (from sleep, as the PS5 from
 * rest mode): fn runs. Seen as the clock jumping ahead between two ticks
 * while the window was showing (nothing runs while the PC sleeps).
 */
export function watchWake(fn) {
  const TICK = 2000;
  let last = Date.now();
  let shown = document.visibilityState === 'visible';
  setInterval(() => {
    const now = Date.now();
    const visible = document.visibilityState === 'visible';
    if (shown && visible && now - last > 30000) fn();
    last = now;
    shown = visible;
  }, TICK);
}

/** Asks first, as both Exit Launcher entries do. */
export const askExit = ask('Exit the launcher?', '', 'Exit', exitLauncher, true);

/** The options: { id, label, desc, icon, run }. `close` runs first for the quick menu's own close. */
export function powerOptions({ close = () => {} } = {}) {
  return [
    {
      id: 'sleep',
      icon: 'rest',
      label: 'Enter Sleep Mode',
      desc: 'Pause your games and apps, and pick up where you left off. Don’t unplug the power cord while your PC is asleep.',
      run: () => (close(), api.power('sleep')),
    },
    {
      id: 'shutdown',
      icon: 'powerOff',
      label: 'Turn Off PC',
      desc: 'Close all games and apps, and turn off your PC. Select this before unplugging the power cord.',
      run: ask('Turn off the PC?', 'Unsaved work in other apps will be lost.', 'Turn Off', () => api.power('shutdown')),
    },
    {
      id: 'restart',
      icon: 'restart',
      label: 'Restart PC',
      desc: 'Close all games and apps, and restart your PC.',
      run: ask('Restart the PC?', 'Unsaved work in other apps will be lost.', 'Restart', () => api.power('restart')),
    },
    {
      id: 'exit',
      icon: 'exit',
      label: 'Exit Launcher',
      desc: state.info.platform === 'linux' ? 'Close the launcher and return to the desktop.' : 'Close the launcher and go back to the Windows desktop.',
      run: askExit,
    },
    {
      id: 'minimize',
      icon: 'minimize',
      label: 'Minimize Launcher',
      desc: state.info.platform === 'linux' ? 'Return to the desktop and leave the launcher running.' : 'Go to the Windows desktop. The launcher keeps running in the background.',
      run: () => (close(), api.windowAction('minimize')),
    },
  ].filter(item => state.info.platform !== 'linux' || state.info.features?.power || ['exit','minimize'].includes(item.id));
}

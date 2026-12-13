// The power options, as the PS5's Power menu (its control centre): rest mode
// first, then turn off, then restart, each with a line on what it does (shown
// under the focused one). For a PC: sleep, turn off and restart, then the
// launcher's own two. The quick menu's Power panel and the welcome screen's
// power button both use them.
//
// Like the PS5, sleep goes at once. Turning off and restarting ask first:
// unlike a PS5, a PC can have unsaved work open in other apps.

import { api } from './state.js';
import { confirmDialog } from './ui/dialogs.js';
import { sfx, themeHold } from './sound.js';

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
async function playPowerVideoAndRun(kind, beforePower) {
  themeHold(true);
  const wrap = document.createElement('div');
  wrap.className = 'ps5-power-video-overlay';
  const vid = document.createElement('video');
  vid.src = 'media/ps5boot/shutdown.mp4';
  vid.autoplay = true;
  vid.playsInline = true;
  vid.preload = 'auto';
  wrap.appendChild(vid);
  document.body.appendChild(wrap);
  requestAnimationFrame(() => wrap.classList.add('show'));
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    vid.addEventListener('ended', finish, { once: true });
    vid.addEventListener('error', finish, { once: true });
    setTimeout(finish, 6500);
    const p = vid.play();
    if (p && p.catch) p.catch(() => { vid.muted = true; vid.play().catch(finish); });
  });
  try { if (beforePower) beforePower(); } catch {}
  try { await api.power(kind); } catch {}
  if (kind === 'sleep') { wrap.remove(); themeHold(false); }
}

export const askExit = exitLauncher;

/** The options: { id, label, desc, icon, run }. `close` runs first for the quick menu's own close. */
export function powerOptions({ close = () => {} } = {}) {
  return [
    {
      id: 'sleep',
      icon: 'rest',
      label: 'Enter Sleep Mode',
      desc: 'Pause your games and apps, and pick up where you left off. Don’t unplug the power cord while your PC is asleep.',
      run: () => playPowerVideoAndRun('sleep', close),
    },
    {
      id: 'shutdown',
      icon: 'powerOff',
      label: 'Turn Off PC',
      desc: 'Close all games and apps, and turn off your PC. Select this before unplugging the power cord.',
      run: () => playPowerVideoAndRun('shutdown', close),
    },
    {
      id: 'restart',
      icon: 'restart',
      label: 'Restart PC',
      desc: 'Close all games and apps, and restart your PC.',
      run: () => playPowerVideoAndRun('restart', close),
    },
    {
      id: 'exit',
      icon: 'exit',
      label: 'Exit Launcher',
      desc: 'Close the launcher and go back to the Windows desktop.',
      run: () => (close(), exitLauncher()),
    },
    {
      id: 'minimize',
      icon: 'minimize',
      label: 'Minimize Launcher',
      desc: 'Go to the Windows desktop. The launcher keeps running in the background.',
      run: () => (close(), api.windowAction('minimize')),
    },
  ];
}

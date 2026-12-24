// SPDX-License-Identifier: AGPL-3.0-only
// Adapted from ByTiku’s v2.1.0 fork (issue #52).
// 1:1 PS5 Login Passcode screen ("Establecer clave de inicio de sesión de PS5"):
// Top-left header, centered prompt, side-by-side user avatar (left) and 4 underline
// asterisk slots + dark translucent 3x4 DualSense keypad (right) with the authentic
// PS5 button mapping: 1=Left, 2=Up, 3=Right, 4=Down, 5=R1, 6=R2, 7=L1, 8=L2, 9=Triangle, 0=Square.

import { h, sleep } from '../util.js';
import { pushNotification } from '../state.js';
import { sfx } from '../sound.js';
import { overlayLight } from './ps5light.js';
import { mountOverlay } from './overlay.js';
import { avatarHtml } from './avatar.js';
import { renderHints } from './glyphs.js';
import { optionsMenu } from './dialogs.js';
import { hasPasscode, verifyProfilePasscode, setProfilePasscode, clearProfilePasscode } from '../profiles.js';
import { t } from '../i18n.js';

// Authentic PS5 monochrome silver-pill keycap badges
const BADGE_DPAD = (dir) => {
  const rot = { left: 180, up: 270, right: 0, down: 90 }[dir] || 0;
  return `<span class="pc-pill pc-pill-rect"><svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="8,6 18,12 8,18" fill="currentColor" transform="rotate(${rot} 12 12)"/></svg></span>`;
};

const BADGE_TEXT = (txt) => `<span class="pc-pill pc-pill-rect pc-pill-txt">${txt}</span>`;

const BADGE_TRIANGLE = `<span class="pc-pill pc-pill-circ"><svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="12,5.5 19,17.5 5,17.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/></svg></span>`;

const BADGE_SQUARE = `<span class="pc-pill pc-pill-circ"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="1.2" fill="none" stroke="currentColor" stroke-width="2.6"/></svg></span>`;

// Authentic 6-pointed PS5 asterisk glyph for entered digits
const ASTERISK_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>`;

// Exact 1:1 PS5 3x4 keypad layout & DualSense button mapping
const KEYPAD_ITEMS = [
  { digit: '1', action: 'left',  badge: BADGE_DPAD('left') },
  { digit: '2', action: 'up',    badge: BADGE_DPAD('up') },
  { digit: '3', action: 'right', badge: BADGE_DPAD('right') },
  { digit: '4', action: 'down',  badge: BADGE_DPAD('down') },
  { digit: '5', action: 'r1',    badge: BADGE_TEXT('R1') },
  { digit: '6', action: 'r2',    badge: BADGE_TEXT('R2') },
  { digit: '7', action: 'l1',    badge: BADGE_TEXT('L1') },
  { digit: '8', action: 'l2',    badge: BADGE_TEXT('L2') },
  { digit: '9', action: 'y',     badge: BADGE_TRIANGLE },
  { digit: '0', action: 'x',     badge: BADGE_SQUARE, zero: true },
];

const ACTION_TO_DIGIT = {};
for (const it of KEYPAD_ITEMS) ACTION_TO_DIGIT[it.action] = it.digit;

/**
 * Low-level 1:1 PS5 4-digit passcode overlay.
 * onSubmit(code) -> { done?: boolean, value?: any, nextStep?: boolean, prompt?: string, message?: string }
 */
function runPasscodeModal({ profile, header = 'PS5 Login Passcode', prompt = 'Enter your login passcode.', inline = false, onSubmit }) {
  return new Promise((resolve) => {
    let digits = [];
    let locked = false;
    let done = false;
    const openedAt = performance.now();

    const headerEl = header ? h('div', { class: 'pc-header', text: t(header) }) : null;
    const promptEl = prompt ? h('div', { class: 'pc-prompt', text: t(prompt) }) : null;
    const errEl = h('div', { class: 'pc-error' });

    const slots = Array.from({ length: 4 }, () =>
      h('div', { class: 'pc-slot' }, h('span', { class: 'pc-star', html: ASTERISK_SVG }))
    );
    const slotsRow = h('div', { class: 'pc-slots' }, ...slots);

    const keyByDigit = new Map();
    const keypad = h(
      'div',
      { class: 'pc-keypad' },
      ...KEYPAD_ITEMS.map((it) => {
        const btn = h(
          'button',
          {
            class: `pc-key${it.zero ? ' pc-key-zero' : ''}`,
            type: 'button',
            onclick: () => pushDigit(it.digit),
          },
          h('span', { class: 'pc-knum', text: it.digit }),
          h('span', { class: 'pc-kbadge', html: it.badge })
        );
        keyByDigit.set(it.digit, btn);
        return btn;
      })
    );

    const userCol = h(
      'div',
      { class: 'pc-user' },
      h('div', { class: 'pc-av-circle', html: profile ? avatarHtml('pc-avatar', profile) : '' }),
      h('div', { class: 'pc-uname', text: (profile && profile.name) || 'Player' })
    );

    const padCol = h('div', { class: 'pc-pad-col' }, slotsRow, keypad, errEl);
    const body = h('div', { class: 'pc-body' }, userCol, padCol);
    const stage = h('div', { class: 'pc-stage' }, promptEl, body);

    const hints = h('div', { class: 'pc-hints' });
    renderHints(
      hints,
      [['back', 'Delete / Cancel']]
    );

    const root = h('div', { class: `overlay pc-overlay${inline ? ' pc-inline' : ''}` }, headerEl, stage, hints);

    const paintSlots = () => {
      slots.forEach((s, idx) => {
        const filled = idx < digits.length;
        const active = !locked && idx === digits.length;
        const latest = filled && idx === digits.length - 1;
        s.classList.toggle('filled', filled);
        s.classList.toggle('latest', latest);
        s.classList.toggle('active', active);
      });
    };

    const flashKey = (d) => {
      const el = keyByDigit.get(d);
      if (!el) return;
      el.classList.remove('hit');
      void el.offsetWidth;
      el.classList.add('hit');
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove('hit'), 200);
    };

    const finish = (result) => {
      if (done) return;
      done = true;
      window.removeEventListener('keydown', onKeyDown, true);
      ctl.close();
      resolve(result);
    };

    const pushDigit = async (d) => {
      if (done || locked || digits.length >= 4) return;
      errEl.textContent = '';
      slotsRow.classList.remove('error');
      digits.push(String(d));
      flashKey(String(d));
      sfx.move();
      paintSlots();
      if (digits.length < 4) return;

      locked = true;
      paintSlots();
      const code = digits.join('');
      let res = { ok: false };
      try {
        res = (await onSubmit(code)) || { ok: false };
      } catch {
        res = { ok: false, message: 'Could not verify or save this passcode.' };
      }
      if (done) return;

      if (res.done) {
        slotsRow.classList.add('ok');
        sfx.select();
        await sleep(inline ? 150 : 240);
        finish(res.value !== undefined ? res.value : true);
        return;
      }
      if (res.nextStep) {
        sfx.select();
        await sleep(150);
        digits = [];
        locked = false;
        if (res.prompt && promptEl) promptEl.textContent = t(res.prompt);
        paintSlots();
        return;
      }
      // Wrong passcode or mismatch
      sfx.error();
      slotsRow.classList.remove('error');
      void slotsRow.offsetWidth;
      slotsRow.classList.add('error');
      errEl.textContent = t(res.message || 'The login passcode is incorrect.');
      await sleep(560);
      if (done) return;
      digits = [];
      locked = false;
      slotsRow.classList.remove('error');
      if (res.prompt && promptEl) promptEl.textContent = t(res.prompt);
      paintSlots();
    };

    const popOrCancel = () => {
      if (done || locked) return;
      if (digits.length > 0) {
        digits.pop();
        errEl.textContent = '';
        sfx.back();
        paintSlots();
      } else {
        sfx.back();
        finish(false);
      }
    };

    const onKeyDown = (e) => {
      if (done) return;
      if (/^[0-9]$/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) pushDigit(e.key);
        return;
      }
      if (e.key === 'Backspace') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) popOrCancel();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) {
          sfx.back();
          finish(false);
        }
      }
    };

    overlayLight.use(root);
    const ctl = mountOverlay(
      root,
      (action, meta) => {
        if (done) return true;
        if (performance.now() - openedAt < 220) return true;
        if (meta && meta.repeat) return true;
        if (action === 'back') {
          popOrCancel();
          return true;
        }
        const digit = ACTION_TO_DIGIT[action];
        if (digit !== undefined) {
          pushDigit(digit);
          return true;
        }
        return true;
      },
      {
        closeDelay: 220,
        onClose: () => {
          setTimeout(() => overlayLight.release(root), 240);
          if (!done) { done = true; resolve(false); }
          window.removeEventListener('keydown', onKeyDown, true);
        },
      }
    );

    paintSlots();
    sfx.open();
    window.addEventListener('keydown', onKeyDown, true);
  });
}

/** Unlock a profile on the Welcome screen (inline: true for live PS5 Welcome stage) or verify before sensitive actions. */
export async function promptUnlockPasscode(
  profile,
  {
    inline = false,
    header = inline ? 'Enter your PS5 login passcode' : 'PS5 Login Passcode',
    title = inline ? '' : 'Enter your login passcode.',
  } = {}
) {
  if (!hasPasscode(profile)) return true;
  const res = await runPasscodeModal({
    profile,
    header,
    prompt: title,
    inline,
    onSubmit: async (code) => {
      const ok = await verifyProfilePasscode(profile, code);
      return ok ? { done: true, value: true } : { ok: false, message: 'The login passcode is incorrect.' };
    },
  });
  return res === true;
}

/** 2-step setup flow matching "Establecer clave de inicio de sesión de PS5". */
export async function promptSetPasscode(profile, { header = 'Set PS5 Login Passcode' } = {}) {
  let firstCode = null;
  const res = await runPasscodeModal({
    profile,
    header,
    prompt: 'Enter a new passcode.',
    onSubmit: async (code) => {
      if (!firstCode) {
        firstCode = code;
        return {
          nextStep: true,
          prompt: 'Re-enter your new passcode.',
        };
      }
      if (code !== firstCode) {
        firstCode = null;
        return {
          ok: false,
          message: 'Passcodes didn’t match. Try again.',
          prompt: 'Enter a new passcode.',
        };
      }
      await setProfilePasscode(profile.id, code);
      return { done: true, value: true };
    },
  });
  if (res === true) {
    pushNotification({ title: profile.name, body: t('Login passcode saved.'), icon: 'lock', kind: 'system' });
    return true;
  }
  return false;
}

/** Full 1:1 PS5 management menu for a profile's login passcode (Set / Change / Remove). */
export async function manageProfilePasscode(profile, anchor = null) {
  if (!profile) return false;
  if (!hasPasscode(profile)) {
    return promptSetPasscode(profile, { header: 'Set PS5 Login Passcode' });
  }
  const choice = await optionsMenu({
    title: t('Login Passcode'),
    anchor,
    items: [
      { value: 'change', label: 'Change Login Passcode', icon: 'lock' },
      { value: 'remove', label: 'Remove Login Passcode', icon: 'trash', danger: true },
    ],
  });
  if (!choice) return false;
  const isRemove = choice.value === 'remove';
  const hdr = isRemove ? 'Remove PS5 Login Passcode' : 'Change PS5 Login Passcode';
  const verified = await promptUnlockPasscode(profile, {
    header: hdr,
    title: 'Enter your current login passcode.',
  });
  if (!verified) return false;
  if (isRemove) {
    await clearProfilePasscode(profile.id);
    pushNotification({ title: profile.name, body: t('Login passcode removed.'), icon: 'lock', kind: 'system' });
    return true;
  }
  return promptSetPasscode(profile, { header: 'Change PS5 Login Passcode' });
}

// SPDX-License-Identifier: AGPL-3.0-only
// Adapted from ByTiku’s v2.1.0 fork (issue #52).
// The same four-slot pad is used for sign-in and profile settings.

import { h, sleep } from '../util.js';
import { on, state, pushNotification } from '../state.js';
import { sfx } from '../sound.js';
import { overlayLight } from './ps5light.js';
import { mountOverlay, playWave } from './overlay.js';
import { avatarHtml } from './avatar.js';
import { renderHints, glyph } from './glyphs.js';
import { ps5Icon } from '../icons.js';
import { getPromptStyle } from '../input.js';
import { optionsMenu } from './dialogs.js';
import { hasPasscode, verifyProfilePasscode, setProfilePasscode, clearProfilePasscode } from '../profiles.js';
import { t } from '../i18n.js';

// Five broad strokes as in the shared passcode texture.
const ASTERISK_SVG = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 16V1M16 16L2 11M16 16l-9 12M16 16l9 12M16 16l14-5" stroke="currentColor" stroke-width="7"/></svg>';

// D-pad glyphs are shared by both layouts. Older local asset packs
// have only the horizontal pair, so keep a rotated version as fallback.
const KEYPAD_ITEMS = [
  ['1', 'left', 'psLeft', '◀'], ['2', 'up', 'psUp', '▲'], ['3', 'right', 'psRight', '▶'],
  ['4', 'down', 'psDown', '▼'], ['5', 'r1', 'psR1', 'R1'], ['6', 'r2', 'psR2', 'R2'],
  ['7', 'l1', 'psL1', 'L1'], ['8', 'l2', 'psL2', 'L2'], ['9', 'y', 'psTriangle', '△'],
  ['0', 'x', 'psSquare', '□'],
].map(([digit, action, icon, fallback]) => ({ digit, action, icon, fallback }));

function badge(it) {
  const dpad = Number(it.digit) >= 1 && Number(it.digit) <= 4;
  if (!dpad && getPromptStyle(state.settings.prompts) === 'xbox') return glyph(it.action);
  const original = ps5Icon(it.icon);
  if (original) return original;
  if (it.icon === 'psUp' || it.icon === 'psDown') {
    const arrow = ps5Icon('psRight', it.icon === 'psUp' ? 'pc-up' : 'pc-down');
    if (arrow) return arrow;
  }
  return '<span class="pc-fallback">' + it.fallback + '</span>';
}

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
      h('div', { class: 'pc-slot fx no-wave' }, h('span', { class: 'pc-star', html: ASTERISK_SVG }))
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
            class: `pc-key${it.digit === '0' ? ' pc-key-zero' : ''}`,
            type: 'button',
            tabindex: '-1',
            onmousedown: (e) => e.preventDefault(),
            onclick: () => pushDigit(it.digit),
          },
          h('span', { class: 'pc-knum', text: it.digit }),
          h('span', { class: 'pc-kbadge', html: badge(it) })
        );
        keyByDigit.set(it.digit, btn);
        return btn;
      })
    );

    const offDevice = on('device', () => {
      for (const item of KEYPAD_ITEMS) {
        keyByDigit.get(item.digit).querySelector('.pc-kbadge').innerHTML = badge(item);
      }
    });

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

    let previousSlot = -1;
    const paintSlots = () => {
      const current = locked ? -1 : digits.length;
      slots.forEach((s, idx) => {
        const filled = idx < digits.length;
        s.classList.toggle('filled', filled);
        s.classList.toggle('focused', idx === current);
      });
      if (slots[current] && slots[previousSlot] && previousSlot !== current) {
        slots[previousSlot].querySelector('.fx-wave')?.remove();
        playWave(slots[current], current > previousSlot ? 0 : Math.PI);
      }
      previousSlot = current;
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
      // Keep every key visually identical. Only the masked slots show progress.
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
        if (!inline) sfx.select();
        if (inline) root.classList.add('unlocked');
        await sleep(inline ? 165 : 240);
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
    };

    if (!inline) overlayLight.use(root);
    const ctl = mountOverlay(
      root,
      (action, meta) => {
        if (done) return true;
        if (locked || meta?.repeat) return true;
        if (meta?.key === 'Escape') {
          sfx.back();
          finish(false);
          return true;
        }
        if (meta?.source !== 'keyboard' && performance.now() - openedAt < 220) return true;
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
          offDevice();
          if (!inline) setTimeout(() => overlayLight.release(root), 240);
          if (!done) { done = true; resolve(false); }
          window.removeEventListener('keydown', onKeyDown, true);
        },
      }
    );

    paintSlots();
    if (!inline) sfx.open();
    window.addEventListener('keydown', onKeyDown, true);
  });
}

/** Unlock a profile on the Welcome screen (inline: true for live PS5 Welcome stage) or verify before sensitive actions. */
export async function promptUnlockPasscode(
  profile,
  {
    inline = false,
    header = inline ? 'Enter Your PS5 Login Passcode' : 'PS5 Login Passcode',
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

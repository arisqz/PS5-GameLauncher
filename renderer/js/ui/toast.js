// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Notification pop-ups (top-right) and the persistent scan progress card.
//
// They're the PS5's (its notification overlay, NPXS40011; see .toast in
// overlays.css for the sizes):
// - Two layouts. ToastTemplateA: the message, white, with a smaller grey line
//   under it (what happened, then a detail). ToastTemplateB: a small grey
//   line naming who or what it's from, the message under it.
// - The picture on the left is one of its icon types: a plain glyph, a round
//   picture of a person, a capture's wide thumbnail, or a game's art.
// - The PS button mark on the right only on the ones it can open
//   (interactive: messages and downloads).
// - In: a 2rem slide from the right while fading in; out: a fade. Each sits in
//   a slot that grows and shrinks, so the stack moves smoothly.
// - Up for Settings › Notifications › Display Time (5 s by default).

import { h, escapeHtml } from '../util.js';
import { icon, ps5Icon } from '../icons.js';
import { openBrowser } from './browser.js';
import { batteryIcon, powerLabel } from '../dualsense.js';
import { mountOverlay, topOverlay } from './overlay.js';
import { on, state, api, artUrl, emit } from '../state.js';
import { sfx } from '../sound.js';
import { t } from '../i18n.js';

const box = document.getElementById('toasts');

// The PS5's Display Time lengths (NPXS40011 module 2464).
const DURATIONS = { short: 3000, default: 5000, long: 8000, xlong: 20000 };

// The kinds whose title says what happened and whose text is a detail of it
// (TemplateA). The others name who or what it's from over the message
// (TemplateB), as the PS5's messages and game notifications do.
const TEMPLATE_A = new Set(['controller', 'capture', 'downloads', 'library']);

// Breeze, the PS5's curve for its pop-ups (as base.css has it).
let breeze = null;
function easing() {
  if (breeze === null) {
    breeze = getComputedStyle(document.documentElement).getPropertyValue('--ps5-breeze').trim() || 'ease-out';
    try {
      document.createElement('div').animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1, easing: breeze }).cancel();
    } catch {
      breeze = 'ease-out';
    }
  }
  return breeze;
}

/**
 * Puts a pop-up in the stack (newest on top unless `last`) inside a slot that
 * grows to its size over 0.36 s, the card sliding in 0.06 s later (its CSS).
 */
function mount(card, { duringSetup = false, last = false, beforeMeasure = null } = {}) {
  const slot = h('div', { class: `toast-slot${duringSetup ? ' during-setup' : ''}` }, card);
  if (last) box.append(slot);
  else box.prepend(slot);
  if (beforeMeasure) beforeMeasure(card);
  const height = slot.offsetHeight;
  slot.animate([{ height: '0px' }, { height: `${height}px` }], { duration: 360, easing: easing() });
  requestAnimationFrame(() => requestAnimationFrame(() => !slot.classList.contains('leaving') && card.classList.add('in')));
  return slot;
}

/** Fades the card out (0.3 s); its slot closes over 0.36 s after 0.2 s. */
function unmount(slot) {
  if (!slot.isConnected || slot.classList.contains('leaving')) return;
  slot.classList.add('leaving');
  const card = slot.firstElementChild;
  card.classList.remove('in');
  card.classList.add('out');
  const height = slot.offsetHeight;
  const a = slot.animate([{ height: `${height}px` }, { height: '0px' }], { duration: 360, delay: 200, easing: easing(), fill: 'forwards' });
  const gone = () => slot.remove();
  a.onfinish = gone;
  // (Animations can stall in a hidden window.)
  setTimeout(gone, 700);
}

// A game's art, square, for a notification about it.
function gameArt(id) {
  const g = id && state.games && state.games.find((x) => x.id === id);
  if (!g) return null;
  return artUrl(g, 'grid') || artUrl(g, 'capsule') || artUrl(g, 'banner') || artUrl(g, 'hero') || artUrl(g, 'icon');
}

// The picture on the left, by the PS5's icon types (NPXS40011 module 1134).
function iconHtml({ ic, image, art, kind }) {
  // A game's: its art on a faint square, the game glyph showing while it loads.
  if (art) return `<div class="toast-icon ti-title">${icon('gamepad')}<img src="${escapeHtml(art)}" alt=""></div>`;
  // A picture: a capture's thumbnail wide and whole, a person's round.
  if (image) {
    const shape = kind === 'capture' ? 'ti-landscape' : kind === 'discord' ? 'ti-circle' : 'ti-square';
    const src = window.appUrl ? window.appUrl(image) : image;
    return `<div class="toast-icon ti-url ${shape}"><img src="${escapeHtml(src)}" alt=""></div>`;
  }
  return `<div class="toast-icon ti-glyph">${icon(ic)}</div>`;
}

let downloadPrompt = null;

export function dismissDownloadPrompt({ quiet = false } = {}) {
  if (!downloadPrompt) return false;
  downloadPrompt.close(quiet ? 'hidden' : 'back');
  return true;
}

export function guideDownloadPrompt() {
  if (dismissDownloadPrompt()) return true;
  const card = box.querySelector('.toast-slot:not(.leaving) .toast-transfer');
  if (!card?.offsetWidth) return false;
  card.click();
  return true;
}

function downloadAction(slot, card, downloadId, timer) {
  card.addEventListener('click', () => {
    if (downloadPrompt || slot.classList.contains('leaving')) return;
    clearTimeout(timer);
    const height = card.offsetHeight;
    const go = () => {
      if (topOverlay() === ctl) ctl.close('open');
    };
    const close = () => ctl.close();
    const guard = h('div', { class: 'overlay toast-guard', onclick: close });
    const ctl = mountOverlay(guard, action => {
      if (action === 'confirm') go();
      else if (action === 'back') close();
    }, {
      closeDelay: 0,
      onClose: result => {
        downloadPrompt = null;
        unmount(slot);
        if (result === 'open') emit('open-downloads', downloadId);
        else if (result !== 'hidden') {
          sfx.back();
          emit('download-prompt-closed');
        }
      },
    });
    downloadPrompt = ctl;
    sfx.select();
    card.classList.add('expanded');
    card.append(h('button', { class: 'toast-go fx focused', text: t('Go to Downloads/Uploads'), onclick: go }));
    if (!state.settings.reduceMotion) card.animate([{ height: height + 'px' }, { height: card.offsetHeight + 'px' }], { duration: 300, easing: easing() });
  });
}

export function toast({
  title,
  body = '',
  icon: ic = 'bell',
  image = null,
  art = null,
  gameId = null,
  template = null,
  interactive = null,
  downloadId = null,
  duration = DURATIONS.default,
  sound = true,
  preview = true,
  kind = 'system',
  error = false,
  complete = false,
  duringSetup = false,
  url = null,
}) {
  if (!preview) body = '';
  art = art || gameArt(gameId);
  // Which line is the message (white) and which the grey one, and where.
  let tpl = template === 'A' || template === 'B' ? template : TEMPLATE_A.has(kind) ? 'A' : 'B';
  let msg = body;
  let sub = title;
  if (!body) {
    tpl = 'A';
    msg = title;
    sub = '';
  } else if (tpl === 'A') {
    msg = title;
    sub = body;
  }
  const msgHtml = `<div class="toast-msg">${escapeHtml(t(msg))}</div>`;
  const subHtml = sub ? `<div class="toast-sub">${escapeHtml(t(sub))}</div>` : '';
  const ps = interactive === null ? kind === 'discord' : !!interactive;
  const mark = ps && (ps5Icon('psButtonMark') || (downloadId ? '<i class="toast-ps-text">PS</i>' : `<i>${icon('gamepad')}</i>`));
  const card = h('div', {
    class: `toast tpl-${tpl}${ps ? ' interactive' : ''}${downloadId ? ' toast-transfer' : ''}`,
    style: url ? { cursor: 'pointer', pointerEvents: 'auto' } : undefined,
    onclick: url ? () => openBrowser(url) : undefined,
    html: `
      ${iconHtml({ ic, image, art, kind })}
      <div class="toast-text">${tpl === 'A' ? msgHtml + subHtml : subHtml + msgHtml}</div>
      ${ps ? `<div class="toast-ps">${mark}</div>` : ''}`,
  });
  // A picture that doesn't load: the glyph (or, for a game, its placeholder).
  const img = card.querySelector('.toast-icon img');
  if (img) {
    img.addEventListener('error', () => {
      if (img.parentElement.classList.contains('ti-title')) img.remove();
      else img.parentElement.outerHTML = iconHtml({ ic, kind });
    });
  }
  // (The first-time setup holds pop-ups back, except the ones about the setup itself.)
  // TemplateA: clamp lines / .one before measuring the slot's grow height.
  const slot = mount(card, {
    duringSetup,
    beforeMeasure:
      tpl === 'A'
        ? () => {
            const m = card.querySelector('.toast-msg');
            const lines = Math.round(m.offsetHeight / (parseFloat(getComputedStyle(m).lineHeight) || 1));
            const s = card.querySelector('.toast-sub');
            if (s) s.style.webkitLineClamp = String(Math.max(1, Math.min(2, 3 - lines)));
            else if (lines <= 1) card.classList.add('one');
          }
        : null,
  });
  // Its sound, by the PS5's rule (NPXS40011): an error's, else one for a
  // pop-up that can be opened, else the one for something to read. A
  // trophy has its own, the platinum's for the one
  // that completes the game.
  if (sound) error ? sfx.toastError() : kind === 'trophy' ? sfx.trophy(complete) : ps ? sfx.toastAction() : sfx.notify();
  // The glow round the PS button mark comes 0.3 s in (as on the PS5).
  if (ps) setTimeout(() => card.classList.add('ring'), 300);
  const timer = setTimeout(() => unmount(slot), duration);
  if (downloadId) downloadAction(slot, card, downloadId, timer);
  // Never stack too many.
  [...box.querySelectorAll('.toast-slot:not(.leaving):not(.progress)')].slice(4).forEach((s) => {
    if (!s.querySelector('.expanded')) s.remove();
  });
  return card;
}

/**
 * The controllers' batteries, shown a moment after a user is picked and Home
 * is up, as the PS5 does. This is its DeviceConnectionIndicator notification
 * (see .pad-pop for its sizes): each controller with its battery, up to 5 to
 * a line. It's a pop-up like the others (NPXS40011): in the toast stack, which
 * sits under the clock while Home's top row shows, and up for as long as
 * Settings › Notifications › Display Time says. Only for DualSense
 * controllers that report their battery; never during the first-time setup.
 */
export function padStatus() {
  const s = state.settings;
  if (s.notifPopups === false || !s.setupDone) return false;
  const pads = state.dualsense.filter((d) => typeof d.battery === 'number' || d.power === 'full');
  if (!pads.length) return false;
  const view = document.querySelector('.home-view');
  if (!view || !view.offsetWidth) return false;
  const batGlyph = (p) => ps5Icon(batteryIcon(p)) || icon('gamepad');
  const dev = (p) => `<div class="pad-pop-dev"><span><span class="pad-pop-pad">${ps5Icon('qmPad') || icon('gamepad')}</span><span class="pad-pop-bat">${batGlyph(p)}</span></span></div>`;
  const lines = [];
  for (let i = 0; i < pads.length; i += 5) lines.push(pads.slice(i, i + 5));
  const tip = pads.map((p) => (typeof p.battery === 'number' ? `${p.battery}% · ${t(powerLabel(p))}` : t(powerLabel(p)))).join('\n');
  const el = h('div', {
    // (Several lines: closer to the top and bottom. A full line: closer to the sides.)
    class: `pad-pop${lines.length > 1 ? ' multi' : ''}${lines.some((l) => l.length === 5) ? ' full' : ''}`,
    title: tip,
    html: lines.map((l) => `<div class="pad-pop-line">${l.map(dev).join('')}</div>`).join(''),
  });
  const slot = mount(el);
  sfx.notify();
  setTimeout(() => unmount(slot), DURATIONS[s.notifDuration] || DURATIONS.default);
  return true;
}

let progressSlot = null;
// "Updating library" waits for Home: never over the boot screens or its
// build-in; it comes with the controller's battery pop-up (releaseProgress).
let progressHeld = true;

/** Hide "Updating library" until releaseProgress (Switch User's boot screens). */
export function holdProgress() {
  progressHeld = true;
  if (progressSlot) {
    // (At once: not sliding out over the user select.)
    progressSlot.remove();
    progressSlot = null;
  }
}

/** Home is up: "Updating library" may show (now, if the library is still being scanned). */
export function releaseProgress() {
  progressHeld = false;
  if (state.scan && state.scan.active) renderProgress(state.scan);
}

function renderProgress(p) {
  if (progressHeld) return;
  if (!p || !p.active) {
    if (progressSlot) {
      unmount(progressSlot);
      progressSlot = null;
    }
    return;
  }
  if (!progressSlot) {
    const card = h('div', {
      class: 'toast tpl-A progress-toast',
      html: `
        <div class="toast-icon ti-glyph spin-ic">${icon('refresh')}</div>
        <div class="toast-text">
          <div class="toast-msg">${t('Updating library')}</div>
          <div class="toast-sub"></div>
          <div class="toast-bar"><i></i></div>
        </div>`,
    });
    progressSlot = mount(card, { last: true });
    progressSlot.classList.add('progress');
  }
  const card = progressSlot.firstElementChild;
  card.querySelector('.toast-sub').textContent = t(p.label || '');
  const bar = card.querySelector('.toast-bar');
  if (p.total) {
    bar.classList.remove('indeterminate');
    bar.querySelector('i').style.width = `${Math.round((p.current / p.total) * 100)}%`;
  } else {
    bar.classList.add('indeterminate');
  }
}

/**
 * Settings › Notifications decide whether a notification pops up:
 * pop-ups on/off, and per kind "always", "not while a game is running" or
 * "never". It still lands in the notification list either way. While a game
 * is in front, the pop-up appears over the game (in the overlay window).
 */
export function popupFor(n) {
  const s = state.settings;
  if (s.notifPopups === false) return null;
  const rule = s[`notif_${n.kind || 'system'}`] || 'always';
  const inGame = state.running.size > 0;
  if (rule === 'never' || (rule === 'notInGame' && inGame)) return null;
  return { ...n, duration: DURATIONS[s.notifDuration] || DURATIONS.default, preview: s.notifPreview !== false };
}

on('toast', (n) => {
  const p = popupFor(n);
  if (!p) return;
  if (p.downloadId && !p.preview) p.title = p.body;
  const launcherInFront = state.window.focused !== false && document.visibilityState === 'visible';
  if (!launcherInFront && state.running.size > 0 && state.settings.overlay !== false && api.popupInGame) {
    // (The overlay window has no library: the game's art goes along as a link.)
    api
      .popupInGame({
        title: t(p.title),
        body: p.preview ? t(p.body || '') : '',
        icon: p.icon,
        image: p.image || null,
        art: p.art || gameArt(p.gameId),
        template: p.template || null,
        interactive: p.interactive ?? null,
        downloadId: p.downloadId,
        error: !!p.error,
        complete: !!p.complete,
        duration: p.duration,
        kind: p.kind,
      })
      .catch(() => {});
    return;
  }
  toast(p);
});
on('scan', (p) => renderProgress(p));

export function initToasts() {
  if (state.scan.active) renderProgress(state.scan);
}

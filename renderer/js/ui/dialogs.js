// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Modal UI: options menus, confirmations, text entry, sliders, Steam match
// picker and the screenshot viewer.

import { h, escapeHtml, clamp } from '../util.js';
import { icon } from '../icons.js';
import { sfx } from '../sound.js';
import { api } from '../state.js';
import { mountOverlay, FocusList, playWave } from './overlay.js';
import { showRing, releaseRing } from './focusfx.js';
import { renderHints } from './glyphs.js';
import { createOSK } from './osk.js';
import { mouseActive } from '../input.js';
import { sliderHtml, setSlider, dragSlider } from './slider.js';
import { t } from '../i18n.js';
import { themePreview } from '../thememusic.js';
import { selectMenu } from './psselect.js';

/* ------------------------------------------------------------------ */
/* Options menu                                                        */
/* ------------------------------------------------------------------ */

/**
 * The PS5's options menu (measured from PS5 videos of a game's options, frame
 * by frame): the screen dims to half; the ring on what it is for (the tile)
 * grows a little and fades as it leaves (0.1 s); a panel with the drop-down's
 * grey comes in beside it (1.5rem right, 0.75rem above its top), fading in and
 * settling from a touch smaller; rows 7.2rem apart with only their names (no
 * title, icons or subtext), an arrow on the ones that lead to more choices.
 * The ring comes on the focused row 0.25 s later, from a touch larger. A
 * { section: true } entry starts a block of its own below (where the PS5 has
 * Eject Disc). A row's further choices open in a second panel to the right,
 * the ticked (or first) one level with that row, a wave of light crossing it;
 * the first panel greys out, its row's ring leaving as the tile's did. Back
 * returns to the first panel.
 *
 * items: [{ label, value?, run?, submenu?, load?, disabled?, checked? } | { section: true }]
 * load: what a submenu's choices need first (async); run gets it, and must open them at once.
 * anchor: DOMRect | Element | null (null = centred); wide: the game menu's width.
 * Resolves with the chosen item (after running item.run) or null.
 */
let openingParent = null; // the menu whose submenu row is being opened (its run() makes the next menu)

const rem = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;

export function optionsMenu({ items: all, anchor = null, index = 0, side = 'right', wide = false, look = '', title = '', at = null }) {
  const items = all.filter((it) => !it.section);
  // From a settings row: the PS5's drop-down beside it, as every other choice there.
  if (anchor instanceof Element && anchor.classList.contains('set-item') && anchor.isConnected && !items.some((it) => it.submenu)) return selectMenu({ anchor, items, index });
  const parent = openingParent && !openingParent.closed ? openingParent : null;
  openingParent = null;
  if (parent) parent.child = { back: false };
  return new Promise((resolve) => {
    const checks = items.some((it) => it.checked);
    const lists = [h('div', { class: 'pom-list' })];
    const els = [];
    for (const it of all) {
      if (it.section) {
        lists.push(h('div', { class: 'pom-list' }));
        continue;
      }
      const i = els.length;
      const el = h('button', {
        class: `pom-item fx fx-in${it.disabled ? ' disabled' : ''}`,
        html: `${checks ? `<span class="pom-check">${it.checked ? icon('check') : ''}</span>` : ''}${look === 'profile' ? `<span class="pom-ic">${it.icon ? icon(it.icon) : ''}</span>` : ''}<span class="pom-label">${escapeHtml(t(it.label))}</span>${it.submenu ? `<span class="pom-chev">${icon('chevronRight')}</span>` : ''}`,
        onmouseenter: () => mouseActive() && !it.disabled && !busy && nav.set(i),
        onclick: (e) => {
          e.stopPropagation();
          if (!it.disabled && !busy) {
            nav.set(i, { silent: true });
            choose(i);
          }
        },
      });
      els.push(el);
      lists[lists.length - 1].append(el);
    }
    const list = lists[0];
    const panels = lists.filter((l) => l.childElementCount).map((l) => h('div', { class: 'pom-panel' }, l));
    if (look === 'profile' && title && panels[0]) panels[0].prepend(h('div', { class: 'pom-head', text: t(title) }));
    const box = h('div', { class: `pom-box${parent ? ' pom-sub' : ''}${checks ? ' has-checks' : ''}${wide ? ' wide' : ''}${look ? ` pom-${look}` : ''}` }, ...panels);
    const dim = parent ? null : h('div', { class: 'psel-dim' });
    const root = h('div', { class: `overlay psel-overlay pom-overlay${parent ? ' pom-child' : ''}${look ? ` is-${look}` : ''}` }, dim, box);
    const me = { closed: false, closeAll: () => closeAll(), panel: box };
    let busy = false;

    const firstEnabled = items.findIndex((it) => !it.disabled);
    const nav = new FocusList(els, {
      index: items[index] && !items[index].disabled ? index : Math.max(0, firstEnabled),
      onChange: (el) => show(el),
    });
    root.addEventListener('click', (e) => {
      if (e.target !== root && e.target !== dim) return;
      sfx.optionsClose(!!parent);
      if (parent) close(null);
      else closeAll(null);
    });

    // What it is for loses its ring (it grows a little and fades as it leaves).
    const src = !parent && anchor instanceof Element ? anchor : null;
    if (src) src.classList.add('menu-src');
    let readyTimer = 0;
    let ringTimer = 0;
    const ctl = mountOverlay(
      root,
      (action) => {
        if (busy) return true;
        if (action === 'up' || action === 'down') {
          if (nav.move(action === 'up' ? -1 : 1)) sfx.move();
          else sfx.bump();
        } else if (action === 'confirm' || (action === 'right' && items[nav.index] && items[nav.index].submenu)) choose(nav.index);
        else if (action === 'back' || action === 'options' || (action === 'left' && parent)) {
          sfx.optionsClose(!!parent);
          close(null);
        } else if (action === 'left' || action === 'right') sfx.bump();
        return true;
      },
      // (The profile menu's frame takes 0.3 s to fade out, as the PS5's.)
      {
        closeDelay: look === 'profile' ? 310 : 110,
        onClose: () => {
          clearTimeout(readyTimer);
          clearTimeout(ringTimer);
          if (src) {
            src.classList.remove('menu-src');
            showRing(src);
          }
          if (!me.closed) {
            me.closed = true;
            resolve(null);
          }
        },
      }
    );
    // Where it goes (it is in the page already, so it can be measured).
    const u = rem();
    const m = 3 * u;
    const pw = box.offsetWidth;
    const full = box.offsetHeight;
    const ph = Math.min(full, innerHeight - 2 * m);
    if (ph < full && lists.length === 1) list.style.maxHeight = `${ph}px`;
    let x;
    let y;
    if (at) {
      // A place of its own (the profile menu: under the avatar, where the PS5 puts it).
      x = at.right - pw;
      y = at.top;
    } else if (parent) {
      // Beside the first panel, the ticked (or first) choice level with the row it came from.
      const pr = parent.panel.getBoundingClientRect();
      const row = parent.panel.querySelector('.active') || parent.panel;
      const rr = row.getBoundingClientRect();
      const cur = nav.current;
      const br = box.getBoundingClientRect();
      x = pr.right + 1 * u;
      if (x + pw > innerWidth - m) x = pr.left - pw - 1 * u;
      y = rr.top + rr.height / 2 - (cur ? cur.getBoundingClientRect().top - br.top + cur.offsetHeight / 2 : rr.height / 2);
    } else {
      const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : anchor;
      if (!rect) {
        x = (innerWidth - pw) / 2;
        y = (innerHeight - ph) / 2;
      } else if (side === 'above') {
        x = rect.left + rect.width / 2 - pw / 2;
        y = rect.top - ph - 1.6 * u;
      } else if (side === 'below-right') {
        x = rect.right - pw;
        y = rect.bottom + u;
        if (y + ph > innerHeight - m) y = rect.top - ph - u;
      } else {
        x = rect.right + 1.5 * u;
        if (x + pw > innerWidth - m) x = rect.left - pw - 1.5 * u;
        y = rect.top - 0.75 * u;
      }
    }
    const bx = clamp(x, m, innerWidth - pw - m);
    const by = clamp(y, m, innerHeight - ph - m);
    box.style.left = `${bx}px`;
    box.style.top = `${by}px`;
    // The profile menu grows from (and shrinks to) 0.97 about the avatar that
    // opened it, as the PS5's modal scenes do about the pressed widget.
    if (look === 'profile' && src) {
      const r = src.getBoundingClientRect();
      box.style.transformOrigin = `${r.left + r.width / 2 - bx}px ${r.top + r.height / 2 - by}px`;
    }
    // Choices beside a row: a wave of light crosses the focused one as they come in.
    if (parent) requestAnimationFrame(() => !me.closed && nav.current && playWave(nav.current, 0));
    // The ring on the focused choice comes on once the panel is in, from a touch larger.
    readyTimer = setTimeout(() => {
      if (me.closed) return;
      root.classList.add('ready', 'ring-in');
      ringTimer = setTimeout(() => root.classList.remove('ring-in'), 320);
    }, parent || look === 'profile' ? 170 : 250);
    sfx.optionsOpen(!!parent);

    function show(el) {
      const l = el.parentElement;
      const a = el.offsetTop;
      const b = a + el.offsetHeight;
      if (a < l.scrollTop) l.scrollTop = a;
      else if (b > l.scrollTop + l.clientHeight) l.scrollTop = b - l.clientHeight;
    }
    function close(v) {
      if (me.closed) return;
      me.closed = true;
      if (parent && v === null) parent.child.back = true;
      root.classList.remove('ready');
      ctl.close();
      resolve(v);
    }
    // Choosing an action closes every panel, so what it opens comes up on its own.
    function closeAll(v) {
      if (parent) parent.closeAll();
      if (me.closed) return;
      me.closed = true;
      root.classList.remove('ready');
      ctl.close();
      if (v !== undefined) resolve(v);
    }
    async function choose(i) {
      const it = items[i];
      if (!it || it.disabled || me.closed) return;
      sfx.select();
      if (it.submenu) {
        // Stays open, greyed, while its choices are made beside it; the row's ring leaves.
        busy = true;
        const el = els[i];
        el.classList.add('active');
        box.classList.add('open-sub');
        me.child = null;
        try {
          const loaded = it.load ? await it.load() : undefined;
          if (me.closed) return;
          openingParent = me;
          const run = it.run ? it.run(loaded) : null;
          openingParent = null;
          // It opened something else than choices beside it (a dialog): this menu goes.
          if (!me.child) closeAll();
          await run;
        } finally {
          openingParent = null;
          busy = false;
          el.classList.remove('active');
          showRing(el);
          box.classList.remove('open-sub');
        }
        if (!me.closed && me.child && me.child.back) return; // back from its choices: this panel again
        closeAll();
        resolve(it);
        return;
      }
      releaseRing(els[i]);
      closeAll();
      try {
        if (it.run) await it.run();
      } finally {
        resolve(it);
      }
    }
  });
}

/* ------------------------------------------------------------------ */
/* Sort / filter panel (PS5 library and media gallery)                 */
/* ------------------------------------------------------------------ */

/**
 * The panel that opens beside the round sort button, as the PS5's (measured
 * from a PS5 video of the Game Library's): the screen dims (no blur), a flat
 * panel 1rem right of the button with "Sort by  Most Recent", a line,
 * "Filters", filter rows and a "Reset Filters" pill. It stays open while
 * choices are made: each row's choices open beside it (optionsMenu or
 * checkMenu, level with the row), the panel greying out meanwhile. Back closes.
 * rows(): [{ type: 'value', label, value?: () => string, run(el, close) },
 *          { type: 'divider' }, { type: 'header', label },
 *          { type: 'button', label, disabled?: () => bool, run() }]
 */
export function filterPanel({ anchor = null, rows }) {
  return new Promise((resolve) => {
    const list = h('div', { class: 'fp-list' });
    const panel = h('div', { class: 'fp-panel' }, list);
    const dim = h('div', { class: 'psel-dim fp-dim' });
    const root = h('div', { class: 'overlay psel-overlay fp-overlay' }, dim, panel);
    // What the choices beside it attach to (see optionsMenu): it stays open after a choice.
    const host = { closed: false, closeAll: () => {}, panel, child: null };
    let defs = [];
    let nav = new FocusList([]);
    let busy = false;

    function render(keep = 0) {
      defs = rows().filter(Boolean);
      const els = [];
      list.replaceChildren(
        ...defs.map((r) => {
          if (r.type === 'divider') return h('i', { class: 'fp-divider' });
          if (r.type === 'header') return h('div', { class: 'fp-header', text: t(r.label) });
          const disabled = !!(r.disabled && r.disabled());
          const value = r.value ? t(r.value() || '') : '';
          const el =
            r.type === 'button'
              ? h('button', { class: `fp-btn fx${disabled ? ' disabled' : ''}`, text: t(r.label) })
              : h(
                  'button',
                  { class: `fp-row fx fx-in${value ? ' has-value' : ''}` },
                  h('span', { class: 'fp-label', text: t(r.label) }),
                  h('span', { class: 'fp-value', text: value })
                );
          const i = els.length;
          el._def = r;
          el.addEventListener('mouseenter', () => mouseActive() && !busy && !el.classList.contains('disabled') && nav.set(i));
          el.addEventListener('click', (e) => {
            e.stopPropagation();
            if (busy) return;
            nav.set(i, { silent: true });
            choose();
          });
          els.push(el);
          return el;
        })
      );
      nav = new FocusList(els, { index: Math.min(keep, els.length - 1) });
      if (nav.current && nav.current.classList.contains('disabled')) nav.move(-1) || nav.move(1);
    }

    async function choose() {
      const el = nav.current;
      if (!el || busy) return;
      if (el.classList.contains('disabled')) return sfx.bump();
      busy = true;
      sfx.select();
      const value = el._def.type === 'value';
      if (value) {
        // Its choices come in beside the panel; the panel greys out meanwhile.
        el.classList.add('active');
        panel.classList.add('open-sub');
        openingParent = host;
      }
      try {
        const run = el._def.run(el, close);
        openingParent = null;
        await run;
      } finally {
        openingParent = null;
        busy = false;
        el.classList.remove('active');
        showRing(el);
        panel.classList.remove('open-sub');
      }
      if (!ctl.closed) {
        render(nav.index);
        nav.refocus();
      }
    }

    render();
    root.addEventListener('click', (e) => {
      if (e.target === root || e.target === dim) {
        sfx.back();
        close();
      }
    });

    const src = anchor instanceof Element ? anchor : null;
    if (src) src.classList.add('menu-src');
    let readyTimer = 0;
    const ctl = mountOverlay(
      root,
      (action) => {
        if (busy) return true;
        if (action === 'up' || action === 'down') nav.move(action === 'up' ? -1 : 1) ? sfx.move() : sfx.bump();
        else if (action === 'confirm' || action === 'right') choose();
        else if (action === 'back' || action === 'options' || action === 'left') {
          sfx.back();
          close();
        }
        return true;
      },
      {
        closeDelay: 110,
        onClose: () => {
          clearTimeout(readyTimer);
          if (src) {
            src.classList.remove('menu-src');
            showRing(src);
          }
          if (!host.closed) {
            host.closed = true;
            resolve();
          }
        },
      }
    );
    // 1rem right of the button, 0.9rem above its top (measured).
    const u = rem();
    const m = 3 * u;
    const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : anchor;
    const pw = panel.offsetWidth;
    const ph = panel.offsetHeight;
    const x = rect ? rect.right + 1 * u : (innerWidth - pw) / 2;
    const y = rect ? rect.top - 0.9 * u : (innerHeight - ph) / 2;
    panel.style.left = `${clamp(x, m, innerWidth - pw - m)}px`;
    panel.style.top = `${clamp(y, m, innerHeight - ph - m)}px`;
    readyTimer = setTimeout(() => !host.closed && root.classList.add('ready'), 170);
    sfx.open();

    function close() {
      if (host.closed) return;
      host.closed = true;
      root.classList.remove('ready');
      ctl.close();
      resolve();
    }
  });
}

/**
 * Tick boxes beside the filter panel (Video Clips, Screenshots), level with
 * the row they're for. Confirm ticks or unticks; onChange(items) runs after
 * each change; Back closes.
 */
export function checkMenu({ items, anchor = null, onChange }) {
  const parent = openingParent && !openingParent.closed ? openingParent : null;
  openingParent = null;
  if (parent) parent.child = { back: false };
  return new Promise((resolve) => {
    const els = items.map((it, i) =>
      h(
        'button',
        {
          class: `cm-item fx fx-in${it.checked ? ' on' : ''}`,
          onmouseenter: () => mouseActive() && nav.set(i),
          onclick: (e) => {
            e.stopPropagation();
            nav.set(i, { silent: true });
            toggle();
          },
        },
        h('span', { class: 'cm-box', html: icon('check') }),
        h('span', { class: 'cm-label', text: t(it.label) })
      )
    );
    const list = h('div', { class: 'pom-list' }, ...els);
    const panel = h('div', { class: 'pom-box pom-sub cm-panel' }, h('div', { class: 'pom-panel' }, list));
    const dim = parent ? null : h('div', { class: 'psel-dim' });
    const root = h('div', { class: `overlay psel-overlay pom-overlay${parent ? ' pom-child' : ''}` }, dim, panel);
    const nav = new FocusList(els);
    root.addEventListener('click', (e) => {
      if (e.target === root || e.target === dim) {
        sfx.back();
        close();
      }
    });
    function toggle() {
      const it = items[nav.index];
      it.checked = !it.checked;
      nav.current.classList.toggle('on', it.checked);
      sfx.check(it.checked);
      onChange && onChange(items);
    }
    let closed = false;
    let readyTimer = 0;
    const ctl = mountOverlay(
      root,
      (action) => {
        if (action === 'up' || action === 'down') nav.move(action === 'up' ? -1 : 1) ? sfx.move() : sfx.bump();
        else if (action === 'confirm') toggle();
        else if (action === 'back' || action === 'left' || action === 'options') {
          sfx.back();
          close();
        }
        return true;
      },
      {
        closeDelay: 110,
        onClose: () => {
          clearTimeout(readyTimer);
          if (!closed) {
            closed = true;
            if (parent) parent.child.back = true;
            resolve(items);
          }
        },
      }
    );
    const u = rem();
    const m = 3 * u;
    const pw = panel.offsetWidth;
    const ph = panel.offsetHeight;
    let x;
    let y;
    if (parent) {
      const pr = parent.panel.getBoundingClientRect();
      const row = parent.panel.querySelector('.active') || parent.panel;
      const rr = row.getBoundingClientRect();
      x = pr.right + 1 * u;
      y = rr.top + rr.height / 2 - (nav.current ? nav.current.offsetTop + nav.current.offsetHeight / 2 : rr.height / 2);
    } else {
      const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : anchor;
      x = rect ? rect.right + 1 * u : (innerWidth - pw) / 2;
      y = rect ? rect.top : (innerHeight - ph) / 2;
    }
    panel.style.left = `${clamp(x, m, innerWidth - pw - m)}px`;
    panel.style.top = `${clamp(y, m, innerHeight - ph - m)}px`;
    readyTimer = setTimeout(() => !closed && root.classList.add('ready'), 120);
    sfx.open();
    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(readyTimer);
      if (parent) parent.child.back = true;
      ctl.close();
      resolve(items);
    }
  });
}

/* ------------------------------------------------------------------ */
/* Confirm                                                             */
/* ------------------------------------------------------------------ */

// quietYes: no sound for the positive button (what it does plays its own, e.g. logging out).
export function confirmDialog({ title, message = '', confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false, quietYes = false }) {
  return new Promise((resolve) => {
    const btns = [h('button', { class: `dlg-btn fx${danger ? ' danger' : ''}`, text: t(confirmLabel) }), h('button', { class: 'dlg-btn fx', text: t(cancelLabel) })];
    const root = h(
      'div',
      { class: 'overlay dialog-overlay' },
      h('div', { class: 'dialog' }, h('div', { class: 'dlg-title', text: t(title) }), message ? h('div', { class: 'dlg-msg', html: escapeHtml(t(message)).replace(/\n/g, '<br>') }) : null, h('div', { class: 'dlg-btns' }, ...btns))
    );
    const nav = new FocusList(btns, { index: danger ? 1 : 0 });
    btns.forEach((b, i) => {
      b.addEventListener('mouseenter', () => mouseActive() && nav.set(i));
      b.addEventListener('click', () => done(i === 0));
    });
    let resolved = false;
    const ctl = mountOverlay(
      root,
      (action) => {
        if (action === 'left' || action === 'right') {
          if (nav.move(action === 'left' ? -1 : 1)) sfx.move();
          return true;
        }
        if (action === 'confirm') {
          done(nav.index === 0);
          return true;
        }
        if (action === 'back') {
          done(false, true);
          return true;
        }
        return true;
      },
      {
        dimApp: true,
        onClose: () => {
          if (!resolved) {
            resolved = true;
            resolve(false);
          }
        },
      }
    );
    sfx.open();
    // The PS5's dialog sounds: the positive button, the negative one, or ○ (cancel).
    function done(v, back = false) {
      if (resolved) return;
      resolved = true;
      if (back) sfx.back();
      else if (!v) sfx.no();
      else if (!quietYes) sfx.yes();
      ctl.close();
      resolve(v);
    }
  });
}

/* ------------------------------------------------------------------ */
/* Text entry                                                          */
/* ------------------------------------------------------------------ */

/** What the user was on when a keyboard was asked for: the focused element of the screen in front. */
function focusAnchor() {
  const layers = [...document.querySelectorAll('#overlays > .overlay:not(.closing)')];
  const scope = layers[layers.length - 1] || document.querySelector('.view.active') || document;
  const visible = [...scope.querySelectorAll('.focused')].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  return visible[visible.length - 1] || null;
}

/**
 * Where a floating keyboard goes, as on the PS5: just below what it's for, or
 * just above it when there's no room below, lined up with its left edge; with
 * no room either way, beside it; kept on screen. Nothing to go by: bottom centre.
 */
function placeKeyboard(win, anchor) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const rem = vw / 192;
  const w = win.offsetWidth;
  const hgt = win.offsetHeight;
  const m = 4 * rem;
  const gap = 1.6 * rem;
  // An element, or where something is on screen ({ left, top, width, height, right, bottom }).
  const r = anchor instanceof Element ? (anchor.isConnected ? anchor.getBoundingClientRect() : null) : anchor || null;
  let x = (vw - w) / 2;
  let y = vh - m - hgt;
  if (r && r.width) {
    x = r.left;
    if (r.bottom + gap + hgt <= vh - m) y = r.bottom + gap;
    else if (r.top - gap - hgt >= m) y = r.top - gap - hgt;
    else {
      // Taller than the room above or below: beside it if it fits, else over its lower part.
      y = Math.max(m, Math.min(vh - m - hgt, r.top + r.height / 2 - hgt / 2));
      if (r.right + gap + w <= vw - m) x = r.right + gap;
      else if (r.left - gap - w >= m) x = r.left - gap - w;
      else y = vh - m - hgt;
    }
  }
  win.style.left = `${Math.round(clamp(x, m, vw - m - w))}px`;
  win.style.top = `${Math.round(clamp(y, m, vh - m - hgt))}px`;
}

/**
 * Text entry: the PS5's floating keyboard, a window with the text field on top,
 * placed next to what was selected (or `anchor`: an element or a screen rectangle).
 */
export function textDialog({ title, value = '', placeholder = '', secret = false, okLabel = 'Done', capitalize = false, anchor = undefined }) {
  return new Promise((resolve) => {
    const from = anchor === undefined ? focusAnchor() : anchor;
    const input = h('input', { class: 'okb-input', type: secret ? 'password' : 'text', placeholder: t(placeholder || ''), spellcheck: 'false', autocomplete: 'off' });
    input.value = value;
    const osk = createOSK({ input, onDone: () => done(input.value), doneLabel: okLabel === 'OK' ? 'Done' : okLabel, capitalize });
    input.addEventListener('input', () => osk.typed());
    const win = h('div', { class: 'okb' }, h('label', { class: 'okb-field' }, title ? h('span', { class: 'okb-title', text: t(title) }) : null, input), osk.el);
    const root = h('div', { class: 'overlay okb-overlay' }, win);
    // A click beside the keyboard puts it away, as Back does.
    root.addEventListener('mousedown', (e) => {
      if (e.target !== root) return;
      e.preventDefault();
      cancel();
    });
    let closed = false;
    const ctl = mountOverlay(
      root,
      (action, meta) => {
        if (meta && meta.source === 'keyboard' && action === 'confirm') {
          done(input.value);
          return true;
        }
        if (action === 'back') {
          cancel();
          return true;
        }
        if (!osk.handle(action) && ['up', 'down', 'left', 'right'].includes(action)) sfx.bump();
        return true;
      },
      {
        closeDelay: 200,
        onClose: () => {
          if (!closed) {
            closed = true;
            resolve(null);
          }
        },
      }
    );
    placeKeyboard(win, from);
    sfx.kbOpen();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    function cancel() {
      if (closed) return;
      closed = true;
      sfx.back();
      ctl.close();
      resolve(null);
    }
    function done(v) {
      if (closed) return;
      closed = true;
      sfx.select();
      ctl.close();
      resolve(v);
    }
  });
}

/* ------------------------------------------------------------------ */
/* Slider                                                              */
/* ------------------------------------------------------------------ */

export function sliderDialog({ title, value, min = 0, max = 100, step = 5, unit = '%', onChange }) {
  return new Promise((resolve) => {
    let v = value;
    const num = h('div', { class: 'slider-val' });
    const track = h('div', { class: 'slider-wrap', html: sliderHtml(0) });
    const hints = h('div', { class: 'dlg-hints' });
    renderHints(hints, [['adjust', 'Adjust'], ['confirm', 'OK'], ['back', 'Cancel']]);
    const root = h('div', { class: 'overlay dialog-overlay' }, h('div', { class: 'dialog slider-dialog' }, h('div', { class: 'dlg-title', text: t(title) }), num, track, hints));
    const render = () => {
      setSlider(track, ((v - min) / (max - min)) * 100);
      num.textContent = `${v}${unit}`;
    };
    render();
    const set = (nv, quiet) => {
      nv = clamp(Math.round(nv / step) * step, min, max);
      if (nv === v) return quiet ? null : sfx.bump();
      sfx.slider(nv > v);
      v = nv;
      render();
      onChange && onChange(v);
    };
    dragSlider(track.firstElementChild, (p) => set(min + (p / 100) * (max - min), true));
    let resolved = false;
    const finish = (val) => {
      if (resolved) return;
      resolved = true;
      ctl.close();
      resolve(val);
    };
    const ctl = mountOverlay(
      root,
      (action) => {
        if (action === 'left' || action === 'down') set(v - step);
        else if (action === 'right' || action === 'up') set(v + step);
        else if (action === 'confirm') {
          sfx.select();
          finish(v);
        } else if (action === 'back') {
          sfx.back();
          finish(null);
        }
        return true;
      },
      {
        dimApp: true,
        onClose: () => {
          if (!resolved) {
            resolved = true;
            resolve(null);
          }
        },
      }
    );
    sfx.open();
  });
}

/* ------------------------------------------------------------------ */
/* Steam match picker                                                  */
/* ------------------------------------------------------------------ */

export function matchDialog(game) {
  return new Promise((resolve) => {
    let term = game.name;
    const listEl = h('div', { class: 'match-list' });
    const termEl = h('div', { class: 'match-term' });
    const root = h(
      'div',
      { class: 'overlay dialog-overlay' },
      h(
        'div',
        { class: 'dialog match-dialog' },
        h('div', { class: 'dlg-title', text: t('Find on Steam') }),
        h('div', { class: 'dlg-msg', text: t('Pick the store entry that matches this game. Its artwork and details will be used.') }),
        termEl,
        listEl
      )
    );
    let nav = new FocusList([]);
    let results = [];
    let gen = 0;
    let resolved = false;
    const finish = (val) => {
      if (resolved) return;
      resolved = true;
      gen++;
      ctl.close();
      resolve(val);
    };

    async function search() {
      const my = ++gen;
      termEl.innerHTML = `${icon('search')}<span>${escapeHtml(term)}</span>`;
      listEl.innerHTML = '<div class="match-loading"><div class="spinner"></div></div>';
      try {
        results = (await api.searchSteam(term)) || [];
      } catch {
        results = [];
      }
      if (my !== gen || ctl.closed) return;
      const rows = [
        { kind: 'search', label: 'Search for a different name…', icon: 'search' },
        ...results.map((r) => ({ kind: 'result', ...r })),
        { kind: 'none', label: 'No match — use generated artwork', icon: 'close' },
      ];
      listEl.innerHTML = '';
      const els = rows.map((r, i) => {
        const el = h('button', {
          class: `match-row fx fx-in ${r.kind}`,
          html:
            r.kind === 'result'
              ? `<img src="${r.image || ''}" alt=""><span class="mr-name">${escapeHtml(r.name)}</span><span class="mr-id">${r.appid}</span>${String(r.appid) === String(game.steamAppId) ? `<span class="mr-cur">${icon('check')}</span>` : ''}`
              : `<span class="mr-ic">${icon(r.icon)}</span><span class="mr-name">${escapeHtml(t(r.label))}</span>`,
          onmouseenter: () => mouseActive() && nav.set(i),
          onclick: () => pick(i),
        });
        el._row = r;
        return el;
      });
      listEl.append(...els);
      if (!results.length) listEl.insertBefore(h('div', { class: 'match-empty', text: t('No results on Steam.') }), els[els.length - 1]);
      nav = new FocusList(els, { index: results.length ? 1 : 0, onChange: (el) => el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) });
    }

    async function pick(i) {
      const r = nav.els[i]?._row;
      if (!r) return;
      sfx.select();
      if (r.kind === 'search') {
        const t = await textDialog({ title: 'Search Steam', value: term });
        if (t && t.trim() && !ctl.closed) {
          term = t.trim();
          search();
        }
        return;
      }
      finish(r.kind === 'result' ? r.appid : 'none');
    }

    const ctl = mountOverlay(
      root,
      (action) => {
        if (action === 'up' || action === 'down') {
          nav.move(action === 'up' ? -1 : 1) ? sfx.move() : sfx.bump();
        } else if (action === 'confirm') pick(nav.index);
        else if (action === 'back') {
          sfx.back();
          finish(null);
        }
        return true;
      },
      {
        dimApp: true,
        onClose: () => {
          gen++;
          if (!resolved) {
            resolved = true;
            resolve(null);
          }
        },
      }
    );
    sfx.open();
    search();
  });
}

/* ------------------------------------------------------------------ */
/* Theme music track picker                                            */
/* ------------------------------------------------------------------ */

const duration = (s) => (s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '');

/** Options › Theme Music › Choose from YouTube: videos for the game; the focused one plays. */
export function themeTrackDialog(game) {
  return new Promise((resolve) => {
    let term = game.name;
    let isGame = true; // the game's name (searched as "<name> theme music") until another is typed
    let gen = 0;
    const listEl = h('div', { class: 'match-list' });
    const termEl = h('div', { class: 'match-term' });
    const root = h(
      'div',
      { class: 'overlay dialog-overlay' },
      h(
        'div',
        { class: 'dialog match-dialog theme-dialog' },
        h('div', { class: 'dlg-title', text: t('Choose Theme Music') }),
        h('div', { class: 'dlg-msg', text: t('Videos found on YouTube. The selected one plays (the first time, it takes a few seconds to download).') }),
        termEl,
        listEl
      )
    );
    let nav = new FocusList([]);
    let previewTimer = null;
    const cur = game.themeMusic && game.themeMusic.mode === 'track' ? `yt:${game.themeMusic.id}` : null;

    // Play the focused video (after a moment, so scrolling through doesn't download each one).
    const focusRow = (el) => {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      clearTimeout(previewTimer);
      const r = el._row;
      previewTimer = setTimeout(() => themePreview(r.kind === 'track' ? r : null), 500);
    };

    async function search() {
      const my = ++gen;
      termEl.innerHTML = `${icon('search')}<span>${escapeHtml(isGame ? `${term} theme music` : term)}</span>`;
      listEl.innerHTML = '<div class="match-loading"><div class="spinner"></div></div>';
      let tracks = [];
      let error = '';
      try {
        tracks = await api.themeCandidates(term, isGame);
      } catch (err) {
        error = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      }
      if (my !== gen || ctl.closed) return;
      const rows = [{ kind: 'search', label: 'Search for a different name…', icon: 'search' }, ...tracks.map((x) => ({ kind: 'track', ...x }))];
      const els = rows.map((r, i) => {
        const el = h('button', {
          class: `match-row fx fx-in ${r.kind}`,
          html:
            r.kind === 'track'
              ? `<span class="mr-ic">${icon('music')}</span><span class="mr-name">${escapeHtml(r.title)}<span class="mr-sub">${escapeHtml([r.channel, duration(r.duration)].filter(Boolean).join(' · '))}</span></span>${r.key === cur ? `<span class="mr-cur">${icon('check')}</span>` : ''}`
              : `<span class="mr-ic">${icon(r.icon)}</span><span class="mr-name">${escapeHtml(t(r.label))}</span>`,
          onmouseenter: () => mouseActive() && nav.set(i),
          onclick: () => pick(i),
        });
        el._row = r;
        return el;
      });
      listEl.replaceChildren(...els);
      if (!tracks.length) listEl.append(h('div', { class: 'match-empty', text: error || t('Nothing found. Try another name.') }));
      const at = Math.max(1, rows.findIndex((r) => r.key && r.key === cur));
      nav = new FocusList(els, { index: tracks.length ? at : 0, onChange: focusRow });
      if (nav.current) focusRow(nav.current);
    }

    let resolved = false;
    function close(value) {
      if (resolved) return;
      resolved = true;
      gen++;
      clearTimeout(previewTimer);
      themePreview(null);
      ctl.close();
      resolve(value);
    }

    async function pick(i) {
      const r = nav.els[i]?._row;
      if (!r) return;
      sfx.select();
      if (r.kind === 'search') {
        const v = await textDialog({ title: 'Search YouTube', value: isGame ? `${term} theme music` : term });
        if (v && v.trim() && !ctl.closed) {
          term = v.trim();
          isGame = false;
          search();
        }
        return;
      }
      close(r);
    }

    const ctl = mountOverlay(
      root,
      (action) => {
        if (action === 'up' || action === 'down') {
          nav.move(action === 'up' ? -1 : 1) ? sfx.move() : sfx.bump();
        } else if (action === 'confirm') pick(nav.index);
        else if (action === 'back') {
          sfx.back();
          close(null);
        }
        return true;
      },
      {
        dimApp: true,
        onClose: () => {
          gen++;
          clearTimeout(previewTimer);
          themePreview(null);
          if (!resolved) {
            resolved = true;
            resolve(null);
          }
        },
      }
    );
    sfx.open();
    search();
  });
}

/* ------------------------------------------------------------------ */
/* Screenshot viewer                                                   */
/* ------------------------------------------------------------------ */

const loadedShots = new Set();

export function preloadShot(url) {
  if (!url || loadedShots.has(url)) return;
  const loader = new Image();
  loader.onload = () => loadedShots.add(url);
  loader.src = url;
}

export function screenshotViewer(shots, index = 0) {
  let i = index;
  let seq = 0;
  let spinTimer = 0;
  const img = h('img', { class: 'viewer-img', alt: '' });
  const spin = h('div', { class: 'viewer-spin' });
  const counter = h('div', { class: 'viewer-count' });
  const hints = h('div', { class: 'viewer-hints' });
  renderHints(hints, [['back', 'Close']]);
  const root = h('div', { class: 'overlay viewer-overlay' }, img, spin, counter, hints, h('button', { class: 'viewer-nav prev', html: icon('chevronLeft'), onclick: () => go(-1) }), h('button', { class: 'viewer-nav next', html: icon('chevronRight'), onclick: () => go(1) }));
  const show = () => {
    const id = ++seq;
    const item = shots[i] || {};
    const fullUrl = item.full || item.thumb || '';
    const thumbUrl = item.thumb || fullUrl;
    clearTimeout(spinTimer);
    spin.classList.remove('on');
    counter.textContent = `${i + 1} / ${shots.length}`;

    if (loadedShots.has(fullUrl)) {
      img.src = fullUrl;
      img.classList.add('in');
    } else {
      // Show already-cached thumbnail immediately (0ms), then upgrade cleanly to full-res.
      if (thumbUrl) {
        img.src = thumbUrl;
        img.classList.add('in');
      } else {
        img.classList.remove('in');
      }
      if (fullUrl && fullUrl !== thumbUrl) {
        spinTimer = setTimeout(() => { if (id === seq) spin.classList.add('on'); }, 150);
        const loader = new Image();
        loader.onload = () => {
          loadedShots.add(fullUrl);
          if (id !== seq) return;
          clearTimeout(spinTimer);
          spin.classList.remove('on');
          img.src = fullUrl;
          img.classList.add('in');
        };
        loader.onerror = () => {
          if (id !== seq) return;
          clearTimeout(spinTimer);
          spin.classList.remove('on');
        };
        loader.src = fullUrl;
      }
    }
    if (shots[i + 1]?.full) preloadShot(shots[i + 1].full);
    if (shots[i - 1]?.full) preloadShot(shots[i - 1].full);
  };
  const go = (d) => {
    const n = i + d;
    if (n < 0 || n >= shots.length) return sfx.bump();
    i = n;
    sfx.move();
    show();
  };
  show();
  const ctl = mountOverlay(root, (action) => {
    if (action === 'left') go(-1);
    else if (action === 'right') go(1);
    else if (action === 'back' || action === 'confirm') {
      sfx.back();
      ctl.close();
    }
    return true;
  }, { onClose: () => clearTimeout(spinTimer) });
  root.addEventListener('click', (e) => {
    if (e.target === root || e.target === img) ctl.close();
  });
  sfx.open();
}

/* ------------------------------------------------------------------ */
/* Info                                                                */
/* ------------------------------------------------------------------ */

export function infoDialog({ title, html }) {
  return new Promise((resolve) => {
    const body = h('div', { class: 'info-body', html });
    const hints = h('div', { class: 'dlg-hints' });
    renderHints(hints, [['back', 'Close']]);
    const root = h('div', { class: 'overlay dialog-overlay' }, h('div', { class: 'dialog info-dialog' }, h('div', { class: 'dlg-title', text: t(title) }), body, hints));
    let resolved = false;
    const done = () => {
      if (resolved) return;
      resolved = true;
      ctl.close();
      resolve();
    };
    const ctl = mountOverlay(
      root,
      (action) => {
        if (action === 'up' || action === 'down') {
          body.scrollBy({ top: action === 'up' ? -120 : 120, behavior: 'smooth' });
        } else if (action === 'back' || action === 'confirm') {
          // ✕ is its OK (the PS5's neutral button); ○ cancels.
          action === 'confirm' ? sfx.neutral() : sfx.back();
          done();
        }
        return true;
      },
      {
        dimApp: true,
        onClose: () => {
          if (!resolved) {
            resolved = true;
            resolve();
          }
        },
      }
    );
    root.addEventListener('click', (e) => {
      if (e.target === root) done();
    });
    sfx.open();
  });
}

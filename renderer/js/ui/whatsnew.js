// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// What's New: the version's notes (patchnotes.js) full screen over the boot
// stage's particles and light, after the cold boot of the first start after
// an update (views/boot.js, app.js). The sections down the left as the PS5's
// Settings rows, the focused one's changes on the right as cards on the PS5's
// light panel, coming in one after another with the PS5's Blast curve. ✕
// carries on to the user select.

import { h, sleep } from '../util.js';
import { sfx, unlockAudio } from '../sound.js';
import { glyph } from './glyphs.js';
import { icon } from '../icons.js';
import { mouseActive, rightStick } from '../input.js';
import { FocusList, mountOverlay } from './overlay.js';
import { latestNotes } from '../patchnotes.js';
import { t } from '../i18n.js';

export class WhatsNew {
  /** notes: { from, sections }; version: what it's the notes of. */
  constructor(stage, setHandler, notes, version, { modal = false } = {}) {
    this.stage = stage;
    this.setHandler = setHandler;
    this.notes = notes;
    this.version = version;
    this.modal = modal;
    this.busy = true;
    this.cur = -1;
  }

  run() {
    return new Promise((resolve) => {
      this.resolve = resolve;
      const sections = this.notes.sections;
      const rows = sections.map((s, i) =>
        h(
          'button',
          {
            class: 'set-root-item wn-sec fx fx-in',
            style: `--i:${i}`,
            onmouseenter: () => mouseActive() && this.nav.set(i),
            onclick: () => this.nav.set(i),
          },
          h('span', { class: 'sri-icon', html: icon(s.icon) }),
          h('span', { class: 'sri-label', text: t(s.title) }),
          h('span', { class: 'wn-count', text: String(s.items.length) })
        )
      );
      this.el = h(
        'div',
        { class: `whats-new${this.modal ? ' modal' : ''}` },
        h(
          'div',
          { class: 'wn-head' },
          h('div', { class: 'wn-kicker', text: 'PS5 Game Launcher' }),
          h('h1', { class: 'wn-title', text: t('What’s New in {v}', { v: this.version }) }),
          h('div', { class: 'wn-sub', text: t('Everything that’s changed since version {v}.', { v: this.notes.from }) })
        ),
        h('div', { class: 'wn-nav' }, ...rows),
        (this.scroller = h('div', { class: 'wn-scroll' }, (this.body = h('div', { class: 'wn-body' })))),
        // Bottom right: how to browse, and Continue / Close.
        h(
          'div',
          { class: 'wn-foot' },
          h('span', { class: 'wn-hint', html: `${glyph('rscroll')}<span>${t('Browse')}</span>` }),
          h(
            'button',
            { class: 'wn-continue', onclick: () => this.done(this.modal) },
            h('span', { class: 'wn-cross', html: glyph(this.modal ? 'back' : 'confirm') }),
            h('span', { text: t(this.modal ? 'Close' : 'next|Continue') })
          )
        )
      );
      this.scroller.addEventListener('scroll', () => this.edges(), { passive: true });
      if (this.stage) this.stage.el.append(this.el);
      this.nav = new FocusList(rows, { onChange: (el, i) => this.show(i) });
      this.nav.set(0, { silent: true });
      this.show(0, true);
      this.setHandler((action) => this.handle(action));
      sfx.open();
      requestAnimationFrame(() => this.el.classList.add('in'));
      // (Input once the rows are in; the build-in's animations done by 1.2 s.)
      setTimeout(() => (this.busy = false), 700);
      setTimeout(() => this.el.classList.add('settled'), 1200);
      this.stickLoop();
    });
  }

  /** The section's cards; from below when moving down the list, from above moving up. */
  show(i, first = false) {
    if (i === this.cur) return;
    const s = this.notes.sections[i];
    const dir = i > this.cur ? 1 : -1;
    this.cur = i;
    if (!first) sfx.move();
    const body = h(
      'div',
      { class: 'wn-body', style: `--dir:${dir}` },
      h('div', { class: 'wn-sec-head' }, h('span', { class: 'wn-sec-icon', html: icon(s.icon) }), h('h2', { class: 'wn-sec-title', text: t(s.title) })),
      h(
        'div',
        { class: 'wn-cards' },
        ...s.items.map(([title, text], k) =>
          h('div', { class: 'wn-card', style: `--k:${k}` }, h('div', { class: 'wn-card-title', text: t(title) }), h('div', { class: 'wn-card-text', text: t(text) }))
        )
      )
    );
    const old = this.body;
    old.classList.add('leaving');
    setTimeout(() => old.remove(), 160);
    this.scroller.append(body);
    this.body = body;
    this.scroller.scrollTop = 0;
    requestAnimationFrame(() => this.edges());
  }

  /** The panel's fades at an edge with more beyond it. */
  edges() {
    const s = this.scroller;
    this.scroller.classList.toggle('fade-top', s.scrollTop > 2);
    this.scroller.classList.toggle('fade-bottom', s.scrollTop + s.clientHeight < s.scrollHeight - 2);
  }

  /** The right stick scrolls the cards. */
  stickLoop() {
    let last = performance.now();
    const step = (now) => {
      if (this.leaving) return;
      const dt = Math.min(50, now - last);
      last = now;
      const y = rightStick().y;
      if (Math.abs(y) > 0.2) this.scroller.scrollTop += y * dt * 1.6;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  handle(action) {
    if (this.busy || this.leaving) return true;
    unlockAudio();
    if (action === 'up' || action === 'down') {
      if (!this.nav.move(action === 'up' ? -1 : 1)) sfx.bump();
    } else if (action === 'confirm') this.done(false);
    else if (action === 'back' && this.modal) this.done(true);
    else if (action === 'r1' || action === 'l1') this.scroller.scrollBy({ top: (action === 'r1' ? 1 : -1) * this.scroller.clientHeight * 0.8, behavior: 'smooth' });
    else sfx.bump();
    return true;
  }

  async done(back = false) {
    if (this.leaving) return;
    this.leaving = true;
    if (back) sfx.back();
    else sfx.select();
    this.setHandler(() => {});
    this.nav.blur();
    // (Settled first, so it fades from where it is; a click can come early.)
    if (!this.el.classList.contains('settled')) {
      this.el.classList.add('settled');
      void this.el.offsetWidth;
    }
    this.el.classList.add('out');
    await sleep(450);
    if (!this.modal) this.el.remove();
    this.resolve();
  }
}

/** Open the What's New patch notes as a full-screen overlay (e.g. from Explore). */
export function openWhatsNew(version) {
  const entry = latestNotes(version);
  if (!entry) return Promise.resolve();
  return new Promise((resolve) => {
    let handler = () => {};
    let ctl = null;
    const wn = new WhatsNew(null, (fn) => (handler = fn), entry.notes, entry.version, { modal: true });
    const done = wn.run();
    const wrap = h('div', { class: 'overlay wn-overlay' }, wn.el);
    ctl = mountOverlay(wrap, (a) => handler(a), {
      dimApp: true,
      closeDelay: 0,
      onClose: () => {
        wn.leaving = true;
        resolve();
      },
    });
    done.then(() => ctl && ctl.close());
  });
}

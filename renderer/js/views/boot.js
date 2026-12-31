// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Start-up, PS5 style: the spotlight stage fades in from black, "Welcome Back"
// and the user row build in over drifting particles. Choosing a user clears
// the scene and the home screen assembles itself (HomeView.playBootIntro).

import { h, sleep } from '../util.js';
import { api, on, emit, state } from '../state.js';
import { sfx, unlockAudio } from '../sound.js';
import { avatarHtml, AVATARS } from '../ui/avatar.js';
import { glyph } from '../ui/glyphs.js';
import { icon, hasPs5Icons, ps5Icon } from '../icons.js';
import { mouseActive, getPromptStyle } from '../input.js';
import { BootStage } from '../ui/bootstage.js';
import { COLD_START } from '../ui/coldboot.js';
import { WhatsNew } from '../ui/whatsnew.js';
import { optionsMenu, confirmDialog, textDialog } from '../ui/dialogs.js';
import { promptUnlockPasscode, manageProfilePasscode } from '../ui/passcode.js';
import { hasPasscode, profiles, activeProfileId, useProfile, addProfile, updateProfile, removeProfile, pickProfileImage } from '../profiles.js';
import { t } from '../i18n.js';
import { powerOptions } from '../power.js';

const STEP = 35.2; // rem between avatar centres

/**
 * @param {{ welcome: boolean, setHandler: Function, intro: (stage: BootStage) => Promise<void>, setup?: (stage: BootStage) => Promise<void>, quiet?: boolean }} o
 *   intro plays the home screen's build-in; it resolves once the home screen
 *   can take input. setup: the first-time setup, run over the stage (which
 *   then shows the Settings light rays) before the home screen comes in.
 *   quiet: no start-up sound (the window was only reloaded).
 *   coldBoot: the PS5's cold boot first (Windows started the launcher, or
 *   the first start of a new install or after an update: app.js), ending at
 *   "Press the PS button"; then the setup when there is one.
 *   whatsNew: { notes, version, seen } after an update (patchnotes.js): the
 *   version's notes full screen before the user select; seen() once read.
 *   music: starts the menu music (the PS5's onboarding track with its own
 *   music pack, and always after a cold boot when this PC has it). As on the
 *   PS5 it comes in 6.05 s after the cold boot's chime,
 *   as the light comes up, or with the user select, and plays on through it;
 *   without either screen, Home starts it.
 *   picked: the boot screens are done (a user was picked, or the cold boot's
 *   button pressed with no user select after it): their music fades out at
 *   once; Home's comes with its first tile.
 */
export async function runBoot({ welcome, setHandler, intro, setup = null, quiet = false, coldBoot = false, whatsNew = null, music = () => {}, picked = () => {} }) {
  // The PS5's background light (ui/ps5light.js) behind the welcome screen too,
  // not the spotlight (the user's choice, 2026-11-29). The particles: the PS5's
  // login preset, or its setup one before a first-time setup.
  // (A new install's first start: the cold boot, then the setup from its
  // language step, as a new PS5's first boot. Its particles are the setup's.)
  const stage = new BootStage({ rays: true, particles: setup ? 'spread' : 'bottom', coldBoot }).mount();
  // The PS5's start-up sounds: its cold boot's (the PS5's own, whatever the
  // sound theme), else its first boot's (with the setup) or the theme's. The
  // cold boot's comes 1.45 s in (the user, by ear against the PS5,
  // 2026-12-05); its music is timed from it.
  const chimeDelay = coldBoot ? 1.45 : 0;
  const chimeAt = performance.now() + chimeDelay * 1000;
  if (!quiet) coldBoot ? sfx.coldBoot(chimeDelay) : setup ? sfx.initialBoot() : sfx.boot();
  setHandler(() => {});
  if (coldBoot) await new ColdBoot(stage, setHandler, music, chimeAt).run();
  if (setup) {
    await setup(stage);
    // (The intro's music, if it still plays, goes as Home comes in.)
    picked();
    stage.dimParticles();
    await sleep(500);
    await intro(stage);
    return;
  }
  // The first start after an update: what's new in it, over the same stage
  // (ui/whatsnew.js), the boot screens' music playing on.
  if (whatsNew) {
    music();
    await new WhatsNew(stage, setHandler, whatsNew.notes, whatsNew.version).run();
    whatsNew.seen();
  }
  if (!welcome) {
    picked();
    stage.dimParticles();
    if (!document.body.classList.contains('reduce-motion')) await sleep(coldBoot ? 1710 : 700);
    await intro(stage);
    return;
  }
  music();
  await new Welcome(stage, setHandler, picked).run();
  await intro(stage);
}

/**
 * The PS5's cold boot over the stage's particles (ui/coldboot.js): its
 * photosensitivity warning while they gather, then, with the light up and the
 * login particles in, "Press the PS button on your controller." with the PS5's
 * own button animation (media/ps5boot, scripts/ps5-boot.js) until it's pressed.
 * The moments are the PS5's (a recording of its cold boot, lined up with the
 * preset by the flakes' burst and the light coming up): the warning goes at
 * 4.82 s of the preset, the line fades in from 9.5 s and the button comes at
 * 9.62 s. Its sound, from a second recording (with sound, no picture): the
 * chime (sfx_coldboot; 1.45 s in, by the user's ear), the menu music
 * (bgm_onboarding, from its first note) 6.05 s after it, playing on through
 * the press (enter) into the user select.
 */
class ColdBoot {
  constructor(stage, setHandler, music, chimeAt = performance.now()) {
    this.stage = stage;
    this.setHandler = setHandler;
    this.music = music;
    this.chimeAt = chimeAt;
  }

  async run() {
    const cold = this.stage.cold;
    const t0 = performance.now();
    // Without the GPU light there is no timeline: the same moments by the clock.
    const at = (s) => (cold ? cold.at(s) : sleep(Math.max(0, (s - COLD_START) * 1000 - (performance.now() - t0))));
    this.el = h(
      'div',
      { class: 'cold-boot' },
      h('div', { class: 'cb-warning', text: t('Photosensitive epilepsy: if you have a history of epilepsy or seizures, consult a doctor before playing. Certain patterns may trigger seizures with no prior history.') }),
      (this.prompt = h('div', { class: 'cb-prompt' })),
      (this.button = h('div', { class: 'cb-button' }))
    );
    this.stage.el.append(this.el);
    const movie = this.loadMovie();
    // (By the clock from the chime: that's what the recording measures.)
    sleep(Math.max(0, this.chimeAt + 6050 - performance.now())).then(() => this.music());
    requestAnimationFrame(() => this.el.classList.add('warn'));
    await at(4.82);
    this.el.classList.remove('warn');

    await at(9.5);
    this.text();
    this.offDevice = on('device', () => this.text());
    this.el.classList.add('ask');
    const pressed = new Promise((resolve) => {
      this.setHandler((action) => {
        if (action === 'guide' || action === 'confirm') resolve();
      });
      this.el.addEventListener('click', resolve, { once: true });
    });
    await Promise.race([at(9.62), pressed]);
    this.showButton(await Promise.race([movie, sleep(0).then(() => null)]));
    await pressed;
    unlockAudio();
    // The PS5 answers the press with its accept sound (enter).
    sfx.select();
    this.setHandler(() => {});
    this.offDevice();
    // The line and the button fade, then a moment of the light alone.
    this.el.classList.add('out');
    await sleep(300);
    if (this.video) this.video.pause();
    await sleep(500);
    this.el.remove();
    if (this.video) {
      this.video.removeAttribute('src');
      this.video.load();
    }
  }

  /** The PS button line; an Xbox controller's own button when that's what's in use. */
  text() {
    const xbox = getPromptStyle(state.settings.prompts) === 'xbox';
    this.prompt.textContent = t(xbox ? 'Press the Xbox button on your controller.' : 'Press the PS button on your controller.');
  }

  /** The PS5's button animation, ready to play (null without it). */
  async loadMovie() {
    // WebKitGTK can block the UI thread when this transparent WebM starts
    // playing. Use the pulsing icon without even priming a video decoder.
    if (state.info.platform === 'linux') return null;
    try {
      const m = await fetch('media/ps5boot/manifest.json').then((r) => (r.ok ? r.json() : null));
      if (!m || !m.psButton) return null;
      const v = h('video', { class: 'cb-movie', muted: true, loop: true, playsInline: true, preload: 'auto' });
      v.muted = true;
      v.src = `media/ps5boot/${m.psButton}`;
      await new Promise((ok, fail) => {
        v.addEventListener('canplaythrough', ok, { once: true });
        v.addEventListener('error', fail, { once: true });
      });
      return v;
    } catch {
      return null;
    }
  }

  /** The animation from its start, or a button of our own (looping its pulse) without it. */
  showButton(video) {
    if (video) {
      this.video = video;
      this.button.append(video);
      video.currentTime = 0;
      video.play().catch(() => {});
    } else {
      this.button.classList.add('own');
      this.button.innerHTML = `<div class="cb-ring"></div><div class="cb-disc">${hasPs5Icons ? ps5Icon('psButton') : '<span>PS</span>'}</div>`;
    }
    this.el.classList.add('button');
  }
}

class Welcome {
  constructor(stage, setHandler, picked = () => {}) {
    this.stage = stage;
    this.setHandler = setHandler;
    this.picked = picked;
    this.zone = 'row'; // 'row' | 'power'
    this.busy = false;
  }

  run() {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.el = h(
        'div',
        { class: 'welcome' },
        h('div', { class: 'ws-clock', dataset: { clock: '' } }),
        h('div', { class: 'ws-title', text: t('Welcome Back to PS5 Game Launcher') }),
        h('div', { class: 'ws-sub', text: t("Who's using this controller?") }),
        (this.rowEl = h('div', { class: 'ws-row' })),
        (this.powerBtn = h('button', { class: 'ws-power fx', html: icon('power'), title: t('Power'), onclick: () => this.focusPower(true) && this.powerMenu() })),
        h('div', { class: 'ws-select', html: `<span data-glyph="confirm">${glyph('confirm')}</span><span>${t('Select')}</span>` })
      );
      this.powerBtn.addEventListener('mouseenter', () => mouseActive() && this.focusPower());
      this.stage.el.append(this.el);
      emit('clock');
      this.items = this.buildItems();
      this.sel = Math.max(0, this.items.findIndex((it) => it.profile && it.profile.id === activeProfileId()));
      this.building = !document.body.classList.contains('reduce-motion');
      this.render(true);
      this.offSettings = on('settings', () => {
        if (this.leaving) return;
        const key = this.items[this.sel] && this.items[this.sel].key;
        this.items = this.buildItems();
        const i = this.items.findIndex((it) => it.key === key);
        if (i >= 0) this.sel = i;
        this.render(false);
      });
      this.setHandler((action) => this.handle(action));
      // Relative to the end of the PS button: first the small portraits,
      // then the selected portrait expands and meets its focus ring.
      this.busy = this.building;
      const ready = () => {
        this.el.classList.add('ready');
        this.busy = false;
      };
      this.el.classList.add('in');
      if (!this.building) return ready();
      setTimeout(() => {
        this.building = false;
        this.layout();
      }, 915);
      setTimeout(ready, 1350);
    });
  }

  buildItems() {
    return [{ key: 'add', type: 'add' }, ...profiles().map((p) => ({ key: p.id, type: 'user', profile: p }))];
  }

  render(first) {
    const keep = new Map((this.itemEls || []).map((el) => [el._key, el]));
    this.itemEls = this.items.map((it, i) => {
      let el = keep.get(it.key);
      const sig = it.profile ? `${it.profile.name}|${it.profile.avatar}|${it.profile.image}|${hasPasscode(it.profile)}` : 'add';
      if (!el || el._sig !== sig) {
        if (el) el.remove();
        const av = h('button', {
          class: 'ws-av fx',
          html: it.type === 'add' ? `<div class="ws-plus">${icon('plus')}</div>` : avatarHtml('ws-avatar', it.profile),
        });
        el = h(
          'div',
          { class: `ws-item ws-${it.type}` },
          h('div', { class: 'ws-pad', html: `<span>1</span>${icon('gamepad')}` }),
          av,
          h('div', { class: 'ws-name', text: it.type === 'add' ? t('Add User') : it.profile.name }),
          h('div', { class: 'ws-opt', html: `<span data-glyph="options">${glyph('options')}</span><span>${t('Options')}</span>` })
        );
        el._key = it.key;
        el._sig = sig;
        av.addEventListener('click', () => {
          if (this.busy) return;
          const idx = this.items.findIndex((x) => x.key === el._key);
          if (idx === this.sel && this.zone === 'row') this.choose();
          else {
            this.zone = 'row';
            this.select(idx);
          }
        });
        el.querySelector('.ws-opt').addEventListener('click', () => !this.busy && this.options());
        this.rowEl.append(el);
      }
      el.style.setProperty('--i', Math.min(4, Math.abs(i - this.sel + 1)));
      el.style.setProperty('--entry', i < this.sel ? '9rem' : '11rem');
      return el;
    });
    for (const [key, el] of keep) if (!this.items.some((it) => it.key === key)) el.remove();
    this.layout(first);
  }

  layout() {
    this.itemEls.forEach((el, i) => {
      el.style.setProperty('--side', Math.sign(i - this.sel));
      el.style.setProperty('--x', `${(i - this.sel) * STEP}rem`);
      el.classList.toggle('sel', i === this.sel);
      el.querySelector('.ws-av').classList.toggle('focused', !this.building && i === this.sel && this.zone === 'row');
    });
    this.powerBtn.classList.toggle('focused', this.zone === 'power');
  }

  select(i) {
    if (i < 0 || i >= this.items.length) {
      sfx.bump();
      return;
    }
    if (i !== this.sel) sfx.move();
    this.sel = i;
    this.layout();
  }

  focusPower(silent = false) {
    if (this.zone === 'power') return true;
    this.zone = 'power';
    if (!silent) sfx.move();
    this.layout();
    return true;
  }

  handle(action) {
    if (this.busy) return;
    unlockAudio();
    if (this.zone === 'power') {
      if (action === 'up' || action === 'back') {
        this.zone = 'row';
        sfx.move();
        this.layout();
      } else if (action === 'confirm') this.powerMenu();
      else sfx.bump();
      return;
    }
    if (action === 'left') this.select(this.sel - 1);
    else if (action === 'right') this.select(this.sel + 1);
    else if (action === 'down') this.focusPower();
    else if (action === 'confirm') this.choose();
    else if (action === 'options') this.options();
  }

  async choose() {
    const it = this.items[this.sel];
    if (!it || this.busy) return;
    if (it.type === 'add') {
      sfx.select();
      this.busy = true;
      const name = await textDialog({ title: 'Add User', placeholder: 'Name', okLabel: 'Add', capitalize: true });
      this.busy = false;
      if (name && name.trim()) {
        const p = await addProfile(name.trim());
        this.items = this.buildItems();
        this.sel = this.items.findIndex((x) => x.key === p.id);
        this.render(false);
      }
      return;
    }
    this.busy = true;
    const reduce = document.body.classList.contains('reduce-motion');
    const protectedUser = hasPasscode(it.profile);
    const restore = () => {
      this.el.classList.remove('chosen', 'out');
      this.leaving = this.busy = false;
      this.render(false);
    };
    sfx.select();
    this.el.classList.add('chosen');
    if (!reduce) await sleep(125);
    this.el.classList.add('out');
    if (!reduce) await sleep(235);
    if (protectedUser && !await promptUnlockPasscode(it.profile, { inline: true })) {
      restore();
      return;
    }
    this.leaving = true;
    if (it.profile.id !== activeProfileId()) {
      try { await useProfile(it.profile.id); }
      catch { restore(); sfx.error(); return; }
    }
    this.picked();
    if (state.settings.steamSwitchPrompt) await import('./profileSettings.js').then(m => m.checkSteamAccount(true));
    this.offSettings();
    this.el.remove();
    // The last stars disappear first. Fade the particles into the existing
    // rays, then hold the light alone before Home plays its tile cue.
    this.stage.dimParticles();
    if (!reduce) await sleep(1710);
    this.resolve();
  }

  async options() {
    const it = this.items[this.sel];
    if (!it || it.type !== 'user' || this.busy) return;
    sfx.select();
    this.busy = true;
    const p = it.profile;
    if (!(await promptUnlockPasscode(p))) { this.busy = false; return; }
    const anchor = this.itemEls[this.sel].querySelector('.ws-av');
    await optionsMenu({
      title: p.name,
      anchor,
      items: [
        {
          label: 'Login Passcode', icon: 'lock', run: () => manageProfilePasscode(p, anchor)
        },
        { label: 'Steam Account', icon: 'steam', run: () => import('./profileSettings.js').then(m => m.linkSteam(p,anchor)) },
        {
          label: 'Change Name…',
          icon: 'edit',
          run: async () => {
            const name = await textDialog({ title: 'Profile Name', value: p.name, capitalize: true });
            if (name && name.trim()) await updateProfile(p.id, { name: name.trim() });
          },
        },
        { label: 'Choose Picture…', icon: 'image', run: () => pickProfileImage(p.id) },
        p.image ? { label: 'Remove Picture', icon: 'close', run: () => (api.removeProfileImage(p.image).catch(() => {}), updateProfile(p.id, { image: null })) } : null,
        { label: 'Change Color', icon: 'sliders', run: () => updateProfile(p.id, { avatar: ((p.avatar || 0) + 1) % AVATARS.length }) },
        profiles().length > 1
          ? {
              label: 'Delete User',
              icon: 'trash',
              danger: true,
              run: async () => {
                if (await confirmDialog({ title: t('Delete {name}?', { name: p.name }), message: 'Only the profile is removed. Your games and settings stay.', confirmLabel: 'Delete', danger: true })) {
                  await removeProfile(p.id);
                }
              },
            }
          : null,
      ].filter(Boolean),
    });
    this.busy = false;
  }

  async powerMenu() {
    if (this.busy) return;
    sfx.select();
    this.busy = true;
    await optionsMenu({
      title: 'Power',
      anchor: this.powerBtn,
      side: 'above',
      items: powerOptions().map(({ label, icon: ic, run }) => ({ label, icon: ic, run })),
    });
    this.busy = false;
  }
}

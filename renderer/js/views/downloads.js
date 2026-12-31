// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Downloads: Steam updates and Epic downloads under way, queued and failed, laid out like the
// PS5's Downloads/Uploads screen (sections on the left, one row per game with
// its cover, sizes, time left and a progress bar on the right).

import { h, escapeHtml, clamp } from '../util.js';
import { icon } from '../icons.js';
import { state, on, api, artUrl, findGame, pushNotification } from '../state.js';
import { sfx } from '../sound.js';
import { mouseActive } from '../input.js';
import { DownloadBatch } from '../ui/downloadBatch.js';
import { FocusList, mountOverlay } from '../ui/overlay.js';
import { optionsMenu, confirmDialog } from '../ui/dialogs.js';
import { renderHints } from '../ui/glyphs.js';
import { tileArt } from '../ui/tiles.js';
import { ACTIVE, statusText, progressOf, sizeLine, fmtSpeed, startUpdate, pulsing } from '../ui/downloads.js';
import { t } from '../i18n.js';

const SECTIONS = [
  { id: 'downloads', label: 'Downloads' },
  { id: 'errors', label: 'Errors' },
];

const listFor = (id) => (state.downloads.items || []).filter((d) => (id === 'errors' ? d.status === 'error' : ACTIVE.has(d.status)));

export class DownloadsView {
  constructor(router) {
    this.router = router;
    this.name = 'downloads';
    this.usesHero = false;
    this.section = 'downloads';
    this.zone = 'nav';
    this.rows = [];
    this.build();
    on('downloads', () => {
      if (this.active) this.update();
      if (this.batch) this.checkBatch(this.batch.update(state.downloads.items || []));
    });
    on('notifications', (n) => {
      if (this.batch && n.completedDownload) this.checkBatch(this.batch.finish(n.completedDownload));
    });
    on('running', () => { if (this.countdown && state.running.size) this.disarm(); });
    on('games', () => this.active && this.render(true));
  }

  build() {
    this.navEls = SECTIONS.map((s, i) =>
      h(
        'button',
        {
          class: 'dl-nav-item fx',
          onclick: () => {
            this.navNav.set(i);
            this.setSection(s.id);
            this.setZone('nav');
          },
          onmouseenter: () => mouseActive() && this.setZone('nav', i),
        },
        h('span', { text: t(s.label) }),
        h('em', { class: 'dl-count' })
      )
    );
    this.afterBtn = h(
      'button',
      {
        class: 'dl-nav-item dl-after fx',
        onclick: () => this.pickAfterDownloads(),
        onmouseenter: () => mouseActive() && this.setZone('nav', 2),
      },
      h('span', { text: t('After Downloads') }),
      h('em', { class: 'dl-count dl-after-val', text: this.afterLabel() })
    );
    this.navNav = new FocusList([...this.navEls, this.afterBtn]);
    this.list = h('div', { class: 'dl-list' });
    this.hints = h('div', { class: 'dl-hints' });
    renderHints(this.hints, [
      ['confirm', 'Select'],
      ['options', 'Options'],
      ['back', 'Back'],
    ]);
    this.el = h(
      'section',
      { class: 'view dl-view' },
      h('div', { class: 'dl-title', text: t('Downloads') }),
      h('nav', { class: 'dl-nav' }, this.navEls[0], this.navEls[1], this.afterBtn),
      h('div', { class: 'dl-list-wrap' }, this.list),
      this.hints
    );
    // A divider between the sections, like the PS5's.
    this.navEls[0].after(h('i', { class: 'dl-nav-sep' }));
    this.navEls[1].after(h('i', { class: 'dl-nav-sep' }));
    this.listNav = new FocusList([]);
  }

  /* ---------------------------------------------------------------- */

  afterLabel() {
    const m = this.mode || 'off';
    return m === 'shutdown' ? t('Turn Off System') : m === 'sleep' ? t('Rest Mode') : t('Do Nothing');
  }

  async pickAfterDownloads() {
    sfx.select();
    const cur = this.mode || 'off';
    const items = [
      { value: 'off', label: t('Do Nothing'), checked: cur === 'off' },
      { value: 'sleep', label: t('Rest Mode'), checked: cur === 'sleep' },
      { value: 'shutdown', label: t('Turn Off System'), checked: cur === 'shutdown' },
    ];
    const choice = await optionsMenu({
      title: t('After Downloads'),
      anchor: this.afterBtn,
      index: Math.max(0, items.findIndex((i) => i.value === cur)),
      items,
    });
    if (!choice) return;
    if (choice.value === 'off') return this.disarm();
    if (!listFor('downloads').length) {
      return pushNotification({ title: t('After Downloads'), body: t('Start a download first.'), icon: 'download' });
    }
    const ok = await confirmDialog({
      title: choice.label,
      message: t('After this queue finishes, a 30-second countdown will start. Save your work first. You can cancel during the countdown.'),
      confirmLabel: 'Schedule',
      danger: true,
    });
    if (!ok) return;
    this.disarm();
    this.mode = choice.value;
    this.afterBtn.querySelector('.dl-after-val').textContent = this.afterLabel();
    this.batch = new DownloadBatch();
    this.checkBatch(this.batch.update(state.downloads.items || []));
  }

  disarm(reason) {
    this.mode = 'off';
    this.batch = null;
    clearTimeout(this.missing);
    this.missing = null;
    clearInterval(this.timer);
    const dialog = this.countdown;
    this.countdown = null;
    dialog?.close();
    this.afterBtn.querySelector('.dl-after-val').textContent = this.afterLabel();
    if (reason) pushNotification({ title: t('After Downloads'), body: t(reason), icon: 'download' });
  }

  checkBatch(status) {
    if (status === 'failed' || status === 'empty' || (this.countdown && status !== 'ready')) return this.disarm('Power action cancelled.');
    if (status === 'unconfirmed') {
      this.missing ??= setTimeout(() => this.disarm('Completion could not be verified. Power action cancelled.'), 60000);
      return;
    }
    clearTimeout(this.missing);
    this.missing = null;
    if (status !== 'ready' || this.countdown) return;
    if (state.running.size) return this.disarm('A game is running. Power action cancelled.');

    const message = h('div', { class: 'dlg-msg' });
    const cancel = h('button', { class: 'dlg-btn fx focused', text: t('Cancel'), onclick: () => this.disarm() });
    const root = h('div', { class: 'overlay dialog-overlay' },
      h('div', { class: 'dialog' }, h('div', { class: 'dlg-title', text: this.afterLabel() }), message, h('div', { class: 'dlg-btns' }, cancel)));
    const batch = this.batch;
    this.countdown = mountOverlay(root, (action) => {
      if (action === 'back' || action === 'confirm') this.disarm();
      return true;
    }, { dimApp: true, onClose: () => { if (batch === this.batch) this.disarm(); } });
    let seconds = 30;
    const show = () => { message.textContent = t('Downloads complete. {n} seconds remaining.', { n: seconds }); };
    show();
    this.timer = setInterval(async () => {
      if (--seconds > 0) return show();
      clearInterval(this.timer);
      try {
        const [queue, games] = await Promise.all([api.downloadsState(), api.gamesRunning()]);
        if (batch !== this.batch) return;
        if (!Array.isArray(queue?.items) || batch.update(queue.items) !== 'ready' || !Array.isArray(games) || games.length || state.running.size) {
          return this.disarm('Power action cancelled.');
        }
        const mode = this.mode;
        this.disarm();
        await api.power(mode);
      } catch {
        if (batch === this.batch) this.disarm('Power action cancelled.');
      }
    }, 1000);
  }

  render(keep = false) {
    const prev = keep && this.rows[this.listNav.index] ? this.rows[this.listNav.index].appid : null;
    this.rows = listFor(this.section);
    this.sig = this.rows.map((d) => `${d.appid}:${d.status}:${d.gameId}`).join(',');
    this.navEls.forEach((el, i) => {
      el.classList.toggle('active', SECTIONS[i].id === this.section);
      const n = listFor(SECTIONS[i].id).length;
      el.querySelector('.dl-count').textContent = n ? String(n) : '';
    });
    const els = [];
    let lastGame = null;
    const frag = [];
    for (const d of this.rows) {
      // The game's name above its rows (one row per game for Steam).
      if (d.name !== lastGame) frag.push(h('div', { class: 'dl-group', text: d.name }));
      lastGame = d.name;
      const g = d.gameId ? findGame(d.gameId) : null;
      const cover = g ? h('div', { class: 'dl-cover' }, tileArt(g)) : h('div', { class: 'dl-cover empty', html: icon('download') });
      const row = h(
        'button',
        {
          class: 'dl-row fx',
          onmouseenter: () => mouseActive() && this.setZone('list', els.indexOf(row)),
          onclick: () => {
            this.setZone('list', els.indexOf(row));
            this.rowMenu(d, row);
          },
        },
        cover,
        h(
          'div',
          { class: 'dl-info' },
          h('div', { class: 'dl-name', text: d.name }),
          h('div', { class: 'dl-line' }, h('span', { class: 'dl-state' }), h('span', { class: 'dl-size' })),
          h('div', { class: 'dl-line dl-line2 empty' }, h('span', { class: 'dl-sub' }), h('span', { class: 'dl-speed' })),
          h('div', { class: 'dl-bar' }, h('i'))
        )
      );
      row._appid = d.appid;
      els.push(row);
      frag.push(row);
    }
    if (!els.length) {
      frag.push(
        h('div', {
          class: 'dl-empty',
          text: t(this.section === 'errors' ? 'No errors.' : 'Nothing is downloading. Steam updates and Epic Games downloads show here while they download.'),
        })
      );
    }
    this.list.replaceChildren(...frag);
    let idx = prev ? this.rows.findIndex((d) => d.appid === prev) : 0;
    if (idx < 0) idx = clamp(this.listNav.index || 0, 0, Math.max(0, els.length - 1));
    this.listNav = new FocusList(els, { index: idx, onChange: (el) => el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) });
    if (!els.length && this.zone === 'list') this.zone = 'nav';
    this.paint();
    this.applyZone();
  }

  /** Progress and sizes in place (they change every second while downloading). */
  paint() {
    const byId = new Map((state.downloads.items || []).map((d) => [d.appid, d]));
    for (const row of this.listNav.els) {
      const d = byId.get(row._appid);
      if (!d) continue;
      const active = d.status === 'downloading' || d.status === 'installing';
      row.querySelector('.dl-state').textContent = statusText(d);
      row.querySelector('.dl-size').textContent = d.status === 'error' ? '' : sizeLine(d);
      const sub = d.status === 'downloading' && d.speed ? t('Download speed') : d.status === 'installing' && !d.install ? t('Installing the update') : '';
      const speed = d.status === 'downloading' ? fmtSpeed(d.speed) : '';
      row.querySelector('.dl-sub').textContent = sub;
      row.querySelector('.dl-speed').textContent = speed;
      row.querySelector('.dl-line2').classList.toggle('empty', !sub && !speed);
      row.querySelector('.dl-bar').style.visibility = d.status === 'error' ? 'hidden' : '';
      row.querySelector('.dl-bar i').style.width = `${Math.max(active ? 1 : 0, progressOf(d) * 100)}%`;
      row.querySelector('.dl-bar').classList.toggle('pulse', pulsing(d));
      row.classList.toggle('waiting', !active);
      row.classList.toggle('error', d.status === 'error');
    }
  }

  update() {
    const rows = listFor(this.section);
    const sig = rows.map((d) => `${d.appid}:${d.status}:${d.gameId}`).join(',');
    if (sig !== this.sig) this.render(true);
    else this.paint();
    this.navEls.forEach((el, i) => {
      const n = listFor(SECTIONS[i].id).length;
      el.querySelector('.dl-count').textContent = n ? String(n) : '';
    });
  }

  /** silent: reached by moving (the move has its own sound), not chosen. */
  setSection(id, { silent = false } = {}) {
    if (id === this.section) return;
    this.section = id;
    if (!silent) sfx.select();
    this.listNav = new FocusList([]);
    this.render();
  }

  setZone(zone, index = null) {
    if (zone === 'list' && !this.listNav.els.length) return;
    if (zone !== this.zone) sfx.move();
    this.zone = zone;
    if (index !== null) (zone === 'nav' ? this.navNav : this.listNav).set(index, { silent: true });
    this.applyZone();
  }

  applyZone() {
    this.navNav.blur();
    this.listNav.blur();
    if (this.zone === 'nav') this.navNav.refocus();
    else this.listNav.refocus();
  }

  async rowMenu(d, anchor) {
    const g = d.gameId ? findGame(d.gameId) : null;
    await optionsMenu({
      title: d.name,
      anchor,
      items: [
        d.status === 'paused' || d.status === 'error' ? { label: d.status === 'error' ? 'Try Again' : 'Resume', icon: 'download', run: () => g && startUpdate(g) } : null,
        // Running through Legendary (src-tauri/src/legendary.rs) or the Microsoft Store's
        // install service (xboxinstalls.rs): the launcher's own to pause or cancel.
        (d.legendary || d.xbox) && (d.status === 'downloading' || d.status === 'queued') ? { label: 'Pause', icon: 'pause', run: () => api.downloadsControl(d.appid, 'pause') } : null,
        (d.legendary || d.xbox) && d.status !== 'available'
          ? {
              label: d.install ? 'Cancel Download' : 'Cancel Update',
              icon: 'close',
              run: async () => {
                if (d.install && !(await confirmDialog({ title: t('Cancel the download of {name}?', { name: d.name }), message: 'What has been downloaded so far is deleted.', confirmLabel: 'Cancel Download', cancelLabel: 'Keep Downloading', danger: true }))) return;
                if (this.batch) this.disarm('Power action cancelled.');
                api.downloadsControl(d.appid, 'cancel');
              },
            }
          : null,
        g ? { label: 'Go to Game', icon: 'gamepad', run: () => this.router.open('hub', { id: g.id }) } : null,
        d.xbox
          ? { label: 'Open in the Xbox App', icon: 'external', run: () => api.downloadsOpenXbox(d.appid) }
          : d.legendary
          ? null
          : d.source === 'epic'
            ? { label: 'Open Epic Games Launcher', icon: 'external', run: () => api.downloadsOpenEpic() }
            : { label: 'Open Steam Downloads', icon: 'steam', run: () => api.downloadsOpenSteam() },
      ].filter(Boolean),
    });
  }

  handle(action) {
    if (this.zone === 'nav') {
      if (action === 'up' || action === 'down') {
        if (this.navNav.move(action === 'up' ? -1 : 1)) {
          sfx.move();
          if (SECTIONS[this.navNav.index]) this.setSection(SECTIONS[this.navNav.index].id, { silent: true });
        } else sfx.bump();
      } else if (action === 'confirm' && this.navNav.index === 2) {
        this.pickAfterDownloads();
      } else if (action === 'right' || action === 'confirm') {
        if (this.listNav.els.length) this.setZone('list');
        else sfx.bump();
      } else if (action === 'left') sfx.bump();
      else return false;
      return true;
    }
    const d = this.rows[this.listNav.index];
    switch (action) {
      case 'up':
      case 'down':
        if (this.listNav.move(action === 'up' ? -1 : 1)) sfx.move();
        else sfx.bump();
        return true;
      case 'left':
        this.setZone('nav');
        return true;
      case 'right':
        sfx.bump();
        return true;
      case 'confirm':
      case 'options':
        if (d) this.rowMenu(d, this.listNav.current);
        return true;
      case 'back':
        sfx.back();
        this.setZone('nav');
        return true;
    }
    return false;
  }

  show(params = {}) {
    this.active = true;
    if (params.section) this.section = params.section;
    // Opened for a download: start on the list, on that game.
    this.zone = listFor(this.section).length ? 'list' : 'nav';
    this.navNav.set(Math.max(0, SECTIONS.findIndex((s) => s.id === this.section)), { silent: true });
    this.listNav = new FocusList([]);
    this.render();
    if (params.appid) {
      const i = this.rows.findIndex((r) => r.appid === String(params.appid));
      if (i >= 0) this.listNav.set(i, { silent: true });
      this.applyZone();
    }
  }

  hide() {
    this.active = false;
  }
}

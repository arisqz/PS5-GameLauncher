// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Game Library: header, collection tabs, a round sort / filter button and a
// grid of large covers. The focused cover shows its name and store badge.

import { h, escapeHtml, bump, clamp } from '../util.js';
import { icon } from '../icons.js';
import { getCollections, createCollection, deleteCollection, renameCollection, state, on, gamesIn, sortGames, api, setSetting, sourceLabel, isInstalled } from '../state.js';
import { sfx } from '../sound.js';
import { rumble, mouseActive } from '../input.js';
import { FocusList } from '../ui/overlay.js';
import { tileArt } from '../ui/tiles.js';
import { optionsMenu, textDialog, filterPanel } from '../ui/dialogs.js';
import { gameOptions, isRunning, launchGame } from '../ui/gameactions.js';
import { addGamesMenu } from '../ui/gamehub.js';
import { tileDownload, updateTileDownloads } from '../ui/downloads.js';
import { t } from '../i18n.js';

const DEFAULT_COLS = 5;
const DEFAULT_TILE = 29.6;
const GAP = 2.5;
const PAD_LEFT = 17.4;
const PAD_RIGHT = 16.6;
const SORTS = [
  { value: 'recent', label: 'Recently Played' },
  { value: 'added', label: 'Recently Added' },
  { value: 'name', label: 'Name (A–Z)' },
  { value: 'playtime', label: 'Play Time' },
];
const SOURCES = [
  { value: 'all', label: 'All Sources' },
  { value: 'steam', label: 'Steam' },
  { value: 'epic', label: 'Epic Games' },
  { value: 'xbox', label: 'Xbox' },
  { value: 'ubisoft', label: 'Ubisoft Connect' },
  { value: 'gog', label: 'GOG Galaxy' },
  { value: 'switch', label: 'Nintendo Switch' },
  { value: 'switch2', label: 'Nintendo Switch 2' },
  { value: 'playstation', label: 'PlayStation (Emulated)' },
  { value: 'gcwii', label: 'GameCube and Wii' },
  { value: 'wiiu', label: 'Wii U' },
  { value: 'pc', label: 'Shortcuts & PC' },
];
// Steam games the account owns but hasn't installed are in the collection too.
const INSTALL_FILTERS = [
  { value: 'all', label: 'All Games' },
  { value: 'installed', label: 'Installed' },
  { value: 'notInstalled', label: 'Not Installed' },
];

export class LibraryView {
  constructor(router) {
    this.router = router;
    this.name = 'library';
    this.usesHero = false;
    const savedTab = (() => { try { return localStorage.getItem('ps5.lib.tab') || 'game'; } catch { return 'game'; } })();
    const savedSrc = (() => { try { return localStorage.getItem('ps5.lib.source') || 'all'; } catch { return 'all'; } })();
    const savedInst = (() => { try { return localStorage.getItem('ps5.lib.installFilter') || 'all'; } catch { return 'all'; } })();
    this.tab = savedTab;
    this.sort = SORTS.some((s) => s.value === state.settings.librarySort) ? state.settings.librarySort : 'recent';
    this.sources = state.info.platform === 'linux'
      ? SOURCES.filter(s => !['xbox', 'ubisoft'].includes(s.value)).flatMap(s =>
          s.value === 'gog' ? [{ ...s, label: 'GOG' }, { value: 'lutris', label: 'Lutris' }] : [s])
      : SOURCES;
    this.source = this.sources.some((s) => s.value === savedSrc) ? savedSrc : 'all';
    this.installFilter = INSTALL_FILTERS.some((f) => f.value === savedInst) ? savedInst : 'all';
    this.zone = 'grid';
    this.games = [];
    this.tiles = new Map();
    this.gridIndex = 0;
    this.cols = DEFAULT_COLS;
    this.tileSize = DEFAULT_TILE;
    this.pitch = DEFAULT_TILE + GAP;
    this.visibleRows = 3;
    this.build();
    this.applyGridLayout();
    new ResizeObserver(([entry]) => {
      if (!this.active || !entry.contentRect.height) return;
      const layoutChanged = this.applyGridLayout();
      const pitchPx = this.pitch * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 10);
      const rows = Math.ceil(entry.contentRect.height / pitchPx);
      if (layoutChanged) {
        if (rows > 0) this.visibleRows = rows;
        this.render(true);
      } else if (rows > 0 && rows !== this.visibleRows) {
        this.visibleRows = rows;
        this.scrollToFocus(true);
      }
    }).observe(this.gridWrap);
    on('collections', () => { this.rebuildTabs(); this.renderSig = null; if (this.active) this.render(true); });
    on('games', () => this.active && this.render(true));
    on('running', () => this.active && this.render(true));
    on('downloads', () => this.active && updateTileDownloads(this.grid));
    on('settings', (k) => (k === 'tileStyle' || k === 'libraryColumns' || k === 'uiScale' || k === null) && this.active && this.render(true));
  }

  gridLayout() {
    const rem = (typeof getComputedStyle === 'function' && parseFloat(getComputedStyle(document.documentElement)?.fontSize)) || 10;
    const wrapPx = (this.gridWrap && this.gridWrap.clientWidth) || (typeof window !== 'undefined' && window.innerWidth) || 1920;
    const usable = Math.max(158, wrapPx / rem - PAD_LEFT - PAD_RIGHT);
    const setting = state.settings.libraryColumns;
    const manual = typeof setting === 'number' ? setting : Number(setting);
    const cols = Number.isInteger(manual) && manual >= 5 && manual <= 12
      ? manual
      : clamp(Math.floor((usable + GAP + 0.05) / (DEFAULT_TILE + GAP)), DEFAULT_COLS, 12);
    const tile = Math.min(DEFAULT_TILE, Math.max(12, Math.floor(((usable - (cols - 1) * GAP) / cols) * 100) / 100));
    return { cols, tile, pitch: tile + GAP };
  }

  applyGridLayout() {
    const { cols, tile, pitch } = this.gridLayout();
    const changed = cols !== this.cols || tile !== this.tileSize;
    this.cols = cols;
    this.tileSize = tile;
    this.pitch = pitch;
    if (this.grid) {
      this.grid.style.setProperty('--lib-cols', String(cols));
      this.grid.style.setProperty('--lib-tile', `${tile}rem`);
    }
    return changed;
  }

  allTabs() {
    return [
      { key: 'game', label: 'Your Collection' },
      { key: 'favorites', label: 'Favorites' },
      { key: 'media', label: 'Media' },
      ...getCollections().map((c) => ({ key: c.id, label: c.name, raw: true })),
      { key: 'hidden', label: 'Hidden' },
    ];
  }

  rebuildTabs() {
    this.tabsList = this.allTabs();
    if (!this.tabsList.some((x) => !x.action && x.key === this.tab)) this.tab = 'game';
    this.tabEls = this.tabsList.map((tab, i) => {
      const lbl = tab.raw ? tab.label : t(tab.label);
      const el = h('button', {
        class: 'lib-tab fx',
        'aria-label': lbl,
        html: `<span class="lib-tab-name">${escapeHtml(lbl)}</span><span class="lib-tab-name sel" aria-hidden="true">${escapeHtml(lbl)}</span>`,
        onclick: () => {
          this.setZone('tabs', i, true, 'mouse');
          this.setTab(tab.key);
        },
        onmouseenter: () => mouseActive() && this.setZone('tabs', i, true, 'mouse'),
        oncontextmenu: (e) => {
          if (!tab.key.startsWith('col_')) return;
          e.preventDefault();
          this.setZone('tabs', i, true, 'mouse');
          this.openCollectionMenu(tab.key, e.currentTarget);
        },
      });
      if (tab.key === 'hidden') el.style.display = state.games.some((g) => g.hidden) || this.tab === 'hidden' ? '' : 'none';
      return el;
    });
    this.tabNav = new FocusList(this.tabEls);
    if (this.tabsNavEl) this.tabsNavEl.replaceChildren(...this.tabEls);
  }

  async openCollectionMenu(colId, anchor) {
    const col = getCollections().find((c) => c.id === colId);
    if (!col) return;
    const act = await optionsMenu({
      title: col.name,
      anchor,
      items: [
        { value: 'rename', label: 'Rename Collection', icon: 'edit' },
        { value: 'delete', label: 'Delete Collection', icon: 'trash', danger: true },
      ],
    });
    if (!act) return;
    if (act.value === 'rename') {
      const nm = await textDialog({ title: 'Rename Collection', value: col.name, capitalize: true });
      if (nm && nm.trim()) renameCollection(col.id, nm);
    } else if (act.value === 'delete') {
      const ok = await optionsMenu({ title: t('Delete {name}?', { name: col.name }), anchor, items: [{ value: 'yes', label: 'Delete', icon: 'trash', danger: true }, { value: 'no', label: 'Cancel' }] });
      if (ok && ok.value === 'yes') {
        if (this.tab === col.id) this.setTab('game');
        deleteCollection(col.id);
      }
    }
  }

  async promptCreateCollection() {
    sfx.select();
    const name = await textDialog({ title: 'Create Collection', placeholder: t('Collection name'), capitalize: true });
    if (!name || !name.trim()) return;
    const col = createCollection(name);
    if (col) {
      this.rebuildTabs();
      this.setTab(col.id);
      const idx = this.tabsList.findIndex((x) => x.key === col.id);
      if (idx >= 0) this.tabNav.set(idx, { silent: true });
    }
  }

  build() {
    this.tabsNavEl = h('nav', { class: 'lib-tabs' });
    this.rebuildTabs();

    this.filterBtn = h('button', {
      class: 'lib-filter fx',
      title: 'Sort and filter',
      html: icon('sort'),
      onclick: () => {
        this.setZone('filter', null, true);
        this.openFilterMenu();
      },
      onmouseenter: () => mouseActive() && this.setZone('filter', null, true),
    });

    this.grid = h('div', { class: 'lib-grid' });
    // Over the covers, as on the PS5: how many, and the order.
    this.countAll = h('span', { class: 'lc-all' });
    this.countSort = h('span', { class: 'lc-sort' });
    this.countEl = h('div', { class: 'lib-count' }, this.countAll, this.countSort);
    this.grid.append(this.countEl);
    this.gridWrap = h('div', { class: 'lib-grid-wrap' }, this.grid);
    this.empty = h('div', { class: 'lib-empty' });
    this.gridWrap.addEventListener(
      'wheel',
      (e) => {
        const now = performance.now();
        if (now - (this.lastWheel || 0) < 90) return;
        this.lastWheel = now;
        this.setZone('grid', null, true);
        this.moveGrid(e.deltaY > 0 ? this.cols : -this.cols, true);
      },
      { passive: true }
    );

    this.el = h(
      'section',
      { class: 'view lib-view' },
      h(
        'header',
        { class: 'lib-header' },
        h('div', { class: 'lib-badge', html: icon('psLibrary') }),
        h('div', { class: 'lib-title', text: t('Game Library') })
      ),
      this.tabsNavEl,
      this.filterBtn,
      this.gridWrap,
      this.empty
    );
  }

  /* ---------------------------------------------------------------- */

  /** The covers a tab shows (with the filters that are set), in order. */
  list(tab = this.tab) {
    let list;
    if (tab === 'favorites') list = state.games.filter((g) => g.favorite);
    else if (tab === 'hidden') list = state.games.filter((g) => g.hidden);
    else if (tab && tab.startsWith('col_')) {
      const col = getCollections().find((c) => c.id === tab);
      const ids = new Set(col && Array.isArray(col.gameIds) ? col.gameIds : []);
      list = state.games.filter((g) => !g.hidden && ids.has(g.id));
    } else list = gamesIn(tab);
    if (this.installFilter !== 'all') list = list.filter((g) => isInstalled(g) === (this.installFilter === 'installed'));
    if (this.source !== 'all') {
      list = list.filter((g) => {
        const src = sourceLabel(g);
        if (this.source === 'steam') return src === 'STEAM';
        if (this.source === 'epic') return src === 'EPIC';
        if (this.source === 'lutris') return src === 'LUTRIS';
        if (this.source === 'xbox') return src === 'XBOX';
        if (this.source === 'ubisoft') return src === 'UBISOFT';
        if (this.source === 'gog') return src === 'GOG';
        if (this.source === 'switch') return src === 'SWITCH';
        if (this.source === 'switch2') return src === 'SWITCH 2';
        if (this.source === 'playstation') return g.source === 'emulator' && /^ps\d$/.test(g.platform || '');
        if (this.source === 'gcwii') return g.source === 'emulator' && (g.platform === 'gc' || g.platform === 'wii');
        if (this.source === 'wiiu') return g.source === 'emulator' && g.platform === 'wiiu';
        return src === 'PC';
      });
    }
    return sortGames(list, this.sort);
  }

  render(keep = false, entering = false, morph = false) {
    this.applyGridLayout();
    const prevId = keep && this.games[this.gridIndex] ? this.games[this.gridIndex].id : null;
    const list = this.list();
    const showHidden = this.tab === 'hidden' || state.games.some((g) => g.hidden);
    const sig = `${this.tab}|${showHidden}|${this.sort}|${this.source}|${this.installFilter}|${state.settings.tileStyle}|${this.cols}|${this.tileSize}|` + list.map((g) => `${g.id}:${g.artVersion}:${g.name}:${g.favorite}:${isRunning(g)}:${isInstalled(g)}`).join(',');
    this.games = list;
    if ((keep || (morph && list.length)) && sig === this.renderSig) {
      // The grid can be reused, but the settings, play time and downloads
      // behind its buttons may have changed while a game page was open.
      updateTileDownloads(this.grid);
      if (entering) {
        if (!keep) {
          this.grid.classList.remove('stagger');
          this.setGridIndex(0, true);
        } else this.scrollToFocus(true);
        this.applyZone();
      }
      return;
    }
    this.renderSig = sig;
    this.dropTiles();

    const tabsList = this.tabsList || this.allTabs();
    this.tabEls.forEach((el, i) => {
      const tab = tabsList[i];
      if (!tab) return;
      el.classList.toggle('active', !tab.action && tab.key === this.tab);
      if (tab.key === 'hidden') el.style.display = showHidden ? '' : 'none';
    });
    this.filterBtn.classList.toggle('filtered', this.source !== 'all' || this.installFilter !== 'all');

    this.countAll.textContent = t('All: {n}', { n: this.games.length });
    this.countSort.textContent = t('Sort by: {sort}', { sort: t(this.sortLabel()) });
    this.countEl.style.display = this.games.length ? '' : 'none';

    const n = this.games.length;
    let idx = prevId ? this.games.findIndex((g) => g.id === prevId) : 0;
    if (idx < 0) idx = clamp(this.gridIndex || 0, 0, Math.max(0, n - 1));
    this.gridIndex = idx;
    // Home already has its own slide-in. Only stagger the tiles mounted
    // for other entrances, never rows created later during scrolling.
    clearTimeout(this.staggerTimer);
    this.grid.classList.toggle('stagger', !keep && !morph);
    if (!keep && !morph) {
      this.staggerTimer = setTimeout(() => this.grid.classList.remove('stagger'), 1100);
    }
    if (!n && this.zone === 'grid') {
      // Nothing to focus in it: the tab row has the focus, but quietly (no ring,
      // L1 / R1 still switch), as after switching with them.
      this.zone = 'tabs';
      this.tabsRing = false;
      this.tabsByPad = false;
    }

    this.empty.style.display = n ? 'none' : '';
    const isCol = this.tab && this.tab.startsWith('col_');
    this.empty.innerHTML = n
      ? ''
      : `<div class="le-icon">${icon(this.tab === 'favorites' ? 'star' : this.tab === 'media' ? 'music' : isCol ? 'folder' : 'library')}</div>
         <div class="le-title">${escapeHtml(t(
           this.tab === 'favorites' ? 'No favorites yet' : this.tab === 'media' ? 'No media apps' : this.tab === 'hidden' ? 'Nothing hidden' : isCol ? 'No games in this collection' : this.source !== 'all' ? 'No games from this source' : 'Your library is empty'
         ))}</div>
         <div class="le-text">${escapeHtml(t(
           this.tab === 'favorites'
             ? 'Press Favorite on any game to pin it here.'
             : this.tab === 'media'
               ? 'Use Options › Move to Media on any entry.'
               : 'Add a folder of game shortcuts or scan Steam and Epic Games.'
         ))}</div>`;
    this.scrollToFocus(true);
    this.applyZone();
  }

  makeTile(i) {
    const g = this.games[i];
    return h(
      'button',
      {
        class: `lib-tile fx${isInstalled(g) ? '' : ' not-installed'}`,
        style: { top: `${8.6 + Math.floor(i / this.cols) * this.pitch}rem`, left: `${PAD_LEFT + (i % this.cols) * this.pitch}rem` },
        onclick: () => {
          this.setZone('grid', null, true);
          this.setGridIndex(i);
          this.openGame(this.games[i]);
        },
        onmouseenter: () => {
          if (mouseActive()) {
            this.setZone('grid', null, true);
            this.setGridIndex(i);
          }
        },
      },
      h(
        'div',
        { class: 'lt-art' },
        this.previewHome?.takePreviewCover(g, i) || tileArt(g, undefined, false),
        h(
          'div',
          { class: 'lt-info' },
          h('span', { class: 'lt-badge', text: sourceLabel(g) }),
          h('span', { class: 'lt-name', text: g.name })
        ),
        g.favorite ? h('div', { class: 'lt-fav', html: icon('starFill') }) : null,
        isInstalled(g) ? null : h('div', { class: 'lt-cloud', title: t('Not installed'), html: icon('download') }),
        isRunning(g) ? h('div', { class: 'tile-running' }) : null,
        g.steamAppId || g.source === 'epic' ? tileDownload(g) : null
      )
    );
  }

  get currentTile() {
    return this.tiles.get(this.gridIndex);
  }

  setGridIndex(i, instant = false) {
    if (i < 0 || i >= this.games.length || (i === this.gridIndex && !instant)) return;
    this.currentTile?.classList.remove('focused');
    const changedRow = Math.floor(i / this.cols) !== Math.floor(this.gridIndex / this.cols);
    this.gridIndex = i;
    if (instant || changedRow) this.scrollToFocus(instant);
    if (this.zone === 'grid') this.currentTile?.classList.add('focused');
  }

  scrollToFocus(instant = false) {
    const row = Math.floor(this.gridIndex / this.cols);
    // Keep focus on the second visible row. Express both scroll and tile
    // positions in rem so a focus change never needs to measure layout.
    const first = Math.max(0, row - 1);
    const offset = row ? 6 + first * this.pitch : 0;
    this.mountRows(first, instant);
    const transform = offset ? `translateY(${-offset}rem)` : '';
    if (!instant && this.grid.style.transform === transform) return;
    if (instant && !transform && !this.grid.style.transform) return;
    if (instant) this.grid.style.transition = 'none';
    this.grid.style.transform = transform;
    if (instant) {
      void this.grid.offsetWidth;
      this.grid.style.transition = '';
    }
  }

  // Keep the visible rows plus a row on either side. The outgoing buttons
  // and canvases stay through the scroll, bounded even under held input.
  mountRows(first, instant) {
    const start = Math.max(0, first - 1) * this.cols;
    const end = Math.min(this.games.length, (first + this.visibleRows + 1) * this.cols);
    const runway = instant ? 0 : 4 * this.cols;
    this.dropTiles(start - runway, end + runway);
    const stagger = this.grid.classList.contains('stagger');
    for (let i = start; i < end; i++) {
      if (this.tiles.has(i)) continue;
      const el = this.makeTile(i);
      if (stagger) {
        if (instant) el.style.setProperty('--i', Math.min(i - start, 20));
        else el.style.animation = 'none';
      }
      this.tiles.set(i, el);
      this.grid.append(el);
    }
    if (!instant) this.tileTimer = setTimeout(() => this.dropTiles(start, end), 650);
  }

  dropTiles(start = 0, end = 0) {
    clearTimeout(this.tileTimer);
    for (const [i, el] of this.tiles) {
      if (i >= start && i < end) continue;
      el.remove();
      for (const c of el.querySelectorAll('canvas')) c.width = c.height = 0;
      this.tiles.delete(i);
    }
  }

  /** sound: 'tab' (L1 / R1, a click, as Home's Games / Media), or null when the caller already played one. */
  setTab(key, sound = 'tab') {
    if (key === this.tab) return;
    this.tab = key;
    this.tabEls[this.tabsList.findIndex(t => t.key === key)]?.scrollIntoView({block:'nearest',inline:'nearest'});
    try { localStorage.setItem('ps5.lib.tab', key); } catch {}
    if (sound) sfx[sound]();
    this.gridIndex = 0;
    this.render();
  }

  /**
   * how: 'pad' (moved there with the controller or keys: the ring, and L1 / R1
   * leave the tab row alone), 'mouse' (pointed at: the ring only) or 'auto'.
   */
  setZone(zone, index = null, silent = false, how = 'pad') {
    this.tabsRing = zone === 'tabs' && how !== 'auto';
    this.tabsByPad = zone === 'tabs' && how === 'pad';
    if (zone === 'grid' && !this.games.length) return;
    const changed = zone !== this.zone;
    this.zone = zone;
    if (index !== null && zone === 'tabs') this.tabNav.set(index, { silent: true });
    if (changed && !silent) sfx.move();
    this.applyZone();
  }

  applyZone() {
    this.tabNav.blur();
    this.filterBtn.classList.remove('focused');
    this.currentTile?.classList.remove('focused');
    if (this.zone === 'tabs') this.tabsRing && this.tabNav.refocus();
    else if (this.zone === 'filter') this.filterBtn.classList.add('focused');
    else this.currentTile?.classList.add('focused');
  }

  visibleTabIndex(d) {
    let i = this.tabNav.index;
    do {
      i += d;
    } while (i >= 0 && i < this.tabEls.length && this.tabEls[i].style.display === 'none');
    return i;
  }

  focusActiveTab() {
    const tabsList = this.tabsList || this.allTabs();
    this.tabNav.set(
      Math.max(0, tabsList.findIndex((x) => !x.action && x.key === this.tab)),
      { silent: true }
    );
    this.setZone('tabs');
  }

  moveGrid(delta, fromWheel = false) {
    const c = this.cols;
    const n = this.games.length;
    const i = this.gridIndex;
    let ni = i + delta;
    if (delta === -1 && i % c === 0) {
      if (!fromWheel) this.setZone('filter');
      return;
    }
    if (Math.abs(delta) === 1 && Math.floor(ni / c) !== Math.floor(i / c)) ni = -1;
    if (delta > 1 && ni >= n && Math.floor(i / c) < Math.floor((n - 1) / c)) ni = n - 1;
    if (ni < 0 || ni >= n) {
      if (delta === -c && !fromWheel) {
        this.focusActiveTab();
        return;
      }
      if (!fromWheel) {
        sfx.bump();
        rumble(0.3, 40, { ui: true });
        bump(this.currentTile, delta === 1 ? 'right' : delta === -1 ? 'left' : delta > 0 ? 'down' : 'up');
      }
      return;
    }
    this.setGridIndex(ni);
    sfx.move();
  }

  openGame(g) {
    sfx.select();
    this.router.open('hub', { id: g.id });
  }

  async openFilterMenu() {
    sfx.select();
    // The PS5's panel beside the button: Sort by, then Filters (the Media Gallery has the same).
    await filterPanel({
      anchor: this.filterBtn,
      rows: () => [
        {
          type: 'value',
          label: 'Sort by',
          value: () => SORTS.find((s) => s.value === this.sort).label,
          run: async (el) => {
            const choice = await optionsMenu({ anchor: el, index: SORTS.findIndex((s) => s.value === this.sort), items: SORTS.map((s) => ({ ...s, checked: s.value === this.sort })) });
            if (choice && choice.value !== this.sort) {
              this.sort = choice.value;
              this.render();
              await setSetting('librarySort', this.sort);
            }
          },
        },
        { type: 'divider' },
        { type: 'header', label: 'Filters' },
        {
          type: 'value',
          label: 'Source',
          value: () => (this.source === 'all' ? '' : this.sources.find((s) => s.value === this.source).label),
          run: async (el) => {
            const choice = await optionsMenu({ anchor: el, index: this.sources.findIndex((s) => s.value === this.source), items: this.sources.map((s) => ({ ...s, checked: s.value === this.source })) });
            if (choice && choice.value !== this.source) {
              this.source = choice.value;
              try { localStorage.setItem('ps5.lib.source', this.source); } catch {}
              this.render();
            }
          },
        },
        {
          type: 'value',
          label: 'Installed',
          value: () => (this.installFilter === 'all' ? '' : INSTALL_FILTERS.find((f) => f.value === this.installFilter).label),
          run: async (el) => {
            const choice = await optionsMenu({ anchor: el, index: INSTALL_FILTERS.findIndex((f) => f.value === this.installFilter), items: INSTALL_FILTERS.map((f) => ({ ...f, checked: f.value === this.installFilter })) });
            if (choice && choice.value !== this.installFilter) {
              this.installFilter = choice.value;
              try { localStorage.setItem('ps5.lib.installFilter', this.installFilter); } catch {}
              this.render();
            }
          },
        },
        {
          type: 'button',
          label: 'Reset Filters',
          disabled: () => this.source === 'all' && this.installFilter === 'all',
          run: () => {
            this.source = 'all';
            this.installFilter = 'all';
            try { localStorage.setItem('ps5.lib.source', 'all'); localStorage.setItem('ps5.lib.installFilter', 'all'); } catch {}
            this.render();
          },
        },
        { type: 'divider' },
        { type: 'value', label: 'Add Games', run: (el, close) => addGamesMenu(el, close) },
        { type: 'value', label: 'Create Collection', run: async (el, close) => { close(); await this.promptCreateCollection(); } },
        ...(getCollections().length ? [{ type: 'value', label: 'Manage Collections…', run: async (el, close) => {
          close();
          const cols = getCollections();
          const pick = await optionsMenu({ title: 'Manage Collections', anchor: this.filterBtn, items: cols.map((c) => ({ value: c.id, label: c.name })) });
          if (pick) await this.openCollectionMenu(pick.value, this.filterBtn);
        } }] : []),
        ...(this.tab && this.tab.startsWith('col_') ? [
          { type: 'value', label: 'Rename Collection', run: async (el, close) => {
            close();
            const cur = getCollections().find((c) => c.id === this.tab);
            const nm = await textDialog({ title: 'Rename Collection', value: cur ? cur.name : '', capitalize: true });
            if (nm && nm.trim()) renameCollection(this.tab, nm);
          } },
          { type: 'button', label: 'Delete Collection', run: (el, close) => { close(); this.openCollectionMenu(this.tab, this.tabNav.current); } },
        ] : []),
      ],
    });
  }

  handle(action) {
    // L1 / R1 switch tabs from the content, not while the tab row itself has the focus (PS5).
    if ((action === 'l1' || action === 'r1') && this.zone === 'tabs' && this.tabsByPad) return true;
    if (action === 'l1' || action === 'r1') {
      const ni = this.visibleTabIndex(action === 'l1' ? -1 : 1);
      if (ni >= 0 && ni < this.tabEls.length) {
        this.tabNav.set(ni, { silent: true });
        this.setTab(this.tabsList[ni].key);
        // Left quietly on the tab row by an empty tab: back to the covers once there are some.
        if (this.zone === 'tabs' && !this.tabsRing && this.games.length) this.setZone('grid', null, true, 'auto');
      } else sfx.bump();
      return true;
    }
    if (this.zone === 'tabs') {
      // On the tab row without its ring (after L1 / R1 to an empty tab): moving along it shows it.
      if ((action === 'left' || action === 'right') && !this.tabsRing) {
        this.tabsRing = this.tabsByPad = true;
        this.tabNav.refocus();
      }
      if (action === 'left' || action === 'right') {
        const ni = this.visibleTabIndex(action === 'left' ? -1 : 1);
        const tabsList = this.tabsList || this.allTabs();
        if (ni >= 0 && ni < this.tabEls.length) {
          this.tabNav.set(ni);
          sfx.move();
          if (!tabsList[ni].action) this.setTab(tabsList[ni].key, null);
        } else sfx.bump();
      } else if (action === 'confirm') {
        const tabsList = this.tabsList || this.allTabs();
        const chosen = tabsList[this.tabNav.index];
        if (chosen) this.setTab(chosen.key);
      } else if (action === 'options') {
        const tabsList = this.tabsList || this.allTabs();
        const chosen = tabsList[this.tabNav.index];
        if (chosen && chosen.key.startsWith('col_')) this.openCollectionMenu(chosen.key, this.tabNav.current);
      }
      else if (action === 'down') {
        if (this.games.length) this.setZone('grid');
        else this.setZone('filter');
      } else if (action === 'up') {
        // Up from the tabs: back to Home's tile, as the way in, backwards.
        if (this.entryFrom && this.router.stack[this.router.stack.length - 2] === 'home') this.exitToHome();
        else sfx.bump();
      }
      else return false;
      return true;
    }
    if (this.zone === 'filter') {
      if (action === 'confirm') this.openFilterMenu();
      else if (action === 'right') {
        if (this.games.length) {
          // Return to the first cover of the row that is in view.
          const row = Math.floor(this.gridIndex / this.cols);
          this.setGridIndex(row * this.cols);
          this.setZone('grid');
        } else sfx.bump();
      } else if (action === 'up') this.focusActiveTab();
      else if (action === 'left' || action === 'down') sfx.bump();
      else return false;
      return true;
    }
    const g = this.games[this.gridIndex];
    switch (action) {
      case 'left':
        this.moveGrid(-1);
        return true;
      case 'right':
        this.moveGrid(1);
        return true;
      case 'up':
        this.moveGrid(-this.cols);
        return true;
      case 'down':
        this.moveGrid(this.cols);
        return true;
      case 'confirm':
        if (g) this.openGame(g);
        return true;
      case 'x':
        if (g) launchGame(g, { from: this.currentTile });
        return true;
      case 'y':
        if (g) {
          sfx.toggle();
          api.updateGame(g.id, { favorite: !g.favorite });
        }
        return true;
      case 'options':
        if (g) gameOptions(g, this.currentTile);
        return true;
    }
    return false;
  }

  sortLabel() {
    return (SORTS.find((s) => s.value === this.sort) || SORTS[0]).label;
  }

  /** What Home shows under its Game Library tile: this view's first covers, as it will open. */
  preview(n = 10) {
    const games = this.list('game');
    return { games: games.slice(0, n), total: games.length, sort: this.sortLabel() };
  }

  // Reverse of Home's takePreviewCover. Only the matching slide back to
  // Home can take the covers. Normal Back still cross-fades both views.
  takeCover(game, i) {
    if (this.active || !this.exiting || this.games[i] !== game) return null;
    const tile = this.tiles.get(i);
    if (!tile) return null;
    this.tiles.delete(i);
    tile.remove();
    return tile.querySelector('.tile-art');
  }

  /**
   * Coming from Home's Game Library tile (PS5, measured from a video): no
   * screen change; the covers under the tile slide up into place (0.22 s),
   * the tile's mark shrinks into the corner badge and its name follows, the
   * sort button comes in, and the tabs last (0.38 s on).
   */
  playEntry(from) {
    this.entryFrom = from;
    const el = this.el;
    const ease = 'cubic-bezier(0.25, 0.7, 0.3, 1)';
    const fly = (node, rect, { scale = true } = {}) => {
      if (!node || !rect || !rect.width) return;
      const r = node.getBoundingClientRect();
      if (!r.width) return;
      const s = scale ? rect.width / r.width : 1;
      const dx = rect.left + rect.width / 2 - (r.left + r.width / 2);
      const dy = rect.top + rect.height / 2 - (r.top + r.height / 2);
      node.animate([{ transform: `translate(${dx}px, ${dy}px) scale(${s})` }, { transform: 'none' }], { duration: 220, easing: ease });
    };
    fly(el.querySelector('.lib-badge'), from.tile);
    fly(el.querySelector('.lib-title'), from.title, { scale: false });
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    this.gridWrap.animate([{ transform: `translateY(${11.2 * rem}px)` }, { transform: 'none' }], { duration: 220, easing: ease });
    this.filterBtn.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, delay: 60, easing: 'linear', fill: 'backwards' });
    el.querySelector('.lib-tabs').animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, delay: 380, easing: 'linear', fill: 'backwards' });
    clearTimeout(this.entryTimer);
    // (With it the usual screen change goes too: it would start over now.)
    this.entryTimer = setTimeout(() => el.classList.remove('from-home', 'anim-in'), 650);
  }

  /**
   * Back to Home's Game Library tile (Up from the tabs): the way in, backwards.
   * The covers slide down to where Home previews them, the badge and name go
   * back to the tile and its name, the tabs and sort button fade; then Home
   * takes over in place (its preview is where the covers are).
   */
  exitToHome() {
    if (this.exiting) return;
    this.exiting = true;
    sfx.move();
    const from = this.entryFrom;
    const ease = 'cubic-bezier(0.25, 0.7, 0.3, 1)';
    const ms = 220;
    // The covers from the top, as Home shows them.
    this.setGridIndex(0, true);
    this.applyZone();
    const anims = [];
    const fly = (node, rect, { scale = true } = {}) => {
      if (!node || !rect || !rect.width) return;
      const r = node.getBoundingClientRect();
      if (!r.width) return;
      const s = scale ? rect.width / r.width : 1;
      const dx = rect.left + rect.width / 2 - (r.left + r.width / 2);
      const dy = rect.top + rect.height / 2 - (r.top + r.height / 2);
      anims.push(node.animate([{ transform: 'none' }, { transform: `translate(${dx}px, ${dy}px) scale(${s})` }], { duration: ms, easing: ease, fill: 'forwards' }));
    };
    fly(this.el.querySelector('.lib-badge'), from.tile);
    fly(this.el.querySelector('.lib-title'), from.title, { scale: false });
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    anims.push(this.gridWrap.animate([{ transform: 'none' }, { transform: `translateY(${11.2 * rem}px)` }], { duration: ms, easing: ease, fill: 'forwards' }));
    for (const node of [this.filterBtn, this.el.querySelector('.lib-tabs')]) anims.push(node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 100, easing: 'linear', fill: 'forwards' }));
    this.exitAnimations = anims;
    this.exitTimer = setTimeout(() => {
      // Another view may already have taken over during the reverse animation.
      if (this.active) this.router.back({ morph: true, fromLibrary: true });
    }, ms);
  }

  show(params = {}, dir) {
    this.finishExit();
    // From Home's tile: no screen change (see playEntry); set before anything measures.
    if (params.fromHome) this.el.classList.add('from-home');
    // Opened some other way: Up from the tabs has no tile to go back to.
    else if (dir !== 'back' && dir !== 'same') this.entryFrom = null;
    this.active = true;
    const keep = dir === 'back' || !!params.keep;
    this.rebuildTabs();
    const tabsList = this.tabsList || this.allTabs();
    if (params.tab && params.tab !== this.tab && tabsList.some((tab) => !tab.action && tab.key === params.tab)) this.tab = params.tab;
    if (params.sort && SORTS.some((s) => s.value === params.sort)) this.sort = params.sort;
    if (!keep || params.tab) {
      this.tabNav.set(Math.max(0, tabsList.findIndex((tab) => !tab.action && tab.key === this.tab)), { silent: true });
    }
    if (!keep) this.zone = 'grid';
    clearTimeout(this.tileTimer);
    this.previewHome = params.fromHome && this.router.views.home;
    this.render(keep, true, !!params.fromHome);
    this.previewHome = null;
    if (params.fromHome) this.playEntry(params.fromHome);
  }

  finishExit() {
    clearTimeout(this.exitTimer);
    this.exitAnimations?.forEach((a) => a.cancel());
    this.exitAnimations = null;
    this.exiting = false;
  }

  hide() {
    clearTimeout(this.entryTimer);
    this.el.classList.remove('from-home');
    clearTimeout(this.exitTimer);
    if (this.exiting) this.exitTimer = setTimeout(() => this.finishExit(), 200);
    clearTimeout(this.tileTimer);
    this.tileTimer = setTimeout(() => this.dropTiles(), 500);
    this.active = false;
  }
}

LibraryView.prototype.cols = DEFAULT_COLS;
LibraryView.prototype.tileSize = DEFAULT_TILE;
LibraryView.prototype.pitch = DEFAULT_TILE + GAP;

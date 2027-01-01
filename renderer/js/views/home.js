// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Home screen: top bar, game carousel (selected tile is larger), hero art and
// the game hub content beneath it.

import { h, debounce, bump, replayClass, sleep } from '../util.js';
import { icon } from '../icons.js';
import { state, on, emit, homeGames, gamesIn, artUrl, sourceLabel, api } from '../state.js';
import { sfx } from '../sound.js';
import { rumble, mouseActive } from '../input.js';
import { FocusList } from '../ui/overlay.js';
import { markTabs } from '../ui/tabs.js';
import { heroBg } from '../ui/herobg.js';
import { tileArt, specialArt } from '../ui/tiles.js';
import { HubPanel, warmLogos } from '../ui/gamehub.js';
import { tileDownload, updateTileDownloads } from '../ui/downloads.js';
import { launchGame, gameOptions, isRunning } from '../ui/gameactions.js';
import { optionsMenu } from '../ui/dialogs.js';
import { openAllTrophies } from '../ui/achievements.js';
import { askExit } from '../power.js';
import { avatarHtml } from '../ui/avatar.js';
import { sys, watchMedia, pollMedia, appName } from '../system.js';
import { t } from '../i18n.js';
import { addGameFolder } from '../ui/filebrowser.js';
import { themeFocus } from '../thememusic.js';
import { exploreBackground } from '../ps5media.js';
import { designArt, designBannerOn } from '../appearance.js';
import { storeFeatured, heroOf } from './store.js';

// The PS5's game row (NPXS40002, its "strand"): tiles 106 px, the focused one
// scaled 1.585 to 168 px; 8 px between two tiles (itemMargin), and 16.8 px
// either side of the focused one (its offsets: the neighbours move out by
// 106 / 1.585 / 2, and after it by 8 * 1.585 more, the focused one by 4 * 1.585).
const BIG = 16.8;
const SMALL = 10.6;
const GAP = 0.8;
const SEL_GAP = 1.678;
const ANCHOR = 17.4;

/**
 * A React Native Animated.spring from rest as a CSS easing: its step response
 * for stiffness k, damping c and mass m (the oscillator RN solves; neither
 * spring here overshoots), sampled into linear(). dur: until it's within
 * 0.05 % of the end.
 */
function springEase(k, c, m = 1) {
  const w0 = Math.sqrt(k / m);
  const z = c / (2 * Math.sqrt(k * m));
  const left = (t) => {
    if (z < 1) {
      const wd = w0 * Math.sqrt(1 - z * z);
      return Math.max(0, Math.exp(-z * w0 * t) * (Math.cos(wd * t) + ((z * w0) / wd) * Math.sin(wd * t)));
    }
    if (z === 1) return (1 + w0 * t) * Math.exp(-w0 * t);
    const s = w0 * Math.sqrt(z * z - 1);
    const r1 = -z * w0 + s;
    const r2 = -z * w0 - s;
    return (r2 * Math.exp(r1 * t) - r1 * Math.exp(r2 * t)) / (r2 - r1);
  };
  let dur = 0.1;
  while (left(dur) > 5e-4 && dur < 4) dur += 0.01;
  const n = 48;
  const pts = Array.from({ length: n + 1 }, (_, i) => (i === n ? 1 : +(1 - left((dur * i) / n)).toFixed(4)));
  const ok = typeof CSS !== 'undefined' && CSS.supports('transition-timing-function', 'linear(0, 1)');
  return { dur: +dur.toFixed(2), ease: ok ? `linear(${pts.join(', ')})` : 'cubic-bezier(0.25, 1, 0.5, 1)' };
}

// NPXS40002's spring presets (its SPRING_OPTIONS_SLOW / _SLOWER: overshoot
// clamped, native driver), for the build-in after logging in.
const SPRING_SLOW = springEase(130, 25);
const SPRING_SLOWER = springEase(100, 20);

export class HomeView {
  constructor(router) {
    this.router = router;
    this.name = 'home';
    this.usesHero = true;
    this.tab = 'game';
    this.items = [];
    this.sel = 0;
    this.zone = 'carousel';
    this.selByTab = { game: null, media: null };
    this.tileEls = new Map();
    this.build();
    this.updateHeroSoon = debounce(() => this.updateHero(), 110);
    // The last sideways move (+1 right, -1 left): the picture wipes in from that side (ui/herobg.js).
    this.heroDir = 0;
    this.lastSelAt = 0;

    on('games', () => this.refresh());
    on('media', () => {
      if (this.tab !== 'media') return;
      this.refresh();
      this.hub.tickNowPlaying();
      if (this.active && this.items[this.sel]?.type === 'nowplaying') this.updateHero();
    });
    this.mediaTick = null;
    on('sleep', () => this.syncMediaWatch());
    on('running', () => this.refresh());
    on('downloads', () => updateTileDownloads(this.carousel));
    on('settings', (k) => {
      if (k === null || ['homeCount', 'homeSort', 'homeGameTitle', 'tileStyle', 'libraryColumns', 'uiScale', 'profileName', 'avatar', 'homeStore'].includes(k)) this.refresh(true);
      else if (k === 'exploreBackground') this.updateHero();
      if (k === null || k === 'appearance' || k === 'designBanner') this.updateBanner();
    });
    on('appearance-art', () => this.updateBanner());
    this.updateBanner();
  }

  /*
   * A 30th Anniversary design's band across the top of Home (System ›
   * Appearance), as the PS5 places it: from the top left corner, 192rem wide
   * (its 1080p screen), behind the top bar and the tiles. Scrolling down to
   * the cards or Explore's widgets slides it up and fades it (css/home.css).
   */
  updateBanner() {
    const a = designBannerOn() ? designArt('header') : null;
    const b = this.banner;
    if (!a) {
      b.classList.remove('on');
      return;
    }
    const url = `url("${a.url}")`;
    if (b.dataset.url !== a.url) {
      // A new picture fades in once it has loaded.
      b.dataset.url = a.url;
      b.classList.remove('on');
      const img = new Image();
      img.onload = () => {
        if (b.dataset.url !== a.url) return;
        b.style.backgroundImage = url;
        b.style.setProperty('--ar', String(a.w / a.h));
        b.classList.add('on');
      };
      img.src = a.url;
    } else b.classList.add('on');
  }

  build() {
    // Each tab holds its name twice, plain and as when selected, in the same
    // spot: the tab is always as wide as the selected name (no resizing when
    // the selection moves), and the two cross-fade (see home.css).
    const tab = (id, name) =>
      h('button', { class: 'tb-tab fx', dataset: { tab: id }, 'aria-label': name }, h('span', { class: 'tb-tab-name', text: name }), h('span', { class: 'tb-tab-name sel', text: name, 'aria-hidden': 'true' }));
    this.tabs = [tab('game', t('Games')), tab('media', t('Media'))];
    this.searchBtn = h('button', { class: 'tb-icon fx', html: icon('tbSearch'), title: 'Search' });
    this.settingsBtn = h('button', { class: 'tb-icon fx', html: icon('tbSettings'), title: 'Settings' });
    this.profileBtn = h('button', { class: 'tb-icon tb-profile fx', title: 'Profile' });
    this.clockEl = h('div', { class: 'tb-clock', dataset: { clock: '' } });
    this.topItems = [...this.tabs, this.searchBtn, this.settingsBtn, this.profileBtn];
    this.topNav = new FocusList(this.topItems);
    this.topNav.blur();
    this.topItems.forEach((el, i) => {
      el.addEventListener('mouseenter', () => mouseActive() && this.focusZone('top', i, true));
      el.addEventListener('click', () => {
        this.focusZone('top', i, true);
        this.activateTop(i);
      });
    });

    this.topbar = h(
      'header',
      { class: 'topbar' },
      h('nav', { class: 'tb-tabs' }, ...this.tabs),
      h('div', { class: 'tb-right' }, this.searchBtn, this.settingsBtn, this.profileBtn, this.clockEl)
    );

    this.carousel = h('div', { class: 'carousel' });
    this.titleEl = h('div', { class: 'tile-title' });
    this.carousel.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const now = performance.now();
        if (now - (this.lastWheel || 0) < 80) return;
        this.lastWheel = now;
        this.focusZone('carousel');
        this.moveSel((e.deltaY || e.deltaX) > 0 ? 1 : -1);
      },
      { passive: false }
    );

    const deep = (z) => z === 'cards' || z === 'widgets';
    this.hub = new HubPanel({
      onFocusRequest: (zone, i, how) => {
        // Hovering must not scroll the page between the hero and the cards.
        if (how === 'hover' && deep(zone) !== deep(this.zone)) return;
        this.focusZone(zone, i, true);
      },
      onWidgetFocus: (i, how) => {
        if (how === 'hover' && this.zone !== 'widgets') return;
        this.focusZone('widgets', i, true);
      },
      openTV: () => this.openTV(),
      openView: (name, params) => this.router.open(name, params),
      openQuick: (id, tab) => this.router.quick && this.router.quick.openTo(id, tab),
      // Explore's Recently Played: its tile on Home, or its game hub when it isn't there.
      focusGame: (id) => {
        if (!this.focusGame(id)) this.router.open('hub', { id });
      },
      onDownloadsChanged: () => this.restoreFocusVisual(),
    });
    // Explore scrolled in (its widgets focused): its name top left, as on the PS5.
    this.exploreHead = h('div', { class: 'explore-head', html: `<span class="eh-icon">${icon('explore')}</span><span>${t('Explore')}</span>` });
    // A game's page scrolled in (its Play button or cards focused): its tile
    // small in the top-left corner with its name, as on the PS5 (syncHubDeep).
    this.gameHead = h('div', { class: 'game-head', 'aria-hidden': 'true' }, h('div', { class: 'gh-tile' }), h('span', { class: 'gh-name' }));

    // On the Game Library tile, as on the PS5: the library's own background
    // and, under the tile, its first covers where the library will have them
    // (11.2rem lower); Down goes in (enterLibrary).
    this.libBg = h('div', { class: 'home-libbg' });
    this.libPreview = h('div', { class: 'home-libpreview' });
    this.scroller = h('div', { class: 'home-scroller' }, this.carousel, this.titleEl, this.hub.el);
    this.banner = h('div', { class: 'home-banner' });
    this.el = h('section', { class: 'view home-view' }, this.libBg, this.banner, this.topbar, this.scroller, this.libPreview, this.exploreHead, this.gameHead);
    this.el.addEventListener(
      'wheel',
      (e) => {
        if (this.carousel.contains(e.target)) return;
        const now = performance.now();
        if (now - (this.lastPageWheel || 0) < 350) return;
        this.lastPageWheel = now;
        const explore = this.items[this.sel]?.type === 'explore';
        if (explore) {
          if (e.deltaY > 0 && this.zone !== 'widgets') this.focusZone('widgets');
          else if (e.deltaY < 0 && this.zone === 'widgets') this.focusZone('carousel');
        } else if (e.deltaY > 0 && this.zone !== 'cards' && this.hub.hasCards()) this.focusZone('cards', 0);
        else if (e.deltaY < 0 && this.zone === 'cards') this.focusZone('actions', 0);
      },
      { passive: true }
    );
  }

  /* ---------------------------------------------------------------- */
  /* Data                                                              */
  /* ---------------------------------------------------------------- */

  buildItems() {
    const s = state.settings;
    const items = [];
    if (this.tab === 'game') {
      const list = homeGames('game');
      // Explore first, where Home starts (as on the PS5).
      items.push({ type: 'explore', key: 'explore' });
      // The Steam Store next to it, where the PS5 has PlayStation Store (when Steam is here).
      if ((state.info.steam || state.games.some((g) => g.source === 'steam')) && s.homeStore !== false) items.push({ type: 'store', key: 'store' });
      if (!state.games.length) items.push({ type: 'add', key: 'add' });
      for (const g of list) items.push({ type: 'game', key: `g:${g.id}`, game: g });
    } else {
      const list = homeGames('media');
      items.push({ type: 'youtube', key: 'youtube' });
      if (sys.media && sys.media.active) items.push({ type: 'nowplaying', key: 'nowplaying' });
      for (const g of list) items.push({ type: 'game', key: `g:${g.id}`, game: g });
    }
    items.push({ type: 'library', key: 'library' });
    return items;
  }

  defaultIndex(items) {
    const i = items.findIndex((it) => it.type === 'explore' || it.type === 'game' || it.type === 'add' || it.type === 'youtube' || it.type === 'nowplaying');
    return i >= 0 ? i : 0;
  }

  refresh(force = false, { selectedKey = null, instantLayout = false } = {}) {
    // A tab switch under way draws the new tab's tiles itself (showTab): an
    // update before that would show them early, on the tab's first tile.
    if (this.switchTimer) return;
    const prevKey = selectedKey ?? this.items[this.sel]?.key;
    const items = this.buildItems();
    const sig =
      items.map((i) => `${i.key}|${i.game ? `${i.game.artVersion}|${i.game.name}|${isRunning(i.game)}` : ''}`).join(',') +
      state.settings.tileStyle +
      (this.tab === 'media' && sys.media && sys.media.active ? `|${sys.media.app}|${sys.media.key}|${sys.artKey}` : '');
    // The library preview follows the games (a new sort, artwork).
    if (this.items[this.sel]?.type === 'library') this.renderLibraryPreview();
    if (!force && sig === this.sig) {
      // Keep game objects current even when Explore or Library has focus.
      // Preserve special tile identity for the pending Store preview.
      this.items = items.map((item, i) => item.game ? item : this.items[i]);
      // Data may still have changed (playtime etc.) — refresh hub quietly.
      const cur = this.items[this.sel];
      if (cur && cur.game) {
        const g = cur.game;
        const hubSig = JSON.stringify([g.name, g.meta, g.art, g.artVersion, g.playtime, g.steamPlaytime, g.lastPlayed, g.steamLastPlayed, g.launchCount, g.favorite, isRunning(g)]);
        if (hubSig !== this.hubSig) {
          this.hubSig = hubSig;
          this.hub.setItem(cur, { animate: false });
          this.restoreFocusVisual();
        }
      }
      return;
    }
    this.sig = sig;
    this.items = items;
    let idx = items.findIndex((i) => i.key === prevKey);
    if (idx < 0) idx = this.defaultIndex(items);
    this.sel = idx;
    this.renderTiles();
    this.layout(instantLayout);
    this.updateTitle(false);
    const cur = this.items[this.sel];
    this.hub.setItem(cur, { animate: cur && cur.key !== this.hubKey });
    this.hubKey = cur && cur.key;
    if (this.zone === 'cards' && !this.hub.hasCards()) this.zone = 'actions';
    // Another tab chosen from a game's page, on a tile without one.
    if (this.zone === 'actions' && ['explore', 'library', 'store'].includes(cur?.type)) this.zone = 'carousel';
    this.syncLibrary();
    this.restoreFocusVisual();
    this.updateHeroSoon();
    // The logos of the games on Home, decoded ahead (selecting one then doesn't wait for it).
    warmLogos(this.items.filter((i) => i.game).map((i) => artUrl(i.game, 'logo')));
    this.warmTiles();
    this.profileBtn.innerHTML = `${avatarHtml('tb-avatar')}<i class="tb-online"></i>`;
  }

  renderTiles() {
    const keep = new Map();
    const frag = document.createDocumentFragment();
    this.items.forEach((it, i) => {
      const sig = it.game
        ? `${it.game.artVersion}|${it.game.name}|${state.settings.tileStyle}|${isRunning(it.game)}`
        : it.type === 'nowplaying'
          ? `np|${sys.artKey}`
          : it.type;
      let el = this.tileEls.get(it.key);
      if (!el || el._sig !== sig) {
        const art =
          it.type === 'game'
            ? tileArt(it.game)
            : it.type === 'nowplaying'
              ? sys.art
                ? h('div', { class: 'tile-art cover' }, h('img', { class: 'ta-img', src: sys.art, alt: '' }))
                : specialArt('media')
              : specialArt(it.type);
        const inner = h('div', { class: 'tile-inner' }, art);
        el = h('div', { class: `tile tile-${it.type} fx` }, inner);
        if (it.game && isRunning(it.game)) el.append(h('div', { class: 'tile-running' }));
        if (it.game && (it.game.steamAppId || it.game.source === 'epic')) el.append(tileDownload(it.game));
        el._sig = sig;
        el.addEventListener('mouseenter', () => {
          if (mouseActive() && el._index === this.sel) this.focusZone('carousel', null, true);
        });
        el.addEventListener('click', () => this.onTileClick(el));
      }
      el._index = i;
      // Media updates can rebuild this row during tab entry. Keep an existing
      // tile's stagger intact; new tiles start relative to the current selection.
      if (!this.carousel.classList.contains('tab-in') || !el.style.getPropertyValue('--i')) {
        el.style.setProperty('--i', Math.abs(i - this.sel));
      }
      keep.set(it.key, el);
      frag.append(el);
    });
    this.carousel.innerHTML = '';
    this.carousel.append(frag);
    this.tileEls = keep;
  }

  /**
   * The art of tiles off the edge of the screen, loaded and decoded in idle
   * time. Otherwise the first scroll onto one (after start-up) decoded it while
   * the frame waited: a 150-200 ms hitch on that game (hitches.log).
   */
  warmTiles() {
    const imgs = [...this.carousel.querySelectorAll('.tile-art img')].filter((img) => !img._warm);
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 50));
    const next = () => {
      if (state.asleep) return;
      const img = imgs.shift();
      if (!img) return;
      img._warm = true;
      img.loading = 'eager';
      img
        .decode()
        .catch(() => {})
        .finally(() => idle(next));
    };
    idle(next);
  }

  onTileClick(el) {
    const i = el._index;
    if (i === this.sel && this.zone === 'carousel') {
      this.activateTile();
      return;
    }
    this.focusZone('carousel', null, true);
    this.select(i);
  }

  layout(instant = false) {
    const k = SMALL / BIG;
    this.items.forEach((it, i) => {
      const el = this.tileEls.get(it.key);
      if (!el) return;
      if (instant) el.style.transition = 'none';
      let x;
      let s = k;
      if (i === this.sel) {
        x = ANCHOR;
        s = 1;
      } else if (i > this.sel) x = ANCHOR + BIG + SEL_GAP + (i - this.sel - 1) * (SMALL + GAP);
      else x = ANCHOR - SEL_GAP - SMALL - (this.sel - i - 1) * (SMALL + GAP);
      el.style.transform = `translate3d(${x}rem,0,0) scale(${s})`;
      el.classList.toggle('sel', i === this.sel);
      el.classList.toggle('off', x < -SMALL || x > 260);
      el.classList.toggle('before', i < this.sel);
    });
    if (instant) {
      // Commit final positions before playing the shared tab-entry animation.
      void this.carousel.offsetWidth;
      this.tileEls.forEach((el) => (el.style.transition = ''));
    }
  }

  updateTitle(animate = true) {
    const it = this.items[this.sel];
    let html = '';
    if (it) {
      if (it.type === 'game') {
        const mode = state.settings.homeGameTitle;
        if (mode !== 'off') html = '<span class="tt-name"></span>';
        if (mode !== 'off' && mode !== 'title') html += '<span class="badge"></span>';
      } else if (it.type === 'nowplaying') html = `<span class="badge">${t('NOW PLAYING')}</span><span class="tt-name"></span>`;
      else html = '<span class="tt-name"></span>';
    }
    this.titleEl.innerHTML = html;
    if (it?.type === 'game') {
      const badge = this.titleEl.querySelector('.badge');
      if (badge) badge.textContent = sourceLabel(it.game);
    }
    const nameEl = this.titleEl.querySelector('.tt-name');
    if (nameEl) {
      nameEl.textContent =
        it.type === 'game'
          ? it.game.name
          : it.type === 'nowplaying'
            ? appName(sys.media && sys.media.app)
            : t({ library: 'Game Library', explore: 'Explore', store: 'Steam Store', add: 'Add Games', youtube: 'YouTube' }[it.type] || '');
    }
    // The title children are new on every selection, so their animation
    // restarts without flushing the entire carousel's pending layout.
    this.titleEl.classList.toggle('swap', animate);
  }

  updateHero() {
    if (!this.active) return;
    const it = this.items[this.sel];
    const dir = this.heroDir;
    this.heroDir = 0;
    this.el.classList.toggle('youtube-selected', it?.type === 'youtube');
    themeFocus(it && it.type === 'game' ? it.game : null);
    if (it && it.type === 'nowplaying') {
      heroBg.set(sys.art, { blur: true, dir });
      return;
    }
    // Explore: the PS5's Welcome Hub background chosen in Settings (when this copy has them).
    const ex = it && it.type === 'explore' ? exploreBackground(state.settings.exploreBackground) : null;
    if (ex) {
      heroBg.set(ex.url, { video: ex.video, poster: ex.poster, still: true, dir });
      return;
    }
    // Without one: the welcome screen's light and particles, not the theme's waves.
    if (it && it.type === 'explore') {
      heroBg.stage(true);
      return;
    }
    // The Steam Store: its first featured game's art (streamed from Steam), as the PS5's store tile shows a promotion.
    if (it && it.type === 'store') {
      heroBg.set(null, { dir });
      storeFeatured().then((list) => {
        const url = heroOf(list[0]);
        if (url && this.active && this.items[this.sel] === it) heroBg.set(url, { dir });
      });
      return;
    }
    const url = it && it.type === 'game' ? artUrl(it.game, 'hero') : null;
    heroBg.set(url, { dir });
  }

  /* ---------------------------------------------------------------- */
  /* Focus                                                             */
  /* ---------------------------------------------------------------- */

  select(i, { sound = true } = {}) {
    if (i < 0 || i >= this.items.length || i === this.sel) return false;
    this.heroDir = i > this.sel ? 1 : -1;
    this.sel = i;
    this.selByTab[this.tab] = this.items[i].key;
    if (sound) sfx.move();
    this.layout();
    this.updateTitle();
    const cur = this.items[i];
    this.hub.setItem(cur);
    this.hubKey = cur.key;
    this.syncLibrary();
    this.restoreFocusVisual();
    // The PS5 starts the swap with the move; quick moves after it wait for a pause.
    const now = performance.now();
    if (now - this.lastSelAt > 250) this.updateHero();
    else this.updateHeroSoon();
    this.lastSelAt = now;
    return true;
  }

  /** On the Game Library tile: its preview (see build). */
  syncLibrary() {
    const on = this.items[this.sel]?.type === 'library';
    if (on) this.renderLibraryPreview();
    this.el.classList.toggle('lib-on', on);
  }

  renderLibraryPreview() {
    const lib = this.router.views.library;
    if (!lib || !lib.preview) return;
    const layout = lib.gridLayout ? lib.gridLayout() : { cols: 5, tile: 29.6 };
    this.libPreview.style.setProperty('--lib-cols', String(layout.cols));
    this.libPreview.style.setProperty('--lib-tile', `${layout.tile}rem`);
    const p = lib.preview(layout.cols * 2);
    const sig = `${p.total}|${p.sort}|${state.settings.tileStyle}|${layout.cols}|${layout.tile}|` + p.games.map((g) => `${g.id}:${g.artVersion}:${g.name}`).join(',');
    if (sig === this.previewSig) return;
    this.previewSig = sig;
    this.previewGames = p.games;
    this.previewStyle = state.settings.tileStyle;
    this.libPreview.replaceChildren(
      h('div', { class: 'lib-count' }, h('span', { class: 'lc-all', text: t('All: {n}', { n: p.total }) }), h('span', { class: 'lc-sort', text: t('Sort by: {sort}', { sort: t(p.sort) }) })),
      ...p.games.map((g, i) => h('div', { class: 'lib-tile' }, h('div', { class: 'lt-art' }, lib.takeCover?.(g, i) || tileArt(g))))
    );
    this.libPreview.style.display = p.total ? '' : 'none';
  }

  // The preview and the first Library rows use identical cover sizes.
  // Hand over the actual pixels during the morph, including pending decodes.
  takePreviewCover(game, i) {
    if (this.active || this.previewStyle !== state.settings.tileStyle || this.previewGames?.[i] !== game) return null;
    const art = this.libPreview.children[i + 1]?.querySelector('.tile-art');
    if (art) this.previewSig = null;
    return art;
  }

  /** Down (or ✕) on the Game Library tile: into the library, its covers sliding up into place. */
  enterLibrary(by = 'confirm') {
    const tile = this.tileEls.get('library');
    const inner = tile && (tile.querySelector('.tile-inner') || tile);
    const name = this.titleEl.querySelector('.tt-name');
    // Down sounds as any move down; ✕ as a choice.
    if (by === 'down') sfx.move();
    else sfx.select();
    this.router.open('library', {
      tab: 'game',
      morph: true,
      fromHome: { tile: inner ? inner.getBoundingClientRect() : null, title: name ? name.getBoundingClientRect() : null },
    });
  }

  moveSel(d) {
    if (!this.select(this.sel + d)) {
      sfx.bump();
      rumble(0.3, 40, { ui: true });
      const el = this.tileEls.get(this.items[this.sel]?.key);
      // Edge feedback moves the outer tile; inner entry/press animations keep running.
      bump(el, d < 0 ? 'left' : 'right');
    }
  }

  focusZone(zone, index = null, fromMouse = false) {
    if (zone === 'cards' && !this.hub.hasCards()) return;
    if (zone === 'widgets' && !this.hub.explore) return;
    const changed = zone !== this.zone;
    this.zone = zone;
    if (zone === 'top' && index !== null) this.topNav.set(index, { silent: true });
    if (zone === 'actions' && index !== null) this.hub.actions.set(index);
    if (zone === 'cards' && index !== null) this.hub.cardNav.set(index);
    if (zone === 'widgets' && index !== null) this.hub.explore.set(index);
    if (changed && !fromMouse) sfx.move();
    this.restoreFocusVisual();
  }

  restoreFocusVisual() {
    const z = this.zone;
    this.topNav.blur();
    this.hub.actions.blur();
    this.hub.cardNav.blur();
    if (this.hub.explore) this.hub.explore.blur();
    this.tileEls.forEach((el) => el.classList.remove('focused'));
    if (z === 'top') this.topNav.refocus();
    else if (z === 'carousel') {
      const el = this.tileEls.get(this.items[this.sel]?.key);
      if (el) el.classList.add('focused');
    } else if (z === 'actions') this.hub.actions.refocus();
    else if (z === 'cards') this.hub.cardNav.refocus();
    else if (z === 'widgets' && this.hub.explore) this.hub.explore.refocus();

    this.syncHubDeep(z);
    this.el.classList.toggle('scrolled', z === 'cards');
    this.el.classList.toggle('explore-deep', z === 'widgets');
    this.syncTop();
    if (z !== 'widgets' && this.hub.explore) this.hub.explore.reset();
    heroBg.deep(z === 'cards');
    if (z !== 'top' && z !== 'carousel') this.endIntro();
    // (Only on a switch: it measures the names, and this runs on every move.)
    const isOn = (i) => this.tabs[i].dataset.tab === this.tab;
    if (this.tabs.some((el, i) => el.classList.contains('active') !== isOn(i))) markTabs(this.tabs, isOn);
  }

  /**
   * Down from a tile to its Play button, as on the PS5 (its video of it,
   * 2026-12-04): the tile shrinks into the top-left corner (8rem, 4.8rem in)
   * with its name beside it, while the top bar and the other tiles go up and
   * out and the page rises 15rem (css/home.css .hub-deep). All on the PS5's
   * default move, 0.3 s Blast. Back up, the same in reverse. The tile and the
   * name are copies that fly; the real ones stay hidden meanwhile.
   */
  syncHubDeep(z) {
    const it = this.items[this.sel];
    const want = (z === 'actions' || z === 'cards') && !!it && it.type !== 'explore' && it.type !== 'library' && it.type !== 'store';
    const was = this.el.classList.contains('hub-deep');
    if (want === was) {
      // Another tab chosen from a game's page: the corner shows its tile.
      if (want && it.key !== this.headKey) this.fillHead(it);
      return;
    }
    const moving = this.active && !document.body.classList.contains('reduce-motion');
    if (want) {
      this.fillHead(it);
      // Where they start: measured now, before anything moves.
      const inner = this.tileEls.get(it.key)?.querySelector('.tile-inner');
      const name = this.titleEl.querySelector('.tt-name');
      const from = {
        tile: inner && { rect: inner.getBoundingClientRect(), opacity: getComputedStyle(inner).opacity },
        name: name && { rect: name.getBoundingClientRect(), opacity: getComputedStyle(this.titleEl).opacity },
      };
      this.el.classList.add('hub-deep');
      if (moving) this.flyHead(from);
    } else {
      this.el.classList.remove('hub-deep');
      // Left while the tiles were still coming in (a new tab): they're in place
      // now, rather than going on with it under the tile flying back.
      this.carousel.classList.remove('tab-in');
      if (moving) this.flyHead(null);
    }
  }

  /** The copies in the corner: of this item's tile and name. */
  fillHead(it) {
    const [ghTile, ghName] = this.gameHead.children;
    const inner = this.tileEls.get(it.key)?.querySelector('.tile-inner');
    const name = this.titleEl.querySelector('.tt-name');
    const copy = inner ? inner.cloneNode(true) : null;
    // Composite tile art is drawn on canvases, which cloneNode leaves blank.
    if (copy) {
      const src = inner.querySelectorAll('canvas');
      copy.querySelectorAll('canvas').forEach((cv, i) => {
        try { cv.getContext('2d').drawImage(src[i], 0, 0); } catch { /* tainted or empty */ }
      });
    }
    ghTile.replaceChildren(...(copy ? [copy] : []));
    ghName.textContent = name ? name.textContent : '';
    this.headKey = it.key;
  }

  /**
   * Where the selected tile and its name rest on the page scrolled up, whatever
   * is still moving (the tiles coming in after a tab switch, a move along the
   * row): from the layout, which transforms don't change.
   */
  restRects() {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    const view = this.el.getBoundingClientRect();
    const k = view.width / this.el.offsetWidth || 1;
    const at = (left, top, w, h) => ({ left: view.left + left * k, top: view.top + top * k, width: w * k, height: h * k });
    const x = this.scroller.offsetLeft;
    const y = this.scroller.offsetTop;
    const name = this.titleEl.querySelector('.tt-name');
    return {
      tile: at(x + this.carousel.offsetLeft + ANCHOR * rem, y + this.carousel.offsetTop, BIG * rem, BIG * rem),
      name: name && at(x + this.titleEl.offsetLeft + name.offsetLeft, y + this.titleEl.offsetTop + name.offsetTop, name.offsetWidth, name.offsetHeight),
    };
  }

  /**
   * The copies from the tile's place (from: where it and its name are, and how
   * faded in) to the corner; without from, back to the tile's place. Turned
   * round on the way, they go on from where they are.
   */
  flyHead(from) {
    const back = !from;
    const els = [...this.gameHead.children];
    const css = getComputedStyle(document.documentElement);
    const easing = css.getPropertyValue('--ease-out').trim() || 'ease-out';
    const duration = 300 * (parseFloat(css.getPropertyValue('--spd')) || 1);
    const now = els.map((el) => {
      if (!el.getAnimations().some((a) => a.playState === 'running')) return null;
      const { transform, opacity } = getComputedStyle(el);
      return { transform, opacity };
    });
    els.forEach((el) => el.getAnimations().forEach((a) => a.cancel()));
    const token = (this.flyToken = (this.flyToken || 0) + 1);
    this.el.classList.remove('gh-flying');
    const rest = back ? this.restRects() : null;
    const [ghTile, ghName] = els;
    const onTile = (r) => {
      const c = ghTile.getBoundingClientRect();
      return `translate(${r.left - c.left}px, ${r.top - c.top}px) scale(${r.width / ghTile.offsetWidth})`;
    };
    const onName = (r) => {
      const c = ghName.getBoundingClientRect();
      return `translate(${r.left - c.left}px, ${r.top + r.height / 2 - (c.top + c.height / 2)}px)`;
    };
    const anims = [];
    const play = (el, i, place, start, end) => {
      const r = back ? end : start?.rect;
      if (!r || !r.width) return;
      const corner = { transform: getComputedStyle(el).transform, opacity: 1 };
      const frames = back ? [now[i] || corner, { transform: place(r), opacity: 1 }] : [now[i] || { transform: place(r), opacity: start.opacity }, corner];
      anims.push(el.animate(frames, { duration, easing, fill: back ? 'forwards' : 'none' }));
    };
    play(ghTile, 0, onTile, from?.tile, rest?.tile);
    play(ghName, 1, onName, from?.name, rest?.name);
    if (!back) return;
    // The way back: the copies stay up until they land, then the real tile shows.
    this.el.classList.add('gh-flying');
    Promise.all(anims.map((a) => a.finished.catch(() => {}))).then(() => {
      if (token !== this.flyToken) return;
      this.el.classList.remove('gh-flying');
      anims.forEach((a) => a.cancel());
    });
  }

  /** The tile and name in the corner (or flying back) fade out where they are: their tab goes. */
  dropHead() {
    if (!this.el.classList.contains('hub-deep') && !this.el.classList.contains('gh-flying')) return;
    this.flyToken = (this.flyToken || 0) + 1;
    const els = [...this.gameHead.children];
    const at = els.map((el) => getComputedStyle(el).transform);
    els.forEach((el) => el.getAnimations().forEach((a) => a.cancel()));
    this.el.classList.remove('hub-deep', 'gh-flying');
    if (!this.active || document.body.classList.contains('reduce-motion')) return;
    const duration = 170;
    this.gameHead.animate([{ opacity: 1 }, { opacity: 0 }], { duration });
    els.forEach((el, i) => el.animate([{ transform: at[i] }, { transform: at[i] }], { duration }));
  }

  openTV() {
    if (!this.active || this.tab !== 'media') return;
    import('../ui/tv.js').then(m => {
      if (this.active && this.tab === 'media') m.openYouTube();
    });
  }

  switchTab(tab) {
    if (tab === this.tab) return;
    this.endIntro();
    this.selByTab[this.tab] = this.items[this.sel]?.key;
    this.tab = tab;
    sfx.tab();
    this.syncMediaWatch();
    if (tab === 'media' && !sys.media) pollMedia();
    // From a game's page: back up to the row, where the new tab's tiles come in.
    this.dropHead();
    if (this.zone === 'actions' || this.zone === 'cards') {
      this.zone = 'carousel';
      this.restoreFocusVisual();
    }
    this.carousel.classList.add('switching');
    this.titleEl.classList.add('switching');
    clearTimeout(this.switchTimer);
    this.switchTimer = setTimeout(() => this.showTab(tab), 170);
  }

  /** The tab's tiles, once the old ones are out (or something is pressed before that). */
  showTab(tab) {
    clearTimeout(this.switchTimer);
    this.switchTimer = 0;
    this.sig = null;
    const want = this.selByTab[tab];
    this.items = [];
    this.refresh(true, { selectedKey: want, instantLayout: true });
    this.carousel.classList.remove('switching');
    this.titleEl.classList.remove('switching');
    // Stagger outward from the restored selection, not the start of the library.
    // Snapshot the order here so moving selection mid-animation cannot retime it.
    this.items.forEach((it, i) => {
      this.tileEls.get(it.key)?.style.setProperty('--i', Math.abs(i - this.sel));
    });
    replayClass(this.carousel, 'tab-in');
  }

  activateTop(i) {
    const el = this.topItems[i];
    if (el.dataset.tab) return this.switchTab(el.dataset.tab);
    sfx.select();
    if (el === this.searchBtn) this.router.openSearch();
    else if (el === this.settingsBtn) this.router.open('settings');
    else if (el === this.profileBtn) this.profileMenu();
  }

  /** The PS5's profile menu: under the avatar, its right edge at the clock's, the name on top. */
  profileMenu() {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    const view = this.el.getBoundingClientRect();
    optionsMenu({
      title: state.settings.profileName || 'Player',
      look: 'profile',
      anchor: this.profileBtn,
      // Where the PS5's Home puts it: 118.8rem across, 12.6rem down, 65.2rem wide.
      at: { right: view.left + 184 * rem, top: view.top + 12.6 * rem },
      // In the PS5's order: Profile, Trophies, Switch User, then window options and Exit Launcher last.
      items: [
        { label: 'Profile', icon: 'psUser', run: () => this.router.open('settings', { category: 'users' }) },
        { label: 'Trophies', icon: 'trophy', run: () => openAllTrophies() },
        {
          label: 'Steam Account',
          icon: 'steam',
          submenu: true, // the accounts beside it
          load: async () => {
            const m = await import('./profileSettings.js');
            return { m, rows: await m.steamAccounts() };
          },
          run: ({ m, rows }) => m.linkSteam(undefined, null, rows),
        },
        { label: 'Switch User', icon: 'user', run: () => emit('switch-user') },
        { label: state.window.fullscreen ? 'Switch to Window' : 'Switch to Full Screen', icon: state.window.fullscreen ? 'windowed' : 'maximize', run: () => api.windowAction('toggleFullscreen') },
        { label: 'Minimize Launcher', icon: 'minimize', run: () => api.windowAction('minimize') },
        {
          label: 'Exit Launcher',
          icon: 'logout',
          run: askExit,
        },
      ],
    });
  }

  activateTile() {
    const it = this.items[this.sel];
    if (!it) return;
    const el = this.tileEls.get(it.key);
    const inner = el?.firstElementChild;
    replayClass(inner, 'press');
    // A game: what its main button says (Play, Continue, or Update when one is waiting).
    // Started from its cover: the launch screen comes out of the cover.
    if (it.type === 'game') this.hub.item && this.hub.item.key === it.key ? this.hub.activateAction(0, el) : launchGame(it.game, { from: el });
    else if (it.type === 'library') this.enterLibrary();
    else if (it.type === 'store') {
      sfx.select();
      this.router.open('store');
    } else if (it.type === 'youtube') {
      this.openTV();
    } else if (it.type === 'explore') {
      this.focusZone('widgets');
    } else if (it.type === 'add') {
      sfx.select();
      addGameFolder();
    }
  }

  /** Bring a specific game into focus (used by search / library). */
  focusGame(id) {
    const idx = this.items.findIndex((i) => i.game && i.game.id === id);
    if (idx >= 0) {
      this.zone = 'carousel';
      this.select(idx, { sound: false });
      return true;
    }
    return false;
  }

  /* ---------------------------------------------------------------- */
  /* Input                                                             */
  /* ---------------------------------------------------------------- */

  handle(action) {
    // The old tab's tiles are still on their way out: this press is for the new one's.
    if (this.switchTimer && action !== 'l1' && action !== 'r1') this.showTab(this.tab);
    // On Explore's widgets L1 / R1 belong to them (the storage widget's drives).
    if ((action === 'l1' || action === 'r1') && this.zone === 'widgets') {
      if (!this.hub.explore.shoulder(action === 'l1' ? -1 : 1)) sfx.bump();
      return true;
    }
    // Not while Games / Media itself has the focus: there ✕ chooses one (PS5).
    if ((action === 'l1' || action === 'r1') && this.zone === 'top' && this.topItems[this.topNav.index]?.dataset.tab) return true;
    if (action === 'l1') return this.switchTab('game'), true;
    if (action === 'r1') return this.switchTab('media'), true;
    if (action === 'search') return this.router.openSearch(), true;

    switch (this.zone) {
      case 'top':
        return this.handleTop(action);
      case 'carousel':
        return this.handleCarousel(action);
      case 'actions':
        return this.handleActions(action);
      case 'cards':
        return this.handleCards(action);
      case 'widgets':
        return this.handleWidgets(action);
    }
    return false;
  }

  /** Explore's widgets: around the grid; up off its top row goes back to the tiles. */
  handleWidgets(action) {
    const ex = this.hub.explore;
    switch (action) {
      case 'left':
      case 'right':
      case 'down':
        if (ex.move(action)) sfx.move();
        else sfx.bump();
        break;
      case 'up':
        if (ex.move('up')) sfx.move();
        else this.focusZone('carousel');
        break;
      case 'back':
        sfx.back();
        this.focusZone('carousel');
        break;
      case 'confirm':
        ex.activate();
        break;
      default:
        return false;
    }
    return true;
  }

  handleTop(action) {
    if (action === 'left' || action === 'right') {
      if (this.topNav.move(action === 'left' ? -1 : 1)) sfx.move();
      else sfx.bump();
    } else if (action === 'down' || action === 'back') {
      if (action === 'back') sfx.back();
      this.focusZone('carousel');
    } else if (action === 'confirm') {
      this.activateTop(this.topNav.index);
    } else if (action === 'up') sfx.bump();
    return true;
  }

  handleCarousel(action) {
    switch (action) {
      case 'left':
        this.moveSel(-1);
        break;
      case 'right':
        this.moveSel(1);
        break;
      case 'up':
        this.topNav.set(this.tab === 'media' ? 1 : 0, { silent: true });
        this.focusZone('top');
        break;
      case 'down':
        if (this.items[this.sel]?.type === 'explore') this.focusZone('widgets');
        else if (this.items[this.sel]?.type === 'library') this.enterLibrary('down');
        else if (this.items[this.sel]?.type === 'store') this.activateTile();
        else this.focusZone('actions', 0);
        break;
      case 'confirm':
        this.activateTile();
        break;
      case 'options': {
        const it = this.items[this.sel];
        if (it && it.type === 'game') gameOptions(it.game, this.tileEls.get(it.key));
        break;
      }
      case 'back': {
        const first = this.defaultIndex(this.items);
        if (this.sel !== first) {
          sfx.back();
          this.select(first, { sound: false });
        }
        break;
      }
      default:
        return false;
    }
    return true;
  }

  handleActions(action) {
    switch (action) {
      case 'left':
      case 'right':
        if (this.hub.actions.move(action === 'left' ? -1 : 1)) sfx.move();
        else sfx.bump();
        break;
      case 'up':
      case 'back':
        if (action === 'back') sfx.back();
        this.focusZone('carousel');
        break;
      case 'down':
        if (this.hub.hasCards()) this.focusZone('cards', 0);
        else sfx.bump();
        break;
      case 'confirm':
        this.hub.activateAction(this.hub.actions.index);
        break;
      case 'options': {
        const it = this.items[this.sel];
        if (it && it.type === 'game') gameOptions(it.game, this.hub.actions.current);
        break;
      }
      default:
        return false;
    }
    return true;
  }

  handleCards(action) {
    switch (action) {
      case 'left':
      case 'right':
        if (this.hub.cardNav.move(action === 'left' ? -1 : 1)) sfx.move();
        else sfx.bump();
        break;
      case 'up':
        this.focusZone('actions', 0);
        break;
      case 'back':
        sfx.back();
        this.focusZone('carousel');
        break;
      case 'confirm':
        sfx.select();
        this.hub.activateCard(this.hub.cardNav.index);
        break;
      case 'down':
        sfx.bump();
        break;
      default:
        return false;
    }
    return true;
  }

  /* ---------------------------------------------------------------- */

  syncMediaWatch() {
    const want = this.active && this.tab === 'media' && !state.asleep;
    if (want && !this.unwatch) this.unwatch = watchMedia();
    if (!want && this.unwatch) {
      this.unwatch();
      this.unwatch = null;
    }
    if (want && !this.mediaTick) {
      this.mediaTick = setInterval(() => this.active && this.tab === 'media' && !state.asleep && this.hub.tickNowPlaying(), 500);
    } else if (!want && this.mediaTick) {
      clearInterval(this.mediaTick);
      this.mediaTick = null;
    }
  }

  /** Home showing at its top row: the pop-ups move down under the clock (overlays.css body.home-top). */
  syncTop() {
    document.body.classList.toggle('home-top', !!this.active && !this.el.classList.contains('scrolled') && !this.el.classList.contains('explore-deep'));
  }

  show(params = {}) {
    // Back from the library by its tabs (library.js exitToHome): it hands over in place.
    if (params.fromLibrary) {
      this.el.classList.add('from-library');
      clearTimeout(this.fromLibTimer);
      this.fromLibTimer = setTimeout(() => this.el.classList.remove('from-library', 'anim-back-in'), 500);
    }
    this.active = true;
    this.syncTop();
    this.syncMediaWatch();
    if (!this.items.length) this.refresh(true);
    if (params.focusGame) this.focusGame(params.focusGame);
    this.syncLibrary();
    this.restoreFocusVisual();
    this.updateHero();
  }

  hide() {
    this.active = false;
    this.syncTop();
    this.syncMediaWatch();
    this.endIntro(true);
    heroBg.deep(false);
    themeFocus(null);
  }

  /**
   * The PS5's Home build-in after logging in, over the boot stage: NPXS40002's
   * startup animation (its useAnimationReducer, read from the Home app's
   * Hermes bytecode), springs from rest:
   *   0 ms: the row (its "switcher") slides in from a screen width to the
   *     right, its opacity on the same spring, and its tiles grow from nothing
   *     about their middles, 30 ms apart (Animated.stagger), all SLOWER. The
   *     tiles are all small, the row (168 − 106) / 2 px lower. psfx_open_home.
   *   600 ms: 'finished'. The focus (the selected tile grows), the hero (the
   *     BG layer's CrossFade, 300 ms, p = 1 − (1 − t)², as the PS5 video
   *     measures), the row up into place, the top bar ("system") down from
   *     20 px above as it fades in: SLOW.
   *   933 ms: the selected tile's title fades in (SLOW).
   *   1450 ms: the hub up from 20 px below as it fades in (SLOW). Its
   *     onAnimationEnd lets notifications through again (SUPPRESS_OFF).
   * Resolves at 'finished', when the screen takes input.
   * shown: the row's first frame (Home's music starts with open_home).
   * settled: the 1450 ms step (the battery pop-up and the like may show).
   */
  async playBootIntro(stage, { quiet = false, shown = () => {}, settled = () => {} } = {}) {
    const bootGen = (this.bootGen = (this.bootGen || 0) + 1);
    const el = this.el;
    const car = this.carousel;
    const reduce = document.body.classList.contains('reduce-motion');
    const slow = SPRING_SLOW;
    const slower = SPRING_SLOWER;
    el.style.setProperty('--boot-slow', slow.ease);
    el.style.setProperty('--boot-slow-dur', `${slow.dur}s`);
    el.classList.add('boot-in');
    document.body.classList.remove('booting');
    emit('clock');
    const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    const wide = car.getBoundingClientRect().width || innerWidth;
    const k = SMALL / BIG;
    const rowX = (i) => ANCHOR + (i - this.sel) * (SMALL + GAP);
    const tiles = this.items.map((it, i) => [i, this.tileEls.get(it.key)]).filter(([, t]) => t);
    const intro = { tiles };
    const on = () => this.intro === intro; // not cut short (endIntro)
    // open_home and Home's music together as the row shows (the user,
    // 2026-12-05; the PS5 plays open_home as the animation starts).
    const first = new AbortController();
    const show = () => {
      if (first.signal.aborted) return;
      first.abort();
      if (!quiet) sfx.home();
      shown();
    };

    if (reduce) show();
    else {
      // From: a screen width to the right, see-through, lower, each tile shrunk to nothing.
      car.style.transition = 'none';
      car.style.transform = `translateX(${wide}px)`;
      car.style.translate = `0 ${(BIG - SMALL) / 2}rem`;
      car.style.opacity = '0';
      tiles.forEach(([i, t]) => {
        const x = rowX(i);
        t.style.transition = 'none';
        t.style.transform = `translate3d(${x + SMALL / 2}rem, ${SMALL / 2}rem, 0) scale(0)`;
        t.classList.remove('sel');
        t.classList.toggle('off', x < -SMALL || x > 260);
      });
      void car.offsetWidth;
      // (The row's own fade: its tiles' transitions bubble up too.)
      car.addEventListener('transitionstart', (e) => e.target === car && e.propertyName === 'opacity' && show(), { signal: first.signal });
      setTimeout(show, 200);
      car.style.transition = `transform ${slower.dur}s ${slower.ease}, opacity ${slower.dur}s ${slower.ease}, translate ${slow.dur}s ${slow.ease}`;
      car.style.transform = 'translateX(0px)';
      car.style.opacity = '1';
      // Scale and the offset to the middle move together, so the tile grows about its middle.
      let n = 0;
      tiles.forEach(([i, t]) => {
        const x = rowX(i);
        const onScreen = x > -SMALL && x * remPx < wide;
        t.style.transition = onScreen ? `transform ${slower.dur}s ${slower.ease} ${n++ * 30}ms` : 'none';
        t.style.transform = `translate3d(${x}rem,0,0) scale(${k})`;
      });
      await sleep(600);
    }

    // 'finished': the focus, the hero, the row into place, the top bar.
    tiles.forEach(([, t]) => (t.style.transition = reduce ? '' : `transform ${slow.dur}s ${slow.ease}, opacity 0.3s var(--ease)`));
    this.layout();
    car.style.translate = '0px 0px';
    stage.leave(300, 'cubic-bezier(0.3333, 0.6667, 0.6667, 1)');
    el.classList.remove('boot-in');
    el.classList.add('boot-ring', 'boot-top');
    this.intro = intro;
    (async () => {
      const springMs = slow.dur * 1000;
      if (!reduce) {
        await sleep(333);
        if (bootGen !== this.bootGen) return;
        if (on()) el.classList.add('boot-title');
        await sleep(517);
        if (bootGen !== this.bootGen) return;
      } else el.classList.add('boot-title');
      if (on()) el.classList.add('boot-hub');
      settled();
      // The tiles' own moves again once the focus spring is done (600 ms + its length).
      await sleep(reduce ? 300 : Math.max(0, 600 + springMs - 1450));
      if (!on()) return;
      tiles.forEach(([, t]) => (t.style.transition = ''));
      // And the rest once the hub's is.
      await sleep(reduce ? 0 : 1450 + springMs + 100 - Math.max(1450, 600 + springMs));
      if (on()) this.endIntro(true);
    })();
  }

  /**
   * The build-in is over, or cut short by leaving the row (down from a tile,
   * another tab, another screen): it holds the row, the top bar, the title and
   * the hub, which would keep them from moving. They go on from where they are.
   */
  endIntro(played = false) {
    const intro = this.intro;
    if (!intro) return;
    this.intro = null;
    const parts = played || document.body.classList.contains('reduce-motion') ? [] : [this.topbar, this.titleEl, this.hub.el];
    const from = parts.map((p) => {
      const { opacity, transform } = getComputedStyle(p);
      return { opacity, transform };
    });
    this.el.classList.remove('boot-ring', 'boot-top', 'boot-title', 'boot-hub');
    const car = this.carousel.style;
    car.transition = car.transform = car.translate = car.opacity = '';
    intro.tiles.forEach(([, t]) => (t.style.transition = ''));
    parts.forEach((p, i) => p.animate([from[i], {}], { duration: 300, easing: 'ease-out' }));
  }
}

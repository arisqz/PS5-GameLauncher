// Home screen: top bar, game carousel (selected tile is larger), hero art and
// the game hub content beneath it.

import { h, debounce, bump, replayClass, sleep } from '../util.js';
import { icon } from '../icons.js';
import { state, on, emit, homeGames, gamesIn, artUrl, sourceLabel, api } from '../state.js';
import { sfx } from '../sound.js';
import { rumble, mouseActive } from '../input.js';
import { FocusList } from '../ui/overlay.js';
import { heroBg } from '../ui/herobg.js';
import { tileArt, specialArt } from '../ui/tiles.js';
import { HubPanel, warmLogos } from '../ui/gamehub.js';
import { tileDownload, updateTileDownloads } from '../ui/downloads.js';
import { launchGame, gameOptions, isRunning } from '../ui/gameactions.js';
import { optionsMenu } from '../ui/dialogs.js';
import { askExit } from '../power.js';
import { avatarHtml } from '../ui/avatar.js';
import { sys, watchMedia, pollMedia, appName } from '../system.js';
import { t } from '../i18n.js';
import { addGameFolder } from '../ui/filebrowser.js';
import { themeFocus } from '../thememusic.js';
import { exploreBackground } from '../ps5media.js';
import { designArt, designBannerOn } from '../appearance.js';

// The PS5's game row (NPXS40002, its "strand"): tiles 106 px, the focused one
// scaled 1.585 to 168 px; 8 px between two tiles (itemMargin), and 16.8 px
// either side of the focused one (its offsets: the neighbours move out by
// 106 / 1.585 / 2, and after it by 8 * 1.585 more, the focused one by 4 * 1.585).
const BIG = 16.8;
const SMALL = 10.6;
const GAP = 0.8;
const SEL_GAP = 1.678;
const ANCHOR = 17.4;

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
    setInterval(() => this.active && this.tab === 'media' && !state.asleep && this.hub.tickNowPlaying(), 500);
    on('sleep', () => this.syncMediaWatch());
    on('running', () => this.refresh());
    on('downloads', () => updateTileDownloads(this.carousel));
    on('settings', (k) => {
      if (k === null || ['homeCount', 'homeSort', 'tileStyle', 'profileName', 'avatar'].includes(k)) this.refresh(true);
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

    // On the Game Library tile, as on the PS5: the library's own background
    // and, under the tile, its first covers where the library will have them
    // (11.2rem lower); Down goes in (enterLibrary).
    this.libBg = h('div', { class: 'home-libbg' });
    this.libPreview = h('div', { class: 'home-libpreview' });
    this.scroller = h('div', { class: 'home-scroller' }, this.carousel, this.titleEl, this.hub.el);
    this.banner = h('div', { class: 'home-banner' });
    this.el = h('section', { class: 'view home-view' }, this.libBg, this.banner, this.topbar, this.scroller, this.libPreview, this.exploreHead);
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
      if (!state.games.length) items.push({ type: 'add', key: 'add' });
      for (const g of list) items.push({ type: 'game', key: `g:${g.id}`, game: g });
    } else {
      const list = homeGames('media');
      if (sys.media && sys.media.active) items.push({ type: 'nowplaying', key: 'nowplaying' });
      for (const g of list) items.push({ type: 'game', key: `g:${g.id}`, game: g });
      if (!list.length && !items.length) items.push({ type: 'media-empty', key: 'media-empty' });
    }
    items.push({ type: 'library', key: 'library' });
    return items;
  }

  defaultIndex(items) {
    const i = items.findIndex((it) => it.type === 'explore' || it.type === 'game' || it.type === 'add' || it.type === 'media-empty' || it.type === 'nowplaying');
    return i >= 0 ? i : 0;
  }

  refresh(force = false, { selectedKey = null, instantLayout = false } = {}) {
    const prevKey = selectedKey ?? this.items[this.sel]?.key;
    const items = this.buildItems();
    const sig =
      items.map((i) => `${i.key}|${i.game ? `${i.game.artVersion}|${i.game.name}|${isRunning(i.game)}` : ''}`).join(',') +
      state.settings.tileStyle +
      (this.tab === 'media' && sys.media && sys.media.active ? `|${sys.media.app}|${sys.media.key}|${sys.artKey}` : '');
    // The library preview follows the games (a new sort, artwork).
    if (this.items[this.sel]?.type === 'library') this.renderLibraryPreview();
    if (!force && sig === this.sig) {
      // Data may still have changed (playtime etc.) — refresh hub quietly.
      const cur = this.items[this.sel];
      if (cur && cur.game) {
        const fresh = items.find((i) => i.key === cur.key);
        if (fresh) {
          this.items = items;
          const g = fresh.game;
          const hubSig = JSON.stringify([g.name, g.meta, g.art, g.artVersion, g.playtime, g.steamPlaytime, g.lastPlayed, g.steamLastPlayed, g.launchCount, g.favorite, isRunning(g)]);
          if (hubSig !== this.hubSig) {
            this.hubSig = hubSig;
            this.hub.setItem(fresh, { animate: false });
            this.restoreFocusVisual();
          }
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
              : specialArt(it.type === 'media-empty' ? 'media' : it.type);
        const inner = h('div', { class: 'tile-inner' }, art);
        el = h('div', { class: `tile tile-${it.type} fx` }, inner);
        if (it.game && isRunning(it.game)) el.append(h('div', { class: 'tile-running' }));
        if (it.game && it.game.steamAppId) el.append(tileDownload(it.game));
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
      if (it.type === 'game') html = `<span class="badge">${sourceLabel(it.game)}</span><span class="tt-name"></span>`;
      else if (it.type === 'nowplaying') html = `<span class="badge">${t('NOW PLAYING')}</span><span class="tt-name"></span>`;
      else html = '<span class="tt-name"></span>';
    }
    this.titleEl.innerHTML = html;
    const nameEl = this.titleEl.querySelector('.tt-name');
    if (nameEl) {
      nameEl.textContent =
        it.type === 'game'
          ? it.game.name
          : it.type === 'nowplaying'
            ? appName(sys.media && sys.media.app)
            : t({ library: 'Game Library', explore: 'Explore', add: 'Add Games', 'media-empty': 'Media' }[it.type] || '');
    }
    if (animate) replayClass(this.titleEl, 'swap');
  }

  updateHero() {
    if (!this.active) return;
    const it = this.items[this.sel];
    const dir = this.heroDir;
    this.heroDir = 0;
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
    const p = lib.preview(10);
    const sig = `${p.total}|${p.sort}|${state.settings.tileStyle}|` + p.games.map((g) => `${g.id}:${g.artVersion}`).join(',');
    if (sig === this.previewSig) return;
    this.previewSig = sig;
    this.libPreview.replaceChildren(
      h('div', { class: 'lib-count' }, h('span', { class: 'lc-all', text: t('All: {n}', { n: p.total }) }), h('span', { class: 'lc-sort', text: t('Sort by: {sort}', { sort: t(p.sort) }) })),
      ...p.games.map((g) => h('div', { class: 'lib-tile' }, h('div', { class: 'lt-art' }, tileArt(g))))
    );
    this.libPreview.style.display = p.total ? '' : 'none';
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
    const changed = zone !== this.zone;
    this.zone = zone;
    if (zone === 'top' && index !== null) this.topNav.set(index, { silent: true });
    if (zone === 'actions' && index !== null) this.hub.actions.set(index);
    if (zone === 'cards' && index !== null) this.hub.cardNav.set(index);
    if (zone === 'widgets' && !this.hub.explore) return;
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

    this.el.classList.toggle('scrolled', z === 'cards');
    this.el.classList.toggle('explore-deep', z === 'widgets');
    if (z !== 'widgets' && this.hub.explore) this.hub.explore.reset();
    heroBg.deep(z === 'cards');
    this.tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === this.tab));
  }

  switchTab(tab) {
    if (tab === this.tab) return;
    this.selByTab[this.tab] = this.items[this.sel]?.key;
    this.tab = tab;
    sfx.tab();
    this.syncMediaWatch();
    if (tab === 'media' && !sys.media) pollMedia();
    this.carousel.classList.add('switching');
    this.titleEl.classList.add('switching');
    setTimeout(() => {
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
    }, 170);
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
      // In the PS5's order: Profile, Switch User, then Log Out last (here: Exit
      // Launcher). Its Online Status and Trophies have nothing to show here;
      // the launcher's own window options sit before the last one.
      items: [
        { label: 'Profile', icon: 'psUser', run: () => this.router.open('settings', { category: 'users' }) },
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
    else if (it.type === 'media-empty') {
      sfx.select();
      this.router.open('library', { tab: 'media' });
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
  }

  show(params = {}) {
    // Back from the library by its tabs (library.js exitToHome): it hands over in place.
    if (params.fromLibrary) {
      this.el.classList.add('from-library');
      clearTimeout(this.fromLibTimer);
      this.fromLibTimer = setTimeout(() => this.el.classList.remove('from-library', 'anim-back-in'), 500);
    }
    this.active = true;
    this.syncMediaWatch();
    if (!this.items.length) this.refresh(true);
    if (params.focusGame) this.focusGame(params.focusGame);
    this.previewSig = null;
    this.syncLibrary();
    this.restoreFocusVisual();
    this.updateHero();
  }

  hide() {
    this.active = false;
    this.syncMediaWatch();
    heroBg.deep(false);
    themeFocus(null);
  }

  /**
   * The PS5 boot build-in, played over the boot stage: the tile row grows out
   * of the middle of the screen, the stage fades to reveal the hero, the
   * selected tile grows, the top bar drops in and the rest fades up.
   * Resolves as soon as the screen can take input.
   */
  async playBootIntro(stage, { quiet = false } = {}) {
    const el = this.el;
    // The PS5's home coming up after logging in (NPXS40002's startup animation).
    if (!quiet) sfx.home();
    const reduce = document.body.classList.contains('reduce-motion');
    el.classList.add('boot-in');
    document.body.classList.remove('booting');
    emit('clock');
    const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    const mid = this.carousel.getBoundingClientRect().width / remPx / 2;
    const k = SMALL / BIG;
    const rowX = (i) => ANCHOR + (i - this.sel) * (SMALL + GAP);
    const tiles = this.items.map((it, i) => [i, this.tileEls.get(it.key)]).filter(([, t]) => t);

    if (!reduce) {
      // Start: tiny tiles bunched up around the middle of the screen.
      tiles.forEach(([i, t]) => {
        const cx = mid + (rowX(i) + SMALL / 2 - mid) * 0.3;
        const s = k * 0.14;
        t.style.transition = 'none';
        t.style.transform = `translate3d(${cx - (BIG * s) / 2}rem, ${(SMALL - BIG * s) / 2}rem, 0) scale(${s})`;
        t.style.opacity = '0';
        t.classList.remove('off');
      });
      void this.carousel.offsetWidth;
      // Spread out into a row of equal small tiles, the middle ones first.
      tiles.forEach(([i, t]) => {
        const x = rowX(i);
        const delay = Math.min(1, Math.abs(x + SMALL / 2 - mid) / mid) * 0.14;
        t.style.transition = `transform 0.9s var(--ease-out) ${delay}s, opacity 0.4s var(--ease) ${delay}s`;
        t.style.transform = `translate3d(${x}rem,0,0) scale(${k})`;
        t.style.opacity = '';
        t.classList.toggle('off', x < -SMALL || x > 260);
      });
      await sleep(820);
    }

    // Reveal the hero, settle into the normal layout (the selected tile grows).
    tiles.forEach(([, t]) => (t.style.transition = ''));
    stage.leave(reduce ? 300 : 800);
    this.layout();
    el.classList.remove('boot-in');
    el.classList.add('boot-ring');
    const steps = reduce
      ? [[0, 'boot-top boot-title boot-hub']]
      : [
          [180, 'boot-top'],
          [380, 'boot-title'],
          [650, 'boot-hub'],
        ];
    (async () => {
      let t = 0;
      for (const [at, cls] of steps) {
        await sleep(at - t);
        t = at;
        el.classList.add(...cls.split(' '));
      }
      await sleep(1100);
      el.classList.remove('boot-ring', 'boot-top', 'boot-title', 'boot-hub');
    })();
  }
}

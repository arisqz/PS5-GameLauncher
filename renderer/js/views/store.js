// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Steam Store, laid out as the PS5's PlayStation Store (NPXS40047, its code's
// layout values in 1080p px, here / 10 as rem): tabs along the top (Latest,
// Collections, Deals, Browse) and Search; Latest opens on the store's featured
// games over the focused one's art, then strands of tiles; a game's page
// (StoreAppView) with its art, price, buttons, pictures, editions and details.
//
//  - The content 172 in (CONTAINER_MARGIN); a strand 1576 wide (STRAND_WIDTH)
//    with a 32-high label (STRAND_LABEL_HEIGHT), 6 tiles 32 apart (pitch 268)
//    or 4 wide ones (pitch 392) (HORIZONTAL_SPACING).
//  - Grids: 20 between items (GRID_ITEM_MARGIN), 90 under the last row.
//  - Buttons 72 high, 16 apart (BUTTON_HEIGHT / BUTTON_MARGIN); the detail
//    column 1048 wide with 48 between its parts (DETAIL_CONTAINER_WIDTH,
//    VERTICAL_SPACING); editions 504 wide, 30 apart, on black at 50%, their art
//    283.5 high (EDITION_ART_HEIGHT); pictures at most 648 high (MAX_LIGHTBOX_HEIGHT).
//
// Data: Steam's public store API through steamstore.rs. The pictures load
// straight from Steam's CDN (streamed: only the WebView's own HTTP cache keeps
// them, nothing goes into the artwork folder). Buying is Steam's: a game's
// page opens in the Steam client; owned and free games download as the
// library's do.

import { h, escapeHtml, bump } from '../util.js';
import { icon } from '../icons.js';
import { state, api, on, emit, isInstalled, pushNotification } from '../state.js';
import { sfx } from '../sound.js';
import { rumble, mouseActive, getDevice } from '../input.js';
import { FocusList, mountOverlay, parkSearch, overlayCount } from '../ui/overlay.js';
import { heroBg } from '../ui/herobg.js';
import { optionsMenu, filterPanel, infoDialog, screenshotViewer } from '../ui/dialogs.js';
import { attachTrailer, openStoreMediaViewer } from '../ui/trailers.js';
import { createOSK } from '../ui/osk.js';
import { renderHints } from '../ui/glyphs.js';
import { launchGame } from '../ui/gameactions.js';
import { startInstall, startXboxProductInstall } from '../ui/downloads.js';
import { t, language } from '../i18n.js';
import { withPrefs, allowedItems, prefsKey } from '../steamPrefs.js';
import { storePrefs, refreshStorePrefs } from '../steamStorePrefs.js';
import { tabHtml, markTabs } from '../ui/tabs.js';

/* ------------------------------------------------------------------ */
/* Data                                                                */
/* ------------------------------------------------------------------ */

const STEAM_LANG = { de: 'german', fr: 'french', es: 'spanish', pt: 'brazilian', ru: 'russian', vi: 'vietnamese', zh: 'schinese' };
const lang = () => STEAM_LANG[language()] || 'english';
const errText = (e) => String((e && e.message) || e || '').replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** Steam's sort orders (IStoreQueryService). */
const SORT = { topSellers: 10, mostPlayed: 30, trending: 20, name: 1 };
const games = { include_games: true };

/** A list, without what the Steam account's store preferences hide (steamPrefs.js). */
async function query(q) {
  const prefs = storePrefs();
  const r = await api.storeQuery({ ...q, filters: withPrefs(q.filters, prefs) }, lang());
  return { ...r, items: allowedItems(r && r.items, prefs) };
}

/** The genres Collections shows, by Steam tag id (their names come in the language). */
const GENRES = [
  [19, 'Action'],
  [21, 'Adventure'],
  [122, 'RPG'],
  [9, 'Strategy'],
  [599, 'Simulation'],
  [1774, 'Shooter'],
  [701, 'Sports'],
  [699, 'Racing'],
  [1667, 'Horror'],
  [1664, 'Puzzle'],
  [3859, 'Multiplayer'],
  [492, 'Indie'],
];

let tagNames = null;
async function genreName(id, fallback) {
  if (!tagNames) {
    tagNames = api
      .storeTags(lang())
      .then((list) => new Map((list || []).map((x) => [x.tagid, x.name])))
      .catch(() => new Map());
  }
  return (await tagNames).get(id) || t(fallback);
}

/** The library's entry for a Steam or Xbox/Game Pass game, if it's there (owned: installed or not). */
export function ownedGame(appid, item = null) {
  const id = String(appid || '');
  if ((item && item.source === 'xbox') || id.startsWith('xbox:')) {
    const pid = ((item && item.productId) || id.replace(/^xbox:/i, '')).toUpperCase();
    if (!pid) return null;
    return state.games.find((g) => g.source === 'xbox' && String(g.storeId || '').toUpperCase() === pid) || null;
  }
  return state.games.find((g) => g.source === 'steam' && String(g.steamAppId) === id) || null;
}

/** A featured game for Home's Steam Store tile (its art and name), once loaded. */
let featuredCache = null;
export function storeFeatured() {
  if (!featuredCache) {
    featuredCache = api
      .storeFeatured(lang())
      .then((r) => (r && r.items) || [])
      .catch(() => {
        featuredCache = null;
        return [];
      });
  }
  return featuredCache.then((list) => allowedItems(list, storePrefs()));
}

export function heroOf(item) {
  if (!item || !item.art) return null;
  const big = window.innerWidth * (window.devicePixelRatio || 1) > 1920;
  if (item.art.hasHero) return (big && item.art.hero2x) || item.art.hero;
  return item.art.background || item.art.hero;
}

/* ------------------------------------------------------------------ */
/* Tiles                                                               */
/* ------------------------------------------------------------------ */

/** A picture from Steam's CDN (streamed, not saved); fallback when it isn't there. */
function remoteImg(src, fallback = null, cls = '') {
  const img = h('img', { class: cls, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' });
  img.onerror = () => {
    if (fallback && img.getAttribute('src') !== fallback) {
      img.classList.add('fallback');
      img.src = fallback;
      fallback = null;
    } else img.classList.add('broken');
  };
  img.src = src;
  return img;
}

/** A coming game's date as Steam shows it: its own words, else the planned date as precise as the developer set it. */
export function releaseLabel(item) {
  if (item.releaseText) return item.releaseText;
  const d = item.released ? new Date(item.released) : null;
  switch (d && item.releaseShow) {
    case 'date_full':
      return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
    case 'date_month':
      return d.toLocaleDateString([], { month: 'long', year: 'numeric' });
    case 'date_quarter':
      return `Q${Math.floor(d.getMonth() / 3) + 1} ${d.getFullYear()}`;
    case 'date_year':
      return String(d.getFullYear());
  }
  return t(item.releaseShow === 'text_tba' ? 'To Be Announced' : 'Coming Soon');
}

export function priceHtml(item, { owned = true } = {}) {
  const g = owned ? ownedGame(item.appid, item) : null;
  if (g) return `<span class="sp-owned">${icon(isInstalled(g) ? 'check' : 'library')}${escapeHtml(t(isInstalled(g) ? 'Installed' : 'In Your Library'))}</span>`;
  if (item.source === 'xbox' || item.gamepass) {
    if (item.comingSoon) return `<span class="sp-soon">${escapeHtml(item.released || t('Coming Soon'))}</span>`;
    return `<span class="sp-gp">Game Pass</span>`;
  }
  const p = item.price;
  if ((!p || !p.final) && item.comingSoon) return `<span class="sp-soon">${escapeHtml(releaseLabel(item))}</span>`;
  if (!p) return '';
  if (p.free) return `<span class="sp-final">${escapeHtml(t('price|Free'))}</span>`;
  return `${p.discount ? `<span class="sp-disc">-${p.discount}%</span>` : ''}${p.original ? `<s class="sp-orig">${escapeHtml(p.original)}</s>` : ''}<span class="sp-final">${escapeHtml(p.final || '')}</span>`;
}

// Native lazy loading can request several screens of Steam art at once.
// The CSS aspect ratio reserves the space, so wait until the row or column
// approaches the screen before creating its images and starting requests.
const nearStore = new IntersectionObserver((entries) => {
  for (const { target: el, isIntersecting } of entries) {
    if (!isIntersecting || !el.isConnected) continue;
    nearStore.unobserve(el);
    const art = el.firstElementChild;
    const a = el._item.art;
    if (el.classList.contains('wide')) art.append(remoteImg(a.main || a.header, a.header));
    else if (a.hasCapsule) art.append(remoteImg(a.capsule, a.header));
    else {
      art.classList.add('headed');
      art.append(remoteImg(a.header, null, 'st-blur'), remoteImg(a.header, null, 'st-head'));
    }
  }
}, { rootMargin: '20%' });

/** kind: 'tall' (the library capsule, 2:3), 'wide' (the store capsule, 616 × 353). */
function storeTile(item, kind = 'tall') {
  const price = priceHtml(item);
  const el = h(
    'button',
    { class: `st-tile ${kind} fx`, tabindex: -1 },
    h('div', { class: 'st-art' }),
    h('div', { class: 'st-meta' }, h('div', { class: 'st-name', text: item.name }), h('div', { class: 'st-price', html: price }))
  );
  el._item = item;
  el._price = price;
  nearStore.observe(el);
  return el;
}

/* ------------------------------------------------------------------ */
/* A strand: a labelled row of tiles that scrolls along                 */
/* ------------------------------------------------------------------ */

class Strand {
  constructor({ title = '', kind = 'tall', cls = '' } = {}) {
    this.kind = kind;
    this.items = [];
    this.els = [];
    this.start = 0;
    this.track = h('div', { class: 'st-track' });
    this.labelEl = h('h2', { class: 'st-label', text: title });
    this.note = h('div', { class: 'st-note' });
    this.el = h('section', { class: `st-strand ${kind} ${cls}` }, this.labelEl, h('div', { class: 'st-clip' }, this.track, this.note));
    this.nav = new FocusList([]);
    this.loading();
  }

  set title(v) {
    this.labelEl.textContent = v;
  }

  loading() {
    this.el.classList.add('loading');
    this.track.replaceChildren(...Array.from({ length: this.kind === 'wide' ? 4 : 6 }, () => h('div', { class: `st-tile ${this.kind} ghost` }, h('div', { class: 'st-art' }))));
  }

  failed(message) {
    this.el.classList.remove('loading');
    this.track.replaceChildren();
    this.note.textContent = message;
  }

  setItems(items, onPick) {
    this.el.classList.remove('loading');
    this.note.textContent = items.length ? '' : t('Nothing here right now.');
    this.items = items;
    this.els = items.map((it, i) => {
      const el = storeTile(it, this.kind);
      el.addEventListener('click', () => onPick('click', i));
      el.addEventListener('mouseenter', () => mouseActive() && onPick('hover', i));
      return el;
    });
    this.track.replaceChildren(...this.els);
    this.nav.setItems(this.els, Math.min(this.nav.index < 0 ? 0 : this.nav.index, Math.max(0, this.els.length - 1)));
    this.nav.blur();
    this.scroll(true);
  }

  get item() {
    return this.items[this.nav.index] || null;
  }

  /** Keep the focused tile in view: the row moves once it reaches the edge. */
  scroll(instant = false) {
    const cur = this.nav.current;
    if (!cur || !this.els.length) {
      this.track.style.transform = '';
      return;
    }
    // Every newly loaded strand starts here. Measuring after inserting
    // each response would force layout of the whole Store for every row.
    if (this.nav.index === 0 && this.start === 0) return;
    const pitch = this.els.length > 1 ? this.els[1].offsetLeft - this.els[0].offsetLeft : cur.offsetWidth;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    const room = this.el.clientWidth - 2 * 17.2 * rem;
    const fit = Math.max(1, Math.floor((room + 3.2 * rem) / Math.max(1, pitch)));
    const i = this.nav.index;
    if (i < this.start) this.start = i;
    else if (i >= this.start + fit) this.start = i - fit + 1;
    if (instant) this.track.style.transition = 'none';
    this.track.style.transform = `translateX(${-this.start * pitch}px)`;
    if (instant) {
      void this.track.offsetWidth;
      this.track.style.transition = '';
    }
  }
}

/* ------------------------------------------------------------------ */
/* Pages                                                               */
/* ------------------------------------------------------------------ */

/**
 * Strands one under the other. The focused one sits 26rem down (under the
 * tabs); with a featured block (Latest), its first strand sits at the bottom
 * of the first screen under the focused game's name and price.
 */
class StrandsPage {
  constructor(view, { featured = false } = {}) {
    this.view = view;
    this.strands = [];
    this.r = 0;
    this.featured = featured;
    this.inner = h('div', { class: 'st-strands' });
    this.promo = featured ? h('div', { class: 'st-promo' }) : null;
    this.el = h('div', { class: `st-page strands${featured ? ' with-promo' : ''}` }, this.promo, this.inner);
  }

  add(strand) {
    this.strands.push(strand);
    this.inner.append(strand.el);
    return strand;
  }

  pick(strand, how, i) {
    const r = this.strands.indexOf(strand);
    if (how === 'hover') {
      this.view.setZone('page', true);
      this.focus(r, i, true);
    } else {
      this.view.setZone('page', true);
      this.focus(r, i, true);
      this.view.openItem(strand.items[i]);
    }
  }

  fill(strand, promise) {
    promise
      .then((r) => {
        if (this.disposed) return;
        strand.setItems((r && r.items) || [], (how, i) => this.pick(strand, how, i));
        if (this.view.active && this.view.page === this && this.strands[this.r] === strand) this.focus(this.r, null, true);
        if (this.featured && strand === this.strands[0]) this.showPromo(strand.item);
      })
      .catch((e) => {
        if (!this.disposed) strand.failed(t('Can’t reach the Steam Store: {e}', { e: errText(e) }));
      });
  }

  get item() {
    const s = this.strands[this.r];
    return s ? s.item : null;
  }

  /** Has something to focus. */
  get ready() {
    return this.strands.some((s) => s.els.length);
  }

  focus(r = this.r, i = null, silent = false) {
    if (!this.strands.length) return;
    r = Math.max(0, Math.min(r, this.strands.length - 1));
    const changed = r !== this.r;
    this.strands.forEach((s) => s.nav.blur());
    this.r = r;
    const s = this.strands[r];
    if (i !== null) s.nav.set(Math.max(0, Math.min(i, s.els.length - 1)), { silent: true });
    if (this.view.zone === 'page') s.nav.refocus();
    s.scroll();
    this.place();
    if (changed && !silent) sfx.move();
    this.view.focused(s.item, { promo: this.featured && r === 0 });
    if (this.featured && r === 0) this.showPromo(s.item);
  }

  blur() {
    this.strands.forEach((s) => s.nav.blur());
  }

  place() {
    const s = this.strands[this.r];
    // The focused strand's top 26rem down (Latest's first one stays where it is).
    const y = !s || this.r === 0 ? 0 : Math.max(0, this.inner.offsetTop + s.el.offsetTop - 26 * parseFloat(getComputedStyle(document.documentElement).fontSize));
    this.el.style.transform = y ? `translateY(${-y}px)` : '';
    this.view.el.classList.toggle('st-deep', !this.featured || this.r > 0);
  }

  /** Latest's block over its first strand: the focused game's logo, line, rating and price. */
  showPromo(item) {
    if (!this.promo || !item) return;
    if (this.promo._appid === item.appid) return;
    this.promo._appid = item.appid;
    const name = h('div', { class: 'sp-title', text: item.name });
    let head = name;
    if (item.art && item.art.logo) {
      const logo = h('img', { class: 'sp-logo', alt: item.name, decoding: 'async', draggable: 'false' });
      logo.onerror = () => logo.replaceWith(name);
      logo.src = item.art.logo;
      head = logo;
    }
    const review = item.review && item.review.label ? `<span class="sp-review">${escapeHtml(item.review.label)}</span>` : '';
    const body = h(
      'div',
      { class: 'sp-body' },
      h('div', { class: 'sp-logo-slot' }, head),
      item.short ? h('div', { class: 'sp-short', text: item.short }) : null,
      h('div', { class: 'sp-line', html: `${review}<span class="sp-pricebox">${priceHtml(item)}</span>` })
    );
    this.promo.replaceChildren(body);
  }

  handle(action) {
    const s = this.strands[this.r];
    if (!s) return action === 'up' ? 'up' : false;
    if (action === 'left' || action === 'right') {
      if (s.nav.move(action === 'left' ? -1 : 1)) {
        sfx.move();
        s.scroll();
        this.view.focused(s.item, { promo: this.featured && this.r === 0 });
        if (this.featured && this.r === 0) this.showPromo(s.item);
      } else {
        sfx.bump();
        rumble(0.3, 40, { ui: true });
        if (s.nav.current) bump(s.nav.current, action);
      }
      return true;
    }
    if (action === 'up' || action === 'down') {
      const d = action === 'up' ? -1 : 1;
      let n = this.r + d;
      while (n >= 0 && n < this.strands.length && !this.strands[n].els.length) n += d;
      if (n < 0) return 'up';
      if (n >= this.strands.length) {
        sfx.bump();
        return true;
      }
      this.focus(n);
      return true;
    }
    if (action === 'confirm' && s.item) {
      this.view.openItem(s.item);
      return true;
    }
    if (action === 'options' && s.item) {
      this.view.itemOptions(s.item, s.nav.current);
      return true;
    }
    return false;
  }
}

/** A grid of tiles, 6 across, that loads more as it gets near its end (Deals, Browse). */
class GridPage {
  constructor(view, { load, filter = null, empty = 'Nothing here right now.' }) {
    this.view = view;
    this.load = load;
    this.filter = filter; // () => opens the sort / filter panel
    this.empty = empty;
    this.items = [];
    this.els = [];
    this.total = 0;
    this.asked = 0; // how far into Steam's list (ignored games are left out of what comes back)
    this.busy = false;
    this.zone = 'grid';
    this.cols = 6;
    this.grid = h('div', { class: 'st-grid' });
    this.countEl = h('div', { class: 'st-count' });
    this.note = h('div', { class: 'st-note' });
    this.wrap = h('div', { class: 'st-grid-wrap' }, this.countEl, this.grid, this.note);
    this.filterBtn = filter
      ? h('button', {
          class: 'lib-filter st-filter fx',
          html: icon('sort'),
          title: t('Sort and Filter'),
          onclick: () => {
            this.setZone('filter');
            this.filter(this.filterBtn);
          },
          onmouseenter: () => mouseActive() && this.view.setZone('page', true) && this.setZone('filter'),
        })
      : null;
    this.el = h('div', { class: 'st-page grid' }, this.filterBtn, this.wrap);
    this.nav = new FocusList([]);
    this.syncColumns();
    new ResizeObserver(() => this.syncColumns()).observe(this.el);
    on('settings', (k) => (k === 'libraryColumns' || k === 'uiScale' || k === null) && this.syncColumns());
  }

  syncColumns() {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    const wrapPx = this.el.clientWidth || window.innerWidth || 1920;
    const gap = 3.2;
    const defaultTile = 23.6;
    const usable = Math.max(157.6, wrapPx / rem - 34.4);
    const setting = state.settings.libraryColumns;
    const manual = typeof setting === 'number' ? setting : Number(setting);
    const cols = Number.isInteger(manual) && manual >= 5 && manual <= 12
      ? manual
      : Math.max(6, Math.min(14, Math.floor((usable + gap + 0.05) / (defaultTile + gap))));
    const tile = Math.min(defaultTile, Math.max(12, Math.floor(((usable - (cols - 1) * gap) / cols) * 100) / 100));
    this.cols = cols;
    this.grid.style.setProperty('--st-cols', String(cols));
    this.grid.style.setProperty('--st-tile', `${tile}rem`);
  }

  async reload() {
    this.syncColumns();
    this.items = [];
    this.els = [];
    this.total = 0;
    this.asked = 0;
    this.busy = false;
    this.grid.replaceChildren(...Array.from({ length: 12 }, () => h('div', { class: 'st-tile tall ghost' }, h('div', { class: 'st-art' }))));
    this.grid.style.transform = '';
    this.note.textContent = '';
    this.countEl.textContent = '';
    this.nav = new FocusList([]);
    this.gen = (this.gen || 0) + 1;
    await this.more(true);
  }

  async more(first = false) {
    if (this.busy || (!first && this.asked >= this.total)) return;
    this.busy = true;
    const gen = this.gen;
    let again = false;
    try {
      const r = await this.load(this.asked, 36);
      if (gen !== this.gen) return;
      this.asked += 36;
      if (first) this.grid.replaceChildren();
      // Up to 600 load here; the count shows everything Steam found.
      this.found = r.total || 0;
      this.total = Math.min(r.total || 0, 600);
      const fresh = (r.items || []).filter((it) => !this.items.some((x) => x.appid === it.appid));
      const base = this.els.length;
      const els = fresh.map((it, k) => {
        const el = storeTile(it, 'tall');
        const i = base + k;
        el.addEventListener('mouseenter', () => {
          if (!mouseActive()) return;
          this.view.setZone('page', true);
          this.setZone('grid');
          this.nav.set(i);
          this.place();
        });
        el.addEventListener('click', () => this.view.openItem(it));
        return el;
      });
      this.items.push(...fresh);
      this.els.push(...els);
      this.grid.append(...els);
      // Nothing left of this part: on to the next.
      again = !fresh.length && this.asked < this.total;
      const keep = this.nav.index;
      this.nav = new FocusList(this.els, { index: Math.max(0, keep) });
      if (!(this.view.zone === 'page' && this.zone === 'grid' && this.view.page === this)) this.nav.blur();
      else this.view.focused(this.item);
      this.countEl.textContent = this.total ? t('All: {n}', { n: Math.max(this.found || 0, this.items.length).toLocaleString() }) : '';
      this.note.textContent = this.items.length || again ? '' : t(this.empty);
    } catch (e) {
      if (gen !== this.gen) return;
      if (first) this.grid.replaceChildren();
      this.note.textContent = t('Can’t reach the Steam Store: {e}', { e: errText(e) });
    } finally {
      if (gen === this.gen) this.busy = false;
    }
    if (again) await this.more();
  }

  get item() {
    return this.zone === 'grid' ? this.items[this.nav.index] || null : null;
  }

  get ready() {
    return this.els.length > 0 || !!this.filterBtn;
  }

  setZone(z) {
    this.zone = z;
    if (this.filterBtn) this.filterBtn.classList.toggle('focused', z === 'filter' && this.view.zone === 'page');
    if (z === 'grid' && this.view.zone === 'page') this.nav.refocus();
    else this.nav.blur();
    return true;
  }

  focus() {
    this.syncColumns();
    if (!this.els.length && this.filterBtn) this.zone = 'filter';
    this.setZone(this.zone);
    this.place();
    this.view.focused(this.item);
  }

  blur() {
    this.nav.blur();
    if (this.filterBtn) this.filterBtn.classList.remove('focused');
  }

  /** Keep row 0 at the top; center every row below it inside the visible viewport so tiles never clip at the bottom. */
  place() {
    const el = this.nav.current;
    this.view.el.classList.add('st-deep');
    if (!el) return;
    const row = Math.floor(this.nav.index / this.cols);
    let y = 0;
    if (row > 0) {
      const viewH = this.el.clientHeight || 0;
      const tileTop = el.offsetTop;
      const tileH = el.offsetHeight || 0;
      if (viewH > 0 && tileH > 0) {
        y = Math.max(0, Math.round(tileTop - (viewH - tileH) / 2));
      } else {
        y = Math.max(0, tileTop - this.countEl.offsetTop);
      }
    }
    this.grid.style.transform = '';
    this.wrap.style.transform = y ? `translateY(${-y}px)` : '';
    if (this.items.length - this.nav.index < this.cols * 3) this.more();
  }

  handle(action) {
    if (this.zone === 'filter') {
      if (action === 'confirm') this.filter(this.filterBtn);
      else if (action === 'right' && this.els.length) {
        sfx.move();
        this.setZone('grid');
        this.place();
        this.view.focused(this.item);
      } else if (action === 'up') return 'up';
      else if (action === 'left' || action === 'down' || action === 'right') sfx.bump();
      else return false;
      return true;
    }
    const n = this.els.length;
    const i = this.nav.index;
    const c = this.cols;
    let ni = null;
    if (action === 'left') {
      if (i % c === 0) {
        if (this.filterBtn) {
          sfx.move();
          this.setZone('filter');
          return true;
        }
      } else ni = i - 1;
    } else if (action === 'right') ni = (i + 1) % c === 0 ? null : i + 1;
    else if (action === 'up') {
      if (i < c) return 'up';
      ni = i - c;
    } else if (action === 'down') {
      ni = i + c;
      if (ni >= n && Math.floor(i / c) < Math.floor((n - 1) / c)) ni = n - 1;
    } else if (action === 'confirm') {
      if (this.item) this.view.openItem(this.item);
      return true;
    } else if (action === 'options') {
      if (this.item) this.view.itemOptions(this.item, this.nav.current);
      return true;
    } else return false;
    if (ni === null || ni < 0 || ni >= n) {
      sfx.bump();
      rumble(0.3, 40, { ui: true });
      if (this.nav.current) bump(this.nav.current, action);
      return true;
    }
    this.nav.set(ni);
    sfx.move();
    this.place();
    this.view.focused(this.item);
    return true;
  }
}

/* ------------------------------------------------------------------ */
/* The store                                                           */
/* ------------------------------------------------------------------ */

const TABS = [
  { key: 'latest', label: 'Latest' },
  { key: 'collections', label: 'Collections' },
  { key: 'deals', label: 'Deals' },
  { key: 'gamepass', label: 'Game Pass' },
  { key: 'browse', label: 'Browse' },
];

const BROWSE_SORTS = [
  { value: 'topSellers', label: 'Top Sellers' },
  { value: 'mostPlayed', label: 'Most Played' },
  { value: 'trending', label: 'Trending' },
  { value: 'name', label: 'Name (A–Z)' },
];
const BROWSE_PRICES = [
  { value: 'all', label: 'All' },
  { value: 'free', label: 'Free to Play' },
  { value: 'sale', label: 'On Sale' },
];

export class StoreView {
  constructor(router) {
    this.router = router;
    this.name = 'store';
    this.usesHero = true;
    this.tab = 'latest';
    this.zone = 'page';
    this.pages = {};
    this.browse = { sort: 'topSellers', price: 'all', tag: null };
    this.build();
    on('games', () => this.active && this.repaintPrices());
    this.prefs = prefsKey(storePrefs());
    on('settings', () => this.syncPrefs());
  }

  /** The Steam account's store preferences changed: every list again without what they hide. */
  syncPrefs() {
    const key = prefsKey(storePrefs());
    if (key === this.prefs) return;
    this.prefs = key;
    for (const page of Object.values(this.pages)) page.disposed = true;
    this.pages = {};
    if (this.active) this.setTab(this.tab, null);
  }

  build() {
    this.tabEls = TABS.map((tab, i) =>
      h('button', {
        class: 'lib-tab fx',
        html: tabHtml(t(tab.label)),
        onclick: () => {
          this.setZone('tabs', true);
          this.tabNav.set(i, { silent: true });
          this.setTab(tab.key);
        },
        onmouseenter: () => {
          if (!mouseActive()) return;
          this.setZone('tabs', true);
          this.tabNav.set(i, { silent: true });
        },
      })
    );
    this.searchBtn = h('button', {
      class: 'st-search fx',
      title: t('Search'),
      html: icon('search'),
      onclick: () => this.openSearch(),
      onmouseenter: () => {
        if (!mouseActive()) return;
        this.setZone('tabs', true);
        this.tabNav.set(this.tabEls.length, { silent: true });
      },
    });
    this.tabNav = new FocusList([...this.tabEls, this.searchBtn]);
    this.body = h('div', { class: 'st-body' });
    this.hints = h('div', { class: 'st-hints' });
    renderHints(this.hints, [
      ['y', 'Search'],
      ['options', 'Options'],
      ['back', 'Back'],
    ]);
    this.el = h(
      'section',
      { class: 'view store-view' },
      h('header', { class: 'lib-header st-header' }, h('div', { class: 'lib-badge', html: icon('bag') }), h('div', { class: 'lib-title', text: t('Steam Store') })),
      h('nav', { class: 'lib-tabs st-tabs' }, ...this.tabEls),
      this.searchBtn,
      this.body,
      this.hints
    );
    this.el.addEventListener(
      'wheel',
      (e) => {
        const now = performance.now();
        if (now - (this.lastWheel || 0) < 110 || !this.page) return;
        this.lastWheel = now;
        if (this.zone !== 'page') this.setZone('page', true);
        this.handle(e.deltaY > 0 ? 'down' : 'up');
      },
      { passive: true }
    );
  }

  /* ---------------------------------------------------------------- */

  makePage(key) {
    if (this.pages[key]) return this.pages[key];
    let page;
    if (key === 'latest') {
      page = new StrandsPage(this, { featured: true });
      const feat = page.add(new Strand({ title: t('Featured'), kind: 'wide', cls: 'featured' }));
      page.fill(feat, storeFeatured().then((items) => ({ items })));
      const rows = [
        ['Top Sellers', { sort: SORT.topSellers, filters: { released_only: true, type_filters: games } }],
        ['Trending', { sort: SORT.trending, filters: { released_only: true, type_filters: games } }],
        ['Special Offers', { sort: SORT.topSellers, filters: { released_only: true, type_filters: games, price_filters: { min_discount_percent: 1 } } }],
        ['Most Played', { sort: SORT.mostPlayed, filters: { released_only: true, type_filters: games } }],
        ['Free to Play', { sort: SORT.topSellers, filters: { released_only: true, type_filters: games, price_filters: { only_free_items: true } } }],
        ['Coming Soon', { sort: SORT.topSellers, filters: { coming_soon_only: true, type_filters: games } }],
      ];
      for (const [title, q] of rows) {
        const s = page.add(new Strand({ title: t(title) }));
        page.fill(s, query({ start: 0, count: 18, ...q }));
      }
    } else if (key === 'collections') {
      page = new StrandsPage(this);
      for (const [id, fallback] of GENRES) {
        const s = page.add(new Strand({ title: t(fallback) }));
        genreName(id, fallback).then((n) => (s.title = n));
        page.fill(s, query({ start: 0, count: 18, sort: SORT.topSellers, filters: { released_only: true, type_filters: games, tagids_must_match: [{ tagids: [id] }] } }));
      }
    } else if (key === 'gamepass') {
      page = new StrandsPage(this, { featured: true });
      const pop = page.add(new Strand({ title: t('Most Popular'), kind: 'wide', cls: 'featured' }));
      const recent = page.add(new Strand({ title: t('Recently Added') }));
      const leaving = page.add(new Strand({ title: t('Leaving Soon') }));
      const coming = page.add(new Strand({ title: t('Coming Soon') }));
      const all = page.add(new Strand({ title: t('All PC Game Pass') }));
      const shelvesP = api.gamepassShelves(lang());
      page.fill(pop, shelvesP.then((r) => ({ items: (r && r.mostPopular) || [] })));
      page.fill(recent, shelvesP.then((r) => ({ items: (r && r.recentlyAdded) || [] })));
      page.fill(leaving, shelvesP.then((r) => ({ items: (r && r.leavingSoon) || [] })));
      page.fill(coming, shelvesP.then((r) => ({ items: (r && r.comingSoon) || [] })));
      page.fill(all, api.gamepassBrowse({ start: 0, count: 48, category: '' }, lang()));
    } else if (key === 'deals') {
      page = new GridPage(this, {
        load: (start, count) => query({ start, count, sort: SORT.topSellers, filters: { released_only: true, type_filters: games, price_filters: { min_discount_percent: 1 } } }),
        empty: 'No deals right now.',
      });
      page.reload();
    } else {
      page = new GridPage(this, {
        load: (start, count) => {
          const b = this.browse;
          const filters = { released_only: true, type_filters: games };
          if (b.price === 'free') filters.price_filters = { only_free_items: true };
          if (b.price === 'sale') filters.price_filters = { min_discount_percent: 1 };
          if (b.tag) filters.tagids_must_match = [{ tagids: [b.tag] }];
          return query({ start, count, sort: SORT[b.sort] || SORT.topSellers, filters });
        },
        filter: (anchor) => this.browseFilters(anchor),
      });
      page.reload();
    }
    this.pages[key] = page;
    return page;
  }

  get page() {
    return this.pages[this.tab] || null;
  }

  setTab(key, sound = 'tab') {
    if (key === this.tab && this.page) return;
    if (this.page) this.page.blur();
    this.tab = key;
    if (sound) sfx[sound]();
    markTabs(this.tabEls, (i) => TABS[i].key === key);
    const page = this.makePage(key);
    this.body.replaceChildren(page.el);
    if (page.el.classList.contains('st-enter')) {
      page.el.classList.remove('st-enter');
      void page.el.offsetWidth;
    }
    page.el.classList.add('st-enter');
    if (this.zone === 'tabs') page.focus();
    this.applyZone();
  }

  setZone(zone, silent = false) {
    if (zone === this.zone) return true;
    this.zone = zone;
    if (!silent) sfx.move();
    this.applyZone();
    return true;
  }

  applyZone() {
    this.tabNav.blur();
    if (this.zone === 'tabs') {
      this.tabNav.refocus();
      if (this.page) this.page.blur();
    } else if (this.page) this.page.focus();
  }

  /** The focused game: its art behind the store (a moment after the move, as Home). */
  focused(item, { promo = false } = {}) {
    clearTimeout(this.heroTimer);
    if (!this.active) return;
    const url = heroOf(item);
    if (!url) return;
    this.heroTimer = setTimeout(() => this.active && heroBg.set(url, { still: !promo }), promo ? 120 : 260);
  }

  repaintPrices() {
    for (const el of this.el.querySelectorAll('.st-tile')) {
      if (el._item) {
        const price = priceHtml(el._item);
        if (price === el._price) continue;
        el.querySelector('.st-price').innerHTML = price;
        el._price = price;
      }
    }
  }

  openItem(item) {
    if (!item) return;
    sfx.select();
    this.router.open('storeapp', { appid: item.appid, item });
  }

  itemOptions(item, anchor) {
    sfx.select();
    storeItemOptions(item, anchor);
  }

  async browseFilters(anchor) {
    sfx.select();
    const page = this.pages.browse;
    const tags = await Promise.all(GENRES.map(async ([id, fb]) => ({ value: id, label: await genreName(id, fb) })));
    const genres = [{ value: null, label: t('All Genres') }, ...tags];
    await filterPanel({
      anchor,
      rows: () => [
        {
          type: 'value',
          label: 'Sort by',
          value: () => BROWSE_SORTS.find((s) => s.value === this.browse.sort).label,
          run: async (el) => {
            const c = await optionsMenu({ anchor: el, index: BROWSE_SORTS.findIndex((s) => s.value === this.browse.sort), items: BROWSE_SORTS.map((s) => ({ ...s, checked: s.value === this.browse.sort })) });
            if (c && c.value !== this.browse.sort) {
              this.browse.sort = c.value;
              page.reload();
            }
          },
        },
        { type: 'divider' },
        { type: 'header', label: 'Filters' },
        {
          type: 'value',
          label: 'Genre',
          value: () => (this.browse.tag ? (genres.find((g) => g.value === this.browse.tag) || {}).label : ''),
          run: async (el) => {
            const c = await optionsMenu({ anchor: el, index: Math.max(0, genres.findIndex((g) => g.value === this.browse.tag)), items: genres.map((g) => ({ ...g, checked: g.value === this.browse.tag })) });
            if (c && c.value !== this.browse.tag) {
              this.browse.tag = c.value;
              page.reload();
            }
          },
        },
        {
          type: 'value',
          label: 'Price',
          value: () => (this.browse.price === 'all' ? '' : BROWSE_PRICES.find((p) => p.value === this.browse.price).label),
          run: async (el) => {
            const c = await optionsMenu({ anchor: el, index: BROWSE_PRICES.findIndex((p) => p.value === this.browse.price), items: BROWSE_PRICES.map((p) => ({ ...p, checked: p.value === this.browse.price })) });
            if (c && c.value !== this.browse.price) {
              this.browse.price = c.value;
              page.reload();
            }
          },
        },
        {
          type: 'button',
          label: 'Reset Filters',
          disabled: () => this.browse.price === 'all' && !this.browse.tag,
          run: () => {
            this.browse.price = 'all';
            this.browse.tag = null;
            page.reload();
          },
        },
      ],
    });
    if (page.filterBtn) page.filterBtn.classList.toggle('filtered', this.browse.price !== 'all' || !!this.browse.tag);
  }

  openSearch() {
    sfx.select();
    openStoreSearch(this.router, { preferGamepass: this.tab === 'gamepass' });
  }

  handle(action) {
    if (action === 'l1' || action === 'r1') {
      const i = TABS.findIndex((x) => x.key === this.tab) + (action === 'l1' ? -1 : 1);
      if (i < 0 || i >= TABS.length) {
        sfx.bump();
        return true;
      }
      this.tabNav.set(i, { silent: true });
      this.setTab(TABS[i].key);
      return true;
    }
    if (action === 'y') {
      this.openSearch();
      return true;
    }
    if (this.zone === 'tabs') {
      if (action === 'left' || action === 'right') {
        if (this.tabNav.move(action === 'left' ? -1 : 1)) {
          sfx.move();
          const tab = TABS[this.tabNav.index];
          if (tab) this.setTab(tab.key, null);
          this.applyZone();
        } else sfx.bump();
      } else if (action === 'confirm') {
        if (this.tabNav.index >= TABS.length) this.openSearch();
        else this.setTab(TABS[this.tabNav.index].key);
      } else if (action === 'down') {
        if (this.page && this.page.ready) {
          if (this.tabNav.index >= TABS.length) this.tabNav.set(TABS.findIndex((x) => x.key === this.tab), { silent: true });
          this.setZone('page');
        } else sfx.bump();
      } else if (action === 'up') sfx.bump();
      else return false;
      return true;
    }
    if (!this.page) return false;
    const r = this.page.handle(action);
    if (r === 'up') {
      this.tabNav.set(TABS.findIndex((x) => x.key === this.tab), { silent: true });
      this.setZone('tabs');
      return true;
    }
    return r;
  }

  show(params = {}, dir) {
    this.active = true;
    if (dir !== 'back') {
      if (params.tab && TABS.some((x) => x.key === params.tab)) this.tab = params.tab;
      this.zone = 'page';
    }
    this.tabNav.set(TABS.findIndex((x) => x.key === this.tab), { silent: true });
    const first = !this.page;
    this.setTab(this.tab, null);
    if (!first && this.page) {
      this.page.focus();
      // The tabs kept the focus from last time when it was left from there.
      this.applyZone();
    }
    this.repaintPrices();
    refreshStorePrefs();
  }

  hide() {
    this.active = false;
    clearTimeout(this.heroTimer);
    heroBg.deep(false);
    // Keep the active tab for Back navigation; drop hidden tabs' image trees.
    for (const k of Object.keys(this.pages)) {
      if (k !== this.tab) {
        if (this.pages[k]) this.pages[k].disposed = true;
        delete this.pages[k];
      }
    }
  }
}

/** Options on a store tile: its page, store page, a download for owned, free, or Game Pass games. */
export function storeItemOptions(item, anchor) {
  const g = ownedGame(item.appid, item);
  if (item.source === 'xbox') {
    const pid = item.productId || String(item.appid || '').replace(/^xbox:/i, '');
    return optionsMenu({
      title: item.name,
      anchor,
      wide: true,
      items: [
        g && isInstalled(g) ? { label: 'Play', icon: 'play', run: () => launchGame(g, { from: anchor }) } : null,
        g && !isInstalled(g) ? { label: 'Download', icon: 'download', run: () => startInstall(g) } : null,
        !g && !item.comingSoon ? { label: 'Download', icon: 'download', run: () => startXboxProductInstall(pid, item.name) } : null,
        { label: 'Open in the Xbox App', icon: 'download', run: () => api.downloadsOpenXbox(pid) },
      ].filter(Boolean),
    });
  }
  return optionsMenu({
    title: item.name,
    anchor,
    wide: true,
    items: [
      g && isInstalled(g) ? { label: 'Play', icon: 'play', run: () => launchGame(g, { from: anchor }) } : null,
      g && !isInstalled(g) ? { label: 'Download', icon: 'download', run: () => startInstall(g) } : null,
      !g && item.price && item.price.free ? { label: 'Download', icon: 'download', run: () => installFree(item) } : null,
      { label: 'View in Steam', icon: 'steam', run: () => api.openExternal(`steam://store/${item.appid}`) },
    ].filter(Boolean),
  });
}

/** A free game the account doesn't have yet: Steam's install dialog adds it. */
function installFree(item) {
  api.openExternal(`steam://install/${item.appid}`);
  pushNotification({ title: 'Confirm the install in Steam', body: item.name, icon: 'download', kind: 'downloads', silent: true });
}

/* ------------------------------------------------------------------ */
/* A game's page                                                       */
/* ------------------------------------------------------------------ */

const textHtml = (s) =>
  String(s || '')
    .split('\n')
    .map((line) => (line.startsWith('# ') ? `<h3>${escapeHtml(line.slice(2))}</h3>` : line ? `<p>${escapeHtml(line)}</p>` : ''))
    .join('');

export class StoreAppView {
  constructor(router) {
    this.router = router;
    this.name = 'storeapp';
    this.usesHero = true;
    this.rows = [];
    this.r = 0;
    this.trailers = [];
    this.mediaItems = [];
    this.bgTrailerTimer = 0;
    this.stopBgTrailer = null;
    this.bgTrailerActive = false;
    this.bgTrailerMuted = true;
    this.bgVid = h('video', { class: 'sa-trailer-vid', muted: true, playsInline: true, loop: true });
    this.bgWrap = h('div', { class: 'sa-trailer-bg' }, this.bgVid);
    this.trailerMuteBtn = h('button', {
      class: 'sa-tr-pill-btn',
      html: `${icon('mute')}<span>${escapeHtml(t('Sound'))}</span>`,
      onclick: (e) => { e.stopPropagation(); this.toggleBgTrailerMute(); },
    });
    this.trailerFullBtn = h('button', {
      class: 'sa-tr-pill-btn',
      html: `${icon('play')}<span>${escapeHtml(t('Watch Trailer'))}</span>`,
      onclick: (e) => { e.stopPropagation(); this.openPrimaryTrailer(); },
    });
    this.trailerBar = h('div', { class: 'sa-trailer-bar' }, this.trailerMuteBtn, this.trailerFullBtn);
    this.scroller = h('div', { class: 'sa-scroller' });
    this.hints = h('div', { class: 'st-hints' });
    this.el = h('section', { class: 'view storeapp-view' }, this.bgWrap, this.scroller, this.trailerBar, this.hints);
    this.updateHints();
    this.el.addEventListener(
      'wheel',
      (e) => {
        const now = performance.now();
        if (now - (this.lastWheel || 0) < 110) return;
        this.lastWheel = now;
        this.handle(e.deltaY > 0 ? 'down' : 'up');
      },
      { passive: true }
    );
    on('games', () => this.active && this.item && this.renderTop());
    on('downloads', () => this.active && this.item && this.renderTop());
    on('overlay', (count) => {
      if (!this.active || !this.bgTrailerActive) return;
      if (count > 0) {
        this.bgVid.pause();
        if (!this.bgTrailerMuted) emit('trailer-audio', false);
      } else if (this.r === 0) {
        this.bgVid.play().catch(() => {});
        if (!this.bgTrailerMuted) emit('trailer-audio', true);
      }
    });
  }

  updateHints() {
    const hasTr = this.trailers.length > 0 && this.r === 0;
    const list = [];
    if (hasTr) {
      if (this.bgTrailerActive) list.push(['x', this.bgTrailerMuted ? 'Sound' : 'Mute']);
      list.push(['y', 'Trailer']);
    }
    list.push(['options', 'Options'], ['back', 'Back']);
    renderHints(this.hints, list);
  }

  syncTrailerBar() {
    const hasTr = this.trailers.length > 0 && this.r === 0;
    this.trailerBar.classList.toggle('show', hasTr);
    this.trailerMuteBtn.style.display = this.bgTrailerActive ? '' : 'none';
    this.trailerMuteBtn.innerHTML = `${icon(this.bgTrailerMuted ? 'mute' : 'volume')}<span>${escapeHtml(t(this.bgTrailerMuted ? 'Sound' : 'Mute'))}</span>`;
    this.updateHints();
  }

  clearBgTrailer() {
    clearTimeout(this.bgTrailerTimer);
    this.bgTrailerTimer = 0;
    if (this.stopBgTrailer) {
      this.stopBgTrailer();
      this.stopBgTrailer = null;
    }
    this.bgTrailerActive = false;
    this.bgTrailerMuted = true;
    this.bgWrap.classList.remove('playing');
    emit('trailer-audio', false);
    this.syncTrailerBar();
  }

  scheduleBgTrailer() {
    this.clearBgTrailer();
    if (!this.active || !this.trailers.length || document.body.classList.contains('reduce-motion')) {
      this.syncTrailerBar();
      return;
    }
    const primary = this.trailers[0];
    this.syncTrailerBar();
    const myGen = this.gen;
    this.bgTrailerTimer = setTimeout(() => {
      if (!this.active || myGen !== this.gen || this.r > 0 || overlayCount() > 0) return;
      this.stopBgTrailer = attachTrailer(this.bgVid, primary, {
        background: true,
        muted: true,
        onReady: () => {
          if (!this.active || myGen !== this.gen) return;
          this.bgTrailerActive = true;
          this.bgWrap.classList.add('playing');
          if (this.r > 0 || overlayCount() > 0) this.bgVid.pause();
          this.syncTrailerBar();
        },
        onError: () => {
          if (myGen !== this.gen) return;
          if (!this.bgTrailerMuted) emit('trailer-audio', false);
          this.bgTrailerActive = false;
          this.bgWrap.classList.remove('playing');
          this.syncTrailerBar();
        },
      });
    }, 1100);
  }

  toggleBgTrailerMute() {
    if (!this.bgTrailerActive) return;
    this.bgTrailerMuted = !this.bgTrailerMuted;
    this.bgVid.muted = this.bgTrailerMuted;
    sfx.move();
    emit('trailer-audio', !this.bgTrailerMuted && !this.bgVid.paused);
    this.syncTrailerBar();
  }

  openMediaAt(idx) {
    if (!this.mediaItems.length) return;
    sfx.select();
    if (this.bgTrailerActive) {
      this.bgVid.pause();
      if (!this.bgTrailerMuted) emit('trailer-audio', false);
    }
    openStoreMediaViewer(this.mediaItems, idx, {
      gameName: (this.item && this.item.name) || (this.details && this.details.name) || '',
      onClose: () => {
        if (this.active && this.bgTrailerActive && this.r === 0 && overlayCount() === 0) {
          this.bgVid.play().catch(() => {});
          if (!this.bgTrailerMuted) emit('trailer-audio', true);
        }
      },
    });
  }

  openPrimaryTrailer() {
    if (!this.trailers.length) return;
    this.openMediaAt(0);
  }

  /** Paint at once from the tile's item, then fill in the page's details. */
  async load(appid, item) {
    const targetId = String(appid || '');
    this.appid = null;
    this.item = item || null;
    this.isXbox = (item && item.source === 'xbox') || targetId.startsWith('xbox:');
    this.productId = this.isXbox ? ((item && item.productId) || targetId.replace(/^xbox:/i, '')).toUpperCase() : '';
    this.details = null;
    this.trailers = [];
    this.mediaItems = [];
    this.clearBgTrailer();
    this.r = 0;
    this.render();
    const my = (this.gen = (this.gen || 0) + 1);
    try {
      const d = this.isXbox ? await api.gamepassProduct(this.productId, lang()) : await api.storeApp(targetId, lang());
      if (my !== this.gen || !this.active) return;
      this.appid = targetId;
      this.details = d;
      if (d.item) this.item = d.item;
      if (!this.item) this.item = { appid: this.appid, productId: this.productId, source: this.isXbox ? 'xbox' : 'steam', name: d.name || '', art: {}, price: null };
      this.trailers = (Array.isArray(d.trailers) && d.trailers.length ? d.trailers : (this.item && Array.isArray(this.item.trailers) ? this.item.trailers : []));
      this.render();
      this.scheduleBgTrailer();
      if (!this.isXbox && Array.isArray(d.dlc) && d.dlc.length) {
        const r = await api.storeItems(d.dlc.slice(0, 24).map(String), lang()).catch(() => null);
        if (my !== this.gen || !this.active || !r || !r.items || !r.items.length) return;
        this.dlc = allowedItems(r.items, storePrefs());
        if (this.dlc.length) this.render(true);
      }
    } catch (e) {
      if (my !== this.gen || !this.active) return;
      this.appid = targetId;
      this.error = errText(e);
      this.render();
    }
  }

  /** The CTA as the PS5's: Play / Download for what the library or Game Pass has, else the store's page. */
  primary() {
    const it = this.item;
    const g = ownedGame(this.appid, it);
    if (g && isInstalled(g)) return { label: 'Play', icon: 'play', run: (el) => launchGame(g, { from: el }) };
    if (g) return { label: 'Download', icon: 'download', run: () => startInstall(g) };
    if (this.isXbox) {
      const soon = (it && it.comingSoon) || (this.details && this.details.comingSoon);
      if (soon) return { label: 'Open in the Xbox App', icon: 'download', withIcon: true, run: () => api.downloadsOpenXbox(this.productId) };
      return { label: 'Download', icon: 'download', run: () => startXboxProductInstall(this.productId, (it && it.name) || (this.details && this.details.name) || '') };
    }
    const free = (it && it.price && it.price.free) || (this.details && this.details.free);
    if (free) return { label: 'Download', icon: 'download', run: () => installFree(it || { appid: this.appid, name: '' }) };
    const soon = (it && it.comingSoon) || (this.details && this.details.comingSoon);
    return { label: soon ? 'View in Steam' : 'Buy in Steam', icon: 'steam', withIcon: true, run: () => this.toSteam() };
  }

  toSteam() {
    sfx.select();
    api.openExternal(`steam://store/${this.appid}`);
  }

  renderTop() {
    if (!this.topEl) return;
    // Only when its button or price changes (the library, a download), not on every progress tick.
    const key = `${this.primary().label}|${priceHtml(this.item)}`;
    if (key === this.topKey) return;
    const fresh = this.buildTop();
    this.topEl.replaceWith(fresh);
    this.topEl = fresh;
    const row = this.rows[0];
    if (row) {
      row.els = [...fresh.querySelectorAll('.sa-actions .hub-btn')];
      row.nav = new FocusList(row.els, { index: Math.min(row.nav.index, row.els.length - 1) });
      if (this.r !== 0) row.nav.blur();
    }
  }

  buildTop() {
    const it = this.item || { name: '', art: {} };
    const d = this.details || {};
    const name = h('div', { class: 'sa-title', text: it.name || d.name || '' });
    let head = name;
    if (it.art && it.art.logo) {
      const logo = h('img', { class: 'sa-logo', alt: it.name, decoding: 'async', draggable: 'false' });
      logo.onerror = () => logo.replaceWith(name);
      logo.src = it.art.logo;
      head = logo;
    }
    const who = [it.developer, it.publisher && it.publisher !== it.developer ? it.publisher : ''].filter(Boolean).join(' · ');
    const rev = it.review && it.review.label ? `${escapeHtml(it.review.label)}${it.review.percent != null ? ` · ${it.review.percent}%` : ''}` : '';
    const p = this.primary();
    this.topKey = `${p.label}|${priceHtml(it)}`;
    const actions = [p, { label: 'Options', icon: 'more', round: true, run: (el) => this.options(el) }];
    const btns = actions.map((a, i) =>
      h('button', {
        class: `hub-btn${i === 0 ? ' primary' : ''}${a.round ? ' round' : ''} fx`,
        html: a.round ? icon(a.icon) : `${i === 0 && !a.withIcon ? '' : icon(a.icon)}<span>${escapeHtml(t(a.label))}</span>`,
        title: t(a.label),
        onclick: (e) => {
          this.focusRow(0, i, true);
          a.run(e.currentTarget);
        },
        onmouseenter: () => mouseActive() && this.focusRow(0, i, true),
      })
    );
    btns.forEach((b, i) => (b._run = actions[i].run));
    return h(
      'div',
      { class: 'sa-top' },
      h('div', { class: 'sa-head' }, head),
      who ? h('div', { class: 'sa-who', text: who }) : null,
      h(
        'div',
        { class: 'sa-facts' },
        rev ? h('span', { class: 'sa-review', html: `${icon('star')}${rev}` }) : null,
        it.rating && it.rating.image ? h('img', { class: 'sa-rating', src: it.rating.image, alt: it.rating.rating || '', decoding: 'async' }) : null,
        it.comingSoon || d.comingSoon || d.released ? h('span', { class: 'sa-date', text: it.comingSoon || d.comingSoon ? releaseLabel(it) : d.released }) : null
      ),
      h('div', { class: 'sa-price', html: priceHtml(it) }),
      h('div', { class: 'sa-actions' }, ...btns),
      it.short || d.short ? h('div', { class: 'sa-short', text: it.short || d.short }) : null,
      this.error ? h('div', { class: 'sa-error', text: t('Can’t reach the Steam Store: {e}', { e: this.error }) }) : null
    );
  }

  render(keep = false) {
    const it = this.item;
    const d = this.details;
    const keepR = keep ? this.r : 0;
    const keepI = keep && this.rows[this.r] ? this.rows[this.r].nav.index : 0;
    this.rows = [];
    this.topEl = this.buildTop();
    const parts = [this.topEl];
    this.rows.push({ el: this.topEl, els: [...this.topEl.querySelectorAll('.sa-actions .hub-btn')], kind: 'actions' });

    const section = (title, kind, els, onPick, cls = '') => {
      const track = h('div', { class: 'st-track' }, ...els);
      const el = h('section', { class: `sa-section ${cls}` }, h('h2', { class: 'st-label', text: t(title) }), h('div', { class: 'st-clip' }, track));
      const row = { el, els, kind, track, start: 0, onPick };
      els.forEach((e, i) => {
        e.addEventListener('click', () => {
          this.focusRow(this.rows.indexOf(row), i, true);
          onPick(i, e);
        });
        e.addEventListener('mouseenter', () => mouseActive() && this.focusRow(this.rows.indexOf(row), i, true));
      });
      this.rows.push(row);
      parts.push(el);
    };

    const shots = (it && it.screenshots) || [];
    const trailers = this.trailers || [];
    this.mediaItems = [
      ...trailers.map((tr) => ({ type: 'trailer', trailer: tr })),
      ...shots.map((s) => ({ type: 'screenshot', shot: s })),
    ];
    if (this.mediaItems.length) {
      const mediaTitle = trailers.length ? 'Media' : 'Screenshots';
      const fallbackThumb = (shots[0] && shots[0].thumb) || (it && it.art && (it.art.hero || it.art.header)) || '';
      section(
        mediaTitle,
        'media',
        this.mediaItems.map((m) => {
          if (m.type === 'trailer') {
            return h(
              'button',
              { class: 'sa-shot sa-trailer-card fx', tabindex: -1 },
              remoteImg(m.trailer.thumb || fallbackThumb, fallbackThumb),
              h('span', { class: 'sa-tr-scrim' }),
              h('span', { class: 'sa-tr-play', html: icon('play') }),
              h('span', { class: 'sa-tr-badge', text: t('Trailer') }),
              h('span', { class: 'sa-tr-name', text: m.trailer.name || t('Trailer') })
            );
          }
          return h('button', { class: 'sa-shot fx', tabindex: -1 }, remoteImg(m.shot.thumb, m.shot.full));
        }),
        (i) => {
          if (!trailers.length) {
            sfx.select();
            screenshotViewer(shots, i);
          } else {
            this.openMediaAt(i);
          }
        }
      );
    }
    const editions = (it && it.editions) || [];
    if (editions.length > 1 || (editions.length === 1 && d && d.editions && d.editions.length > 1)) {
      section(
        'Editions',
        'editions',
        editions.map((e) =>
          h(
            'button',
            { class: 'sa-edition fx', tabindex: -1 },
            h('div', { class: 'se-art' }, remoteImg(it.art.header, null)),
            h('div', { class: 'se-name', text: e.name || '' }),
            h('div', { class: 'se-price', html: `${e.discount ? `<span class="sp-disc">-${e.discount}%</span>` : ''}${e.original ? `<s class="sp-orig">${escapeHtml(e.original)}</s>` : ''}<span class="sp-final">${escapeHtml(e.final || '')}</span>` }),
            h('div', { class: 'se-cta', html: `${icon('steam')}<span>${escapeHtml(t('Buy in Steam'))}</span>` })
          )
        ),
        () => this.toSteam(),
        'editions'
      );
    }
    if (this.dlc && this.dlc.length) {
      section(
        'Add-Ons',
        'dlc',
        this.dlc.map((x) => storeTile(x, 'tall')),
        (i) => {
          sfx.select();
          this.router.open('storeapp', { appid: this.dlc[i].appid, item: this.dlc[i], same: true });
        }
      );
    }
    if (d) {
      const cards = [];
      const card = (title, lines, open) => {
        const el = h('button', { class: 'sa-card fx', tabindex: -1 }, h('div', { class: 'sc-title', text: t(title) }), h('div', { class: 'sc-body', html: lines }));
        el._open = open;
        cards.push(el);
      };
      if (d.about) card('About This Game', textHtml(d.about.split('\n').slice(0, 14).join('\n')), () => infoDialog({ title: 'About This Game', html: `<div class="sa-about">${textHtml(d.about)}</div>` }));
      const facts = [
        ['Release Date', d.released],
        ['Developer', (d.developers || (it && it.developer ? [it.developer] : [])).join(', ')],
        ['Publisher', (d.publishers || (it && it.publisher ? [it.publisher] : [])).join(', ')],
        ['Genre', d.genres || (it && Array.isArray(it.categories) ? it.categories.join(', ') : '')],
        ['Metacritic', d.metacritic],
        ['Achievements', d.achievements],
        ['Controller Support', d.controller === 'full' ? t('controller|Full') : d.controller === 'partial' ? t('controller|Partial') : ''],
        ['Included', Array.isArray(d.bundleParts) && d.bundleParts.length ? d.bundleParts.map((b) => b.name).join(', ') : ''],
      ].filter(([, v]) => v !== undefined && v !== null && v !== '');
      const factsHtml = facts.map(([k, v]) => `<div class="sa-fact"><span>${escapeHtml(t(k))}</span><b>${escapeHtml(String(v))}</b></div>`).join('');
      if (facts.length) card('Game Info', factsHtml, () => infoDialog({ title: 'Game Info', html: `${factsHtml}${d.features ? `<div class="sa-fact wide"><span>${escapeHtml(t('Features'))}</span><b>${escapeHtml(d.features)}</b></div>` : ''}${d.legal ? `<p class="sa-legal">${escapeHtml(d.legal)}</p>` : ''}` }));
      if (d.minimum || d.recommended) {
        const req = textHtml([d.minimum, d.recommended].filter(Boolean).join('\n\n'));
        card('System Requirements', textHtml((d.minimum || d.recommended).split('\n').slice(0, 9).join('\n')), () => infoDialog({ title: 'System Requirements', html: `<div class="sa-about">${req}</div>` }));
      }
      if (d.languages) card('Languages', textHtml(d.languages), () => infoDialog({ title: 'Languages', html: `<div class="sa-about">${textHtml(d.languages)}</div>` }));
      if (cards.length) {
        section('Details', 'cards', cards, (i, el) => {
          sfx.select();
          el._open();
        }, 'details');
      }
    } else if (!this.error) parts.push(h('div', { class: 'sa-loading', html: `<i></i>` }));

    this.scroller.replaceChildren(...parts);
    for (const row of this.rows) row.nav = new FocusList(row.els, { index: 0 });
    this.rows.forEach((row) => row.nav.blur());
    this.focusRow(Math.min(keepR, this.rows.length - 1), keepI, true);
    if (this.active && it) {
      const shot = shots[0] && shots[0].full;
      const url = it.art && it.art.hasHero === false && shot ? shot : heroOf(it) || shot;
      if (url) heroBg.set(url, { still: true });
    }
  }

  focusRow(r, i = null, silent = false) {
    if (!this.rows.length) return;
    r = Math.max(0, Math.min(r, this.rows.length - 1));
    const changed = r !== this.r;
    this.rows.forEach((row) => row.nav && row.nav.blur());
    this.r = r;
    const row = this.rows[r];
    if (i !== null) row.nav.set(Math.max(0, Math.min(i, row.els.length - 1)), { silent: true });
    row.nav.refocus();
    if (changed && !silent) sfx.move();
    // Along the row: it moves once the focus reaches the edge.
    if (row.track && row.nav.current) {
      const els = row.els;
      const pitch = els.length > 1 ? els[1].offsetLeft - els[0].offsetLeft : els[0].offsetWidth;
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
      const fit = Math.max(1, Math.floor((row.el.clientWidth - 2 * 17.2 * rem + 3.2 * rem) / Math.max(1, pitch)));
      const k = row.nav.index;
      if (k < row.start) row.start = k;
      else if (k >= row.start + fit) row.start = k - fit + 1;
      row.track.style.transform = `translateX(${-row.start * pitch}px)`;
    }
    // Down the page: the first part fills the screen; the others come up under the top.
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    const y = r === 0 ? 0 : Math.max(0, row.el.offsetTop - 14 * rem);
    this.scroller.style.transform = y ? `translateY(${-y}px)` : '';
    this.el.classList.toggle('st-deep', r > 0);
    heroBg.deep(r > 0);
    if (this.bgTrailerActive) {
      if (r > 0) {
        this.bgVid.pause();
        if (!this.bgTrailerMuted) emit('trailer-audio', false);
      } else if (overlayCount() === 0) {
        this.bgVid.play().catch(() => {});
        if (!this.bgTrailerMuted) emit('trailer-audio', true);
      }
    }
    this.syncTrailerBar();
  }

  options(anchor) {
    sfx.select();
    const it = this.item;
    const g = ownedGame(this.appid, it);
    optionsMenu({
      title: (it && it.name) || '',
      anchor,
      wide: true,
      items: [
        this.trailers.length ? { label: 'Watch Trailer', icon: 'play', run: () => this.openPrimaryTrailer() } : null,
        this.isXbox
          ? { label: 'Open in the Xbox App', icon: 'download', run: () => api.downloadsOpenXbox(this.productId) }
          : { label: 'View in Steam', icon: 'steam', run: () => api.openExternal(`steam://store/${this.appid}`) },
        g ? { label: 'Game Hub', icon: 'library', run: () => this.router.open('hub', { id: g.id }) } : null,
      ].filter(Boolean),
    });
  }

  handle(action) {
    const row = this.rows[this.r];
    if (!row) return false;
    if (action === 'left' || action === 'right') {
      if (row.nav.move(action === 'left' ? -1 : 1)) {
        sfx.move();
        this.focusRow(this.r, null, true);
      } else {
        sfx.bump();
        rumble(0.3, 40, { ui: true });
        if (row.nav.current) bump(row.nav.current, action);
      }
      return true;
    }
    if (action === 'up' || action === 'down') {
      const n = this.r + (action === 'up' ? -1 : 1);
      if (n < 0 || n >= this.rows.length) {
        sfx.bump();
        return true;
      }
      this.focusRow(n, row.kind === 'actions' || this.rows[n].kind === 'actions' ? 0 : null);
      return true;
    }
    if (action === 'confirm') {
      const el = row.nav.current;
      if (!el) return true;
      if (row.kind === 'actions') el._run(el);
      else row.onPick(row.nav.index, el);
      return true;
    }
    if (action === 'x' && this.r === 0 && this.bgTrailerActive) {
      this.toggleBgTrailerMute();
      return true;
    }
    if (action === 'y' && this.r === 0 && this.trailers.length) {
      this.openPrimaryTrailer();
      return true;
    }
    if (action === 'options') {
      this.options(row.nav.current);
      return true;
    }
    return false;
  }

  show(params = {}, dir) {
    this.active = true;
    if (dir === 'back' && this.appid && (this.details || this.error)) {
      this.focusRow(this.r, null, true);
      const it = this.item;
      if (it) heroBg.set(heroOf(it), { still: true });
      if (this.trailers.length) this.scheduleBgTrailer();
      return;
    }
    this.dlc = null;
    this.error = null;
    this.load(params.appid, params.item);
  }

  hide() {
    this.active = false;
    this.gen = (this.gen || 0) + 1;
    this.clearBgTrailer();
    heroBg.deep(false);
  }
}

/* ------------------------------------------------------------------ */
/* Search                                                              */
/* ------------------------------------------------------------------ */

let searching = false;

export function openStoreSearch(router, { preferGamepass = false } = {}) {
  if (searching) return;
  searching = true;
  sfx.kbOpen();
  let zone = 'osk';
  let results = [];
  let gen = 0;
  const input = h('input', { class: 'search-input', placeholder: t(preferGamepass ? 'Search Game Pass & Steam' : 'Search the Store'), spellcheck: 'false' });
  const resultsRow = h('div', { class: 'search-results st-results' });
  const label = h('div', { class: 'search-label' });
  const osk = createOSK({
    input,
    onChange: () => update(),
    onDone: () => (results.length ? setZone('results') : sfx.bump()),
  });
  input.addEventListener('input', () => osk.typed());
  const hints = h('div', { class: 'search-hints' });
  renderHints(hints, [
    ['confirm', 'Select'],
    ['back', 'Close'],
  ]);
  const el = h('div', { class: 'overlay search-overlay store-search' }, h('div', { class: 'search-field' }, h('span', { class: 'sf-icon', html: icon('search') }), input), label, resultsRow, h('div', { class: 'search-osk' }, osk.el), hints);
  let nav = new FocusList([]);
  let timer = null;

  function update() {
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) {
      results = [];
      paint();
      label.textContent = '';
      return;
    }
    label.textContent = t('Searching…');
    timer = setTimeout(async () => {
      const my = ++gen;
      try {
        const [steamRes, gpRes] = await Promise.allSettled([api.storeSearch(q, lang()), api.gamepassSearch(q, lang())]);
        if (my !== gen) return;
        const steamItems = steamRes.status === 'fulfilled' && steamRes.value ? allowedItems(steamRes.value.items, storePrefs()) : [];
        const gpItems = gpRes.status === 'fulfilled' && gpRes.value && gpRes.value.items ? gpRes.value.items : [];
        if (steamRes.status === 'rejected' && gpRes.status === 'rejected') throw steamRes.reason;
        results = preferGamepass ? [...gpItems, ...steamItems] : [...steamItems, ...gpItems];
        label.textContent = results.length ? t(results.length === 1 ? '1 result' : '{n} results', { n: results.length }) : t('No results for “{q}”', { q });
      } catch (e) {
        if (my !== gen) return;
        results = [];
        label.textContent = t('Can’t reach the Steam Store: {e}', { e: errText(e) });
      }
      paint();
    }, 350);
  }

  function paint() {
    const els = results.map((it, i) =>
      h(
        'button',
        {
          class: 'sr-tile st-sr',
          style: { animationDelay: `${Math.min(i, 10) * 0.025}s` },
          onmouseenter: () => {
            if (mouseActive()) {
              setZone('results', true);
              nav.set(i);
            }
          },
          onclick: () => openItem(it),
        },
        h('div', { class: 'sr-art fx' }, it.art.hasCapsule ? remoteImg(it.art.capsule, it.art.header) : h('div', { class: 'st-art headed' }, remoteImg(it.art.header, null, 'st-blur'), remoteImg(it.art.header, null, 'st-head'))),
        h('div', { class: 'sr-name', html: escapeHtml(it.name) }),
        h('div', { class: 'st-price', html: priceHtml(it) })
      )
    );
    resultsRow.replaceChildren(...els);
    nav = new FocusList(els, { onChange: (e) => e.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' }) });
    if (zone !== 'results') nav.blur();
    if (zone === 'results' && !els.length) setZone('osk', true);
  }

  function setZone(z, silent = false) {
    if (z === zone) return;
    if (z === 'results' && !results.length) return;
    zone = z;
    if (!silent) sfx.move();
    nav.blur();
    osk.blur();
    if (z === 'results') {
      if (nav.index < 0) nav.set(0);
      nav.refocus();
    } else osk.refocus();
    el.classList.toggle('results-focus', z === 'results');
  }

  function close() {
    searching = false;
    ctl.close();
  }

  function openItem(it) {
    sfx.select();
    router.open('storeapp', { appid: it.appid, item: it });
    parkSearch(router, ctl, {
      before: () => {
        searching = false;
        nav.blur();
        osk.blur();
        input.blur();
      },
      after: () => {
        searching = true;
        if (zone === 'results') {
          nav.refocus();
          nav.current?.scrollIntoView({ inline: 'center', block: 'nearest' });
        } else osk.refocus();
        input.focus({ preventScroll: true });
      },
    });
  }

  const ctl = mountOverlay(
    el,
    (action, meta) => {
      if (action === 'back') {
        sfx.back();
        close();
        return true;
      }
      if (zone === 'results') {
        const it = results[nav.index];
        if (action === 'left' || action === 'right') nav.move(action === 'left' ? -1 : 1) ? sfx.move() : sfx.bump();
        else if (action === 'down') setZone('osk');
        else if (action === 'up') sfx.bump();
        else if (action === 'confirm' && it) openItem(it);
        else if (action === 'options' && it) storeItemOptions(it, nav.current);
        return true;
      }
      if (meta && meta.source === 'keyboard' && action === 'confirm') {
        setZone('results');
        return true;
      }
      if (!osk.handle(action)) {
        if (action === 'up') setZone('results');
        else sfx.bump();
      }
      return true;
    },
    {
      dimApp: true,
      onClose: () => {
        clearTimeout(timer);
        gen++;
        searching = false;
      },
    }
  );
  input.addEventListener('input', update);
  setTimeout(() => input.focus(), 50);
  if (getDevice() !== 'gamepad') el.classList.add('kb');
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Shared trophy summaries, Game Hub activity, game lists and the trophy rail.

import { h, escapeHtml, fmtDate } from '../util.js';
import { icon } from '../icons.js';
import { api, state, on, emit, artUrl, sourceLabel, findGame } from '../state.js';
import { sfx } from '../sound.js';
import { mouseActive } from '../input.js';
import { mountOverlay, FocusList } from './overlay.js';
import { optionsMenu, infoDialog } from './dialogs.js';
import { glyph, renderHints } from './glyphs.js';
import { t, language } from '../i18n.js';
import { overlayLight } from './ps5light.js';

let revision = 0;
const cache = new Map(); // lookup key -> backend payload
const pending = new Map();
let listening = false;
const textures = new Set();

// Probe local PS5 trophy PNGs once (gitignored media/ps5trophy/ from scripts/ps5-trophies.js).
const trophyArtReady = fetch('media/ps5trophy/manifest.json')
  .then((r) => (r.ok ? r.json() : null))
  .then((m) => {
    for (const name of m?.files || []) textures.add(name);
    if (textures.size) emit('achievements', {});
  })
  .catch(() => {});

function listen() {
  if (listening || !api.on) return;
  listening = true;
  // A game unlocked trophies while running: invalidate cache and refresh UI.
  api.on('achievements:changed', (e) => {
    if (!e || !e.appId) return;
    cache.delete(String(e.appId));
    emit('achievements', e);
  });
}

const EMU_ACH = new Set(['rpcs3', 'shadps4', 'duckstation', 'pcsx2', 'dolphin']);
const iconSrc = (src) => (src ? (window.appUrl ? window.appUrl(src) : src) : null);

export const GRADES = ['platinum', 'gold', 'silver', 'bronze'];
const GRADE_ORDER = { platinum: 0, gold: 1, silver: 2, bronze: 3 };
const GRADE_POINTS = { bronze: 15, silver: 30, gold: 90, platinum: 300 };
const GRADE_LABELS = {
  platinum: 'Platinum trophy',
  gold: 'Gold trophy',
  silver: 'Silver trophy',
  bronze: 'Bronze trophy',
};

/** Clear cached achievements (e.g. after RetroAchievements credentials change). */
on('profile-changed', clearAchievementsCache);
export function clearAchievementsCache() {
  revision++;
  pending.clear();
  cache.clear();
  emit('achievements', {});
}

/** The game's Steam app id, when it has one. */
export function steamAppOf(g) {
  const id = g && g.steamAppId;
  return id && /^\d+$/.test(String(id)) ? String(id) : null;
}

/** Whether the game is an emulated title with local trophies (RPCS3/shadPS4) or RetroAchievements support. */
export function isEmuAchievementGame(g) {
  return !!(g && g.source === 'emulator' && EMU_ACH.has(g.emu) && g.id);
}

/** Whether the game can use external achievements (GOG Galaxy, Epic Games via Legendary, or Achievement Watcher local emulator files). */
export function isExternalAchievementGame(g) {
  if (!g || !g.id || g.category === 'media') return false;
  if (g.source === 'steam' || g.source === 'emulator') return false;
  if (g.launch?.target && String(g.launch.target).startsWith('steam://')) return false;
  return true;
}

/** Backend lookup key: `"game:<id>"` for emulators and non-Steam/store games, else Steam app id. */
function keyOf(g) {
  if (isEmuAchievementGame(g)) {
    return state.settings.emulatorAchievements === false ? null : `game:${g.id}`;
  }
  if (isExternalAchievementGame(g)) {
    return state.settings.externalAchievements === false ? null : `game:${g.id}`;
  }
  if (state.settings.steamAchievements === false) return null;
  return steamAppOf(g);
}

/** Whether a game qualifies to show its achievements. */
function forGame(g, d) {
  if (!d) return null;
  if (isEmuAchievementGame(g)) return d.total > 0 || d.error ? d : null;
  if (isExternalAchievementGame(g)) return d.total > 0 ? d : null;
  return g.source === 'steam' || d.known ? d : null;
}

/** What's known already (no waiting): null until loaded once. */
export function cachedAchievements(g) {
  const id = keyOf(g);
  return id ? forGame(g, cache.get(id) || null) : null;
}

/** The game's achievements (null when unsupported or unavailable). */
export function achievementsFor(g, { refresh = false, rarity = false } = {}) {
  listen();
  const id = keyOf(g);
  if (!id || !api.achievements) return Promise.resolve(null);
  const generation = revision;
  const k = `${id}|${refresh ? 1 : 0}|${rarity ? 1 : 0}`;
  if (pending.has(k)) return pending.get(k).then((d) => forGame(g, d));
  const p = api
    .achievements(id, { lang: language(), refresh, rarity })
    .then((d) => {
      if (generation !== revision) return null;
      if (d) cache.set(id, d);
      else if (isEmuAchievementGame(g) || isExternalAchievementGame(g)) {
        cache.set(id, { total: 0, unlocked: 0, percent: 0, known: false, list: [], updated: Date.now() });
      }
      return d || null;
    })
    .catch(() => cache.get(id) || null)
    .finally(() => pending.get(k) === p && pending.delete(k));
  pending.set(k, p);
  return p.then((d) => forGame(g, d));
}

/* ---------------- PS5 Trophy Grade, Rarity & Level math ---------------- */

/**
 * Determine a trophy's PlayStation grade (platinum / gold / silver / bronze):
 * - RPCS3 & shadPS4 supply native PlayStation grades verbatim.
 * - Steam & RetroAchievements map by global rarity (<10% gold, <30% silver, else bronze)
 *   or RA points (>=25 gold, >=10 silver, else bronze).
 */
export function gradeOf(a) {
  if (a && typeof a.grade === 'string') {
    const g = a.grade.toLowerCase();
    if (g === 'platinum' || g === 'gold' || g === 'silver' || g === 'bronze') return g;
  }
  if (a && typeof a.rarity === 'number' && Number.isFinite(a.rarity)) {
    if (a.rarity < 10) return 'gold';
    if (a.rarity < 30) return 'silver';
    return 'bronze';
  }
  if (a && typeof a.points === 'number' && a.points > 0) {
    if (a.points >= 25) return 'gold';
    if (a.points >= 10) return 'silver';
    return 'bronze';
  }
  return 'bronze';
}

/** PS5 rarity tier & icon key from global unlock percentage. */
export function rarityInfo(rarity) {
  if (typeof rarity !== 'number' || !Number.isFinite(rarity)) return null;
  const pct = rarity < 10 ? `${rarity.toFixed(1)}%` : `${Math.round(rarity)}%`;
  if (rarity <= 5) return { key: 'ultra', label: 'Ultra Rare', icon: 'rarityUltra', pct };
  if (rarity <= 15) return { key: 'very', label: 'Very Rare', icon: 'rarityVery', pct };
  if (rarity <= 50) return { key: 'rare', label: 'Rare', icon: 'rarityRare', pct };
  return { key: 'common', label: 'Common', icon: 'rarityCommon', pct };
}

/** Real PS5 grade PNG when available, otherwise clean metallic-tinted SVG icon. */
export function gradeIconHtml(grade, cls = '') {
  const g = grade === 'hidden' ? 'hidden' : GRADE_ORDER[grade] !== undefined ? grade : 'bronze';
  if (textures.has(`grade-${g}.png`)) {
    return `<span class="tr-grade tr-grade-${g}${cls ? ` ${cls}` : ''}"><img src="media/ps5trophy/grade-${g}.png" alt="" draggable="false"></span>`;
  }
  return `<span class="tr-grade tr-grade-${g} tr-grade-svg${cls ? ` ${cls}` : ''}">${icon('trophy')}</span>`;
}

/** Local estimate of Trophy Level (1–999) and Rank badge (1–10) from total points. */
export function trophyLevelFromPoints(points) {
  // Sony's PS5 level brackets: 1-99 (60/lvl), 100-199 (90), 200-299 (450),
  // 300-399 (900), 400-499 (1350), 500-599 (1800), 600-699 (2250),
  // 700-799 (2700), 800-899 (3150), 900-998 (3600), 999 max.
  const brackets = [
    [99, 60],
    [100, 90],
    [100, 450],
    [100, 900],
    [100, 1350],
    [100, 1800],
    [100, 2250],
    [100, 2700],
    [100, 3150],
    [99, 3600],
  ];
  let rem = Math.max(0, Math.floor(points || 0));
  let level = 1;
  let step = 60;
  for (const [count, cost] of brackets) {
    step = cost;
    const maxHere = count * cost;
    if (rem >= maxHere) {
      rem -= maxHere;
      level += count;
    } else {
      level += Math.floor(rem / cost);
      rem %= cost;
      break;
    }
  }
  level = Math.min(999, level);
  const progress = level >= 999 ? 100 : Math.min(99, Math.round((rem / step) * 100));
  const rank = level === 999 ? 10 : 1 + Math.min(8, Math.floor(level / 100));
  return { level, rank, progress };
}

function rankBadgeHtml(rank) {
  const n = String(Math.max(1, Math.min(10, rank))).padStart(2, '0');
  if (textures.has(`rank-${n}.png`)) {
    return `<span class="tr-rank"><img src="media/ps5trophy/rank-${n}.png" alt="" draggable="false"></span>`;
  }
  const tier = rank >= 10 ? 'platinum' : rank >= 7 ? 'gold' : rank >= 4 ? 'silver' : 'bronze';
  return `<span class="tr-rank tr-rank-svg tr-grade-${tier}">${icon('trophy')}</span>`;
}

/**
 * Enrich a game's achievement payload with PlayStation grades, tier counts,
 * Platinum eligibility & countdown, and an optional synthetic Platinum entry
 * for Steam/RetroAchievements titles (>= 5 trophies) that lack a native one.
 */
export function summarizeTrophies(g, d) {
  const raw = (d && Array.isArray(d.list) ? d.list : []).map((a) => ({ ...a, grade: gradeOf(a) }));
  const hasNativePlat = raw.some((a) => a.grade === 'platinum');
  const baseTotal = raw.length;
  const baseUnlocked = raw.filter((a) => a.achieved).length;
  const addSyntheticPlat =
    !hasNativePlat && !d?.grouped && !raw.some((a) => a.group != null) && !['rpcs3', 'shadps4'].includes(d?.source) && baseTotal >= 5;
  const items = [...raw];
  if (addSyntheticPlat) {
    const platUnlocked = !!d.known && baseUnlocked === baseTotal;
    const latestTime = platUnlocked ? raw.reduce((m, a) => Math.max(m, a.time || 0), 0) : 0;
    items.unshift({
      id: '__platinum__',
      name: t('Platinum Trophy'),
      desc: t('Earn all other trophies in {name}.', { name: (g && g.name) || '' }),
      grade: 'platinum',
      achieved: platUnlocked,
      time: latestTime,
      hidden: false,
      icon: null,
      iconGray: null,
      rarity: null,
      synthetic: true,
    });
  }
  const counts = { platinum: 0, gold: 0, silver: 0, bronze: 0 };
  const totals = { platinum: 0, gold: 0, silver: 0, bronze: 0 };
  let points = 0;
  for (const a of items) {
    totals[a.grade]++;
    if (a.achieved) {
      counts[a.grade]++;
      points += GRADE_POINTS[a.grade] || 15;
    }
  }
  const nonPlat = items.filter((a) => a.grade !== 'platinum');
  const platLeft = nonPlat.filter((a) => !a.achieved && !a.group).length;
  const hasPlat = totals.platinum > 0;
  const platEarned = counts.platinum > 0;
  const total = items.length;
  const unlocked = items.filter((a) => a.achieved).length;
  const percent = d && d.known && total ? Math.floor((100 * unlocked) / total) : 0;
  return {
    items,
    counts,
    totals,
    points,
    total,
    unlocked,
    percent,
    known: !!(d && d.known),
    hasPlat,
    platEarned,
    platLeft,
    source: d && d.source,
    error: d && d.error,
  };
}

/** Compact Platinum / Gold / Silver / Bronze earned counts strip. */
function tierStripHtml(counts, { showZeroPlat = true } = {}) {
  const list = showZeroPlat ? GRADES : GRADES.filter((gr) => gr !== 'platinum' || counts.platinum > 0);
  return `<span class="tr-tiers">${list
    .map((gr) => `<span class="tr-tier tr-t-${gr}">${gradeIconHtml(gr)}<b>${counts[gr] || 0}</b></span>`)
    .join('')}</span>`;
}

/* ---------------- Home Trophy Box & Game Hub Trophy Card ---------------- */

/*
 * Home's trophy box (bottom right of a game on Home): the PS5's dark box with
 * the trophy glyph on the left, "Progress" with percent, and "Earned" n/total.
 */
export function trophyBoxHtml(data) {
  const d = summarizeTrophies(null, data);
  const known = d.known;
  return `<span class="ht-icon">${icon('trophy')}</span>
    <span class="ht-col"><small>${escapeHtml(t('Progress'))}</small><b>${known ? `${d.percent}%` : '–'}</b></span>
    <span class="ht-col ht-end"><small>${escapeHtml(t('Earned'))}</small><b>${known ? `${d.unlocked}/${d.total}` : `–/${d.total}`}</b></span>`;
}

function progressBar(sum) {
  return `<span class="tr-bar"><i style="width:${sum.known ? sum.percent : 0}%"></i></span>`;
}

function progressHtml(sum) {
  return `<div class="tr-summary">
    <div class="tr-stat"><small>${escapeHtml(t('Progress'))}</small><b>${sum.known ? sum.percent + '%' : '–'}</b>${progressBar(sum)}</div>
    <div class="tr-stat"><small>${escapeHtml(t('Earned'))}</small><b>${sum.known ? sum.unlocked : '–'}/${sum.total}</b></div>
    ${tierStripHtml(sum.counts, { showZeroPlat: false })}
  </div>`;
}

function platinumStatus(sum) {
  if (!sum.known || !sum.hasPlat) return '';
  if (sum.platEarned) return t('Platinum trophy earned');
  if (!sum.platLeft) return t('Platinum trophy pending');
  return t(sum.platLeft === 1 ? '1 trophy left for Platinum' : '{n} trophies left for Platinum', { n: sum.platLeft });
}

// The smaller activity card shares the same grades and progress as the full page.
export function trophyCardHtml(d, g = null) {
  const sum = summarizeTrophies(g, d);
  const recent = sum.items.reduce((best, a) => (a.achieved && !a.synthetic && (!best || a.time > best.time) ? a : best), null);
  const next = recent || sum.items.find((a) => !a.hidden && !a.synthetic);
  const src = next?.achieved && iconSrc(next.icon);
  return `<div class="card-head">${icon('trophy')}<span>${escapeHtml(t('Trophies'))}</span></div>
    ${progressHtml(sum)}
    <div class="tc-feature">
      <span class="tc-art">${src ? `<img src="${escapeHtml(src)}" alt="">` : recent ? gradeIconHtml(recent.grade) : icon('trophyLocked')}</span>
      <span class="tc-text"><small>${escapeHtml(t(recent ? 'Last earned' : sum.known ? 'Next trophy' : 'Trophy'))}</small>
      <b>${escapeHtml(next?.name || t('Hidden Trophy'))}</b></span>
      ${next ? gradeIconHtml(next.grade) : ''}
    </div>`;
}

function gameArt(game) {
  const src = artUrl(game, 'grid') || artUrl(game, 'banner') || artUrl(game, 'capsule') || artUrl(game, 'icon');
  return `<span class="tro-art">${src ? `<img src="${escapeHtml(src)}" loading="lazy" alt="">` : icon('gamepad')}</span>`;
}

function gameHeading(game, title = game.name) {
  return `<div class="tr-game-row">${gameArt(game)}<span>${escapeHtml(title)}</span></div>`;
}

function rowStats(sum) {
  return `<span class="tro-prog"><b>${sum.known ? sum.percent + '%' : '–'}</b>${progressBar(sum)}</span>
    ${tierStripHtml(sum.counts, { showZeroPlat: false })}`;
}

// Only display a second list for titles with real add-on group metadata.
export function trophyGroups(g, data) {
  const groups = new Map();
  for (const a of data?.list || []) {
    const id = a.group ?? 0;
    if (!groups.has(id)) groups.set(id, { id, title: a.groupName || (id ? t('Group {n}', { n: id }) : g.name), list: [] });
    groups.get(id).list.push(a);
  }
  return [...groups.values()]
    .sort((a, b) => a.id - b.id)
    .map((group) => ({
      ...group,
      sum: summarizeTrophies(g, { ...data, list: group.list, grouped: true }),
    }));
}

// One light canvas stays behind the entire stack. Returning from a game keeps the list's scroll and focus.
const pages = [];
function mountPage(content, handle, dispose) {
  const previous = pages.at(-1);
  const root = h('div', { class: 'overlay sel-overlay ach-overlay tr-overlay' + (previous ? ' nested' : '') }, content);
  if (previous) previous.classList.add('tr-covered');
  else {
    overlayLight.use(root);
    document.body.classList.remove('ach-back');
    document.body.classList.add('ach-open');
  }
  pages.push(content);
  const ctl = mountOverlay(
    root,
    (action) => {
      if (action === 'back') {
        sfx.back();
        ctl.close();
      } else handle(action);
      return true;
    },
    {
      closeDelay: 340,
      onClose() {
        dispose();
        pages.splice(pages.indexOf(content), 1);
        previous?.classList.remove('tr-covered');
        if (!pages.length) {
          document.body.classList.remove('ach-open');
          document.body.classList.add('ach-back');
          setTimeout(() => {
            overlayLight.release(root);
            if (!pages.length) document.body.classList.remove('ach-back');
          }, 360);
        }
      },
    },
  );
  sfx.open();
  return ctl;
}

function track(root, horizontal) {
  const list = h('div', { class: horizontal ? 'tr-rail' : 'tro-list' });
  const wheel = h('div', { class: horizontal ? 'tr-rail-wrap' : 'tro-list-wrap' }, list);
  const thumb = h('i');
  const bar = h('div', { class: horizontal ? 'tr-scroll horizontal' : 'tr-scroll' }, thumb);
  root.append(wheel, bar);
  const nav = new FocusList([], { onChange: sync });
  function sync() {
    const count = nav.els.length;
    const visible = horizontal ? 4 : 6;
    bar.hidden = count <= visible;
    if (!count) return;
    const start = Math.max(0, Math.min(count - visible, nav.index - (horizontal ? 1 : 2)));
    // Read the target offset directly. Multiplying a rounded step drifts on long lists at fractional scales.
    const axis = horizontal ? 'offsetLeft' : 'offsetTop';
    let offset = nav.els[start][axis] - nav.els[0][axis];
    if (!horizontal && count >= visible && nav.index === count - 1) offset += nav.current.offsetHeight * 0.42;
    list.style.transform = `translate${horizontal ? 'X' : 'Y'}(${-offset}px)`;
    const size = Math.min(1, visible / count);
    thumb.style[horizontal ? 'width' : 'height'] = `${size * 100}%`;
    thumb.style.transform = `translate${horizontal ? 'X' : 'Y'}(${(100 * start) / visible}%)`;
    if (horizontal) {
      const title = nav.current.querySelector('.tr-card-name span');
      const overflow = title.parentElement.scrollWidth - title.parentElement.clientWidth;
      title.style.setProperty('--shift', `${-overflow}px`);
      title.classList.toggle('marquee', overflow > 1);
    }
  }
  wheel.addEventListener(
    'wheel',
    (e) => {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (delta) nav.move(Math.sign(delta));
    },
    { passive: true },
  );
  const resize = new ResizeObserver(sync);
  resize.observe(wheel);
  return {
    nav,
    destroy: () => resize.disconnect(),
    set(nodes, at = 0) {
      nav.blur();
      list.replaceChildren(...nodes);
      nav.setItems(nodes, at);
      sync();
    },
    bind(el, activate) {
      el.addEventListener('mouseenter', () => mouseActive() && nav.set(nav.els.indexOf(el)));
      el.addEventListener('click', () => {
        nav.set(nav.els.indexOf(el));
        activate();
      });
      return el;
    },
    move(delta) {
      if (nav.move(delta)) sfx.move();
      else sfx.bump();
    },
  };
}

function footer(actions) {
  const hints = h('div', { class: 'tr-hints' });
  renderHints(hints, actions);
  return hints;
}

function openGroups(g, data, groups) {
  const head = h('div', { class: 'tro-top', html: gameHeading(g) + rowStats(summarizeTrophies(g, data)) });
  const content = h(
    'div',
    { class: 'tr-page' },
    head,
    footer([
      ['confirm', 'Open'],
      ['back', 'Back'],
    ]),
  );
  const rows = track(content, false);
  function update(latest) {
    if (!latest || ctl.closed) return;
    const selected = groups[rows.nav.index]?.id;
    groups = trophyGroups(g, latest);
    head.innerHTML = gameHeading(g) + rowStats(summarizeTrophies(g, latest));
    rows.set(
      groups.map((group) =>
        rows.bind(
          h('button', {
            class: 'tro-row fx fx-in',
            html: `${gameArt(g)}<span class="tro-name">${escapeHtml(group.title)}</span>${rowStats(group.sum)}`,
          }),
          () => openTrophyRail(g, group),
        ),
      ),
      Math.max(
        0,
        groups.findIndex((group) => group.id === selected),
      ),
    );
  }
  const off = on('achievements', async (event) => {
    if (!event?.appId || String(event.appId) === keyOf(g)) {
      update(await achievementsFor(g, { refresh: true, rarity: true }));
    }
  });
  const ctl = mountPage(
    content,
    (action) => {
      if (action === 'up' || action === 'down') rows.move(action === 'up' ? -1 : 1);
      else if (action === 'confirm' && rows.nav.current) rows.nav.current.click();
      else sfx.bump();
    },
    () => {
      off();
      rows.destroy();
    },
  );
  update(data);
  return ctl;
}

export function openAchievements(g) {
  const data = cachedAchievements(g);
  const groups = trophyGroups(g, data);
  if (groups.length > 1) return openGroups(g, data, groups);
  return openTrophyRail(g);
}

const SORTS = [
  ['default', 'Game Default'],
  ['earned', 'Earned'],
  ['notEarned', 'Not Earned'],
  ['grade', 'Grade'],
  ['recent', 'Recently Earned'],
  ['rarity', 'Rarest First'],
];
function openTrophyRail(g, group = null) {
  let sort = 'default';
  let filter = 'all';
  let data = cachedAchievements(g);
  let sum = group?.sum || summarizeTrophies(g, data);
  let shown = [];
  const revealed = new Set();
  const header = h('div', { class: 'tr-header' });
  const sortBtn = h('button', { class: 'tr-sort', onclick: pickSort });
  const controls = h('div', { class: 'tr-controls' }, h('span', { text: t('Sort by') }), sortBtn);
  const empty = h('div', { class: 'tr-empty' });
  const content = h(
    'div',
    { class: 'tr-page' },
    header,
    controls,
    empty,
    footer([
      ['y', 'Grade'],
      ['options', 'Options'],
    ]),
  );
  const rail = track(content, true);
  const ctl = mountPage(
    content,
    (action) => {
      if (action === 'left' || action === 'right') rail.move(action === 'left' ? -1 : 1);
      else if (action === 'confirm' && shown.length) detail(shown[rail.nav.index]);
      else if (action === 'x' || action === 'up') pickSort();
      else if (action === 'options') options();
      else if (action === 'y') pickGrade();
      else if (action === 'l1' || action === 'r1') {
        const grades = available();
        filter = grades[(grades.indexOf(filter) + (action === 'l1' ? -1 : 1) + grades.length) % grades.length];
        sfx.move();
        paint(true);
      } else sfx.bump();
    },
    () => {
      rail.destroy();
      off();
    },
  );
  function available() {
    return ['all', ...GRADES.filter((gr) => sum.totals[gr])];
  }
  function card(a) {
    const secret = !a.achieved && a.hidden && !revealed.has(a.id);
    const src = !secret && iconSrc(a.achieved ? a.icon : a.iconGray || a.icon);
    const title = secret ? t('Hidden Trophy') : a.name;
    const desc = secret ? t('Select to reveal details.') : a.desc;
    const art = src ? `<img loading="lazy" src="${escapeHtml(src)}" alt="">` : '';
    const button = h('button', {
      class: 'fx tr-card ' + (a.achieved ? 'earned' : 'locked'),
      html: `<span class="tr-card-art">${a.achieved ? art || gradeIconHtml(a.grade) : art + icon('trophyLocked')}</span>
        <span class="tr-card-body">
          <small>${escapeHtml(t(GRADE_LABELS[a.grade]))}</small>
          <b class="tr-card-name"><span>${escapeHtml(title || '')}</span></b>
          <small>${escapeHtml(desc || '')}</small>
        </span>`,
    });
    const img = button.querySelector('img');
    img?.addEventListener(
      'error',
      () => {
        if (a.achieved) img.parentElement.innerHTML = gradeIconHtml(a.grade);
        else img.remove();
      },
      { once: true },
    );
    return rail.bind(button, () => detail(a));
  }
  function paint(reset = false) {
    if (ctl.closed) return;
    const keep = reset ? null : shown[rail.nav.index]?.id;
    if (!available().includes(filter)) filter = 'all';
    shown = sum.items.filter((a) => filter === 'all' || a.grade === filter);
    if (sort === 'grade') shown.sort((a, b) => GRADE_ORDER[a.grade] - GRADE_ORDER[b.grade]);
    if (sort === 'earned') shown.sort((a, b) => Number(b.achieved) - Number(a.achieved));
    if (sort === 'notEarned') shown.sort((a, b) => Number(a.achieved) - Number(b.achieved));
    if (sort === 'recent') shown.sort((a, b) => (b.time || 0) - (a.time || 0));
    if (sort === 'rarity') shown.sort((a, b) => (a.rarity ?? 101) - (b.rarity ?? 101));
    header.innerHTML = gameHeading(g, group?.title) + (sum.total ? progressHtml(sum) : '');
    controls.hidden = !sum.total;
    sortBtn.innerHTML = `<span>${escapeHtml(t(SORTS.find((s) => s[0] === sort)[1]))}</span><i data-glyph="x">${glyph('x')}</i>`;
    if (filter !== 'all') sortBtn.insertAdjacentHTML('beforeend', gradeIconHtml(filter));
    empty.textContent = !data ? t('Loading…') : !sum.total ? t(data.error || 'No trophies found for this game.') : '';
    rail.set(
      shown.map(card),
      Math.max(
        0,
        shown.findIndex((a) => a.id === keep),
      ),
    );
  }
  async function pickSort() {
    if (!sum.total) return;
    const choice = await optionsMenu({
      title: t('Sort by'),
      anchor: sortBtn,
      side: 'below-right',
      index: SORTS.findIndex((s) => s[0] === sort),
      items: SORTS.map(([value, label]) => ({ value, label: t(label), checked: value === sort })),
    });
    if (choice && choice.value !== sort) {
      sort = choice.value;
      paint(true);
    }
  }
  async function pickGrade() {
    const grades = available();
    const choice = await optionsMenu({
      title: t('Grade'),
      anchor: sortBtn,
      side: 'below-right',
      index: grades.indexOf(filter),
      items: grades.map((value) => ({ value, label: t(value === 'all' ? 'All' : GRADE_LABELS[value]), checked: value === filter })),
    });
    if (choice && choice.value !== filter) {
      filter = choice.value;
      paint(true);
    }
  }
  function options() {
    optionsMenu({
      title: t('Options'),
      anchor: rail.nav.current || sortBtn,
      items: [
        { label: t('Sort by'), run: pickSort },
        { label: t('Grade'), run: pickGrade },
        { label: t('Progress'), run: () => infoDialog({ title: g.name, html: progressHtml(sum) + `<p>${escapeHtml(platinumStatus(sum))}</p>` }) },
        { label: t('Refresh'), run: reload },
      ],
    });
  }
  function detail(a) {
    sfx.select();
    if (a.hidden && !a.achieved && !revealed.has(a.id)) {
      revealed.add(a.id);
      paint();
    }
    const rarity = rarityInfo(a.rarity);
    const src = iconSrc(a.achieved ? a.icon : a.iconGray || a.icon);
    const when = a.achieved ? (a.time ? fmtDate(a.time) : t('Earned')) : t('Not Earned');
    const status = a.grade === 'platinum' ? platinumStatus(sum) : '';
    infoDialog({
      title: a.name,
      html: `<div class="tr-detail">
      <div class="tr-detail-art${a.achieved ? '' : ' locked'}">${src ? `<img src="${escapeHtml(src)}" alt="">` : gradeIconHtml(a.grade)}</div>
      <div class="tr-detail-meta">
        <div class="tr-detail-grade">${gradeIconHtml(a.grade)}${escapeHtml(t(GRADE_LABELS[a.grade]))}</div>
        <div class="tr-detail-desc">${escapeHtml(a.desc || t('No description available.'))}</div>
        ${status ? `<div>${escapeHtml(status)}</div>` : ''}
        <div class="tr-detail-row"><span>${escapeHtml(when)}</span>
        ${rarity ? `<span class="tr-rarity">${icon(rarity.icon)}${escapeHtml(t(rarity.label))} · ${escapeHtml(rarity.pct)}</span>` : ''}</div>
      </div></div>`,
    });
  }
  async function reload() {
    const d = await achievementsFor(g, { refresh: true, rarity: true });
    if (ctl.closed) return;
    data = d || data || { list: [], error: 'No trophies found for this game.' };
    sum = group ? trophyGroups(g, data).find((other) => other.id === group.id)?.sum || sum : summarizeTrophies(g, data);
    paint();
  }
  const off = on('achievements', (e) => {
    if (!e?.appId || String(e.appId) === keyOf(g)) reload();
  });
  paint();
  trophyArtReady.then(() => paint());
  reload();
  return ctl;
}

export function libraryStats(entries) {
  const counts = { platinum: 0, gold: 0, silver: 0, bronze: 0 };
  let earned = 0,
    total = 0,
    points = 0,
    completed = 0;
  for (const { sum } of entries) {
    if (!sum.known) continue;
    for (const grade of GRADES) counts[grade] += sum.counts[grade];
    earned += sum.unlocked;
    total += sum.total;
    points += sum.points;
    if (sum.total && sum.unlocked === sum.total) completed++;
  }
  return { counts, earned, total, completed, percent: total ? Math.floor((100 * earned) / total) : 0, ...trophyLevelFromPoints(points) };
}

export function openAllTrophies() {
  const header = h('div', { class: 'tro-top' });
  const empty = h('div', { class: 'tr-empty' });
  const content = h(
    'div',
    { class: 'tr-page' },
    header,
    empty,
    footer([
      ['y', 'Progress'],
      ['options', 'Options'],
    ]),
  );
  const rows = track(content, false);
  const known = new Map();
  let order = 'recent';
  let generation = 0,
    timer = 0,
    loading = false;
  const ctl = mountPage(
    content,
    (action) => {
      if (action === 'up' || action === 'down') rows.move(action === 'up' ? -1 : 1);
      else if (action === 'confirm' && rows.nav.current) rows.nav.current.click();
      else if (action === 'y') stats();
      else if (action === 'options') options();
      else sfx.bump();
    },
    () => {
      generation++;
      clearTimeout(timer);
      rows.destroy();
      for (const off of subscriptions) off();
    },
  );
  function stats() {
    const s = libraryStats(known.values());
    infoDialog({
      title: t('Trophies'),
      html: `<div class="tro-stats">
      ${tierStripHtml(s.counts)}
      <p>${escapeHtml(t('Progress'))} · ${s.percent}%</p>
      <p>${escapeHtml(t('Earned'))} · ${s.earned}/${s.total}</p>
      <p>${escapeHtml(t('Completed games'))} · ${s.completed}</p>
      <p>${escapeHtml(t('Level {n} ({p}%)', { n: s.level, p: s.progress }))}</p></div>`,
    });
  }
  function options() {
    optionsMenu({
      title: t('Options'),
      anchor: rows.nav.current || header,
      items: [
        ...[
          ['recent', 'Recently Earned'],
          ['name', 'Name'],
          ['progress', 'Progress'],
        ].map(([value, label]) => ({
          label: t(label),
          checked: value === order,
          run: () => {
            order = value;
            paint();
          },
        })),
        { label: t('Statistics'), run: stats },
        { label: t('Refresh'), run: () => hydrate(true) },
      ],
    });
  }
  function remember(game, d) {
    const id = keyOf(game);
    if (!id) return;
    if (!d?.total) {
      if (d?.total === 0 && !d.error) known.delete(id);
      return;
    }
    if (known.get(id)?.data === d && known.get(id)?.game === game) return;
    const sum = summarizeTrophies(game, d);
    const el = rows.bind(
      h('button', {
        class: 'tro-row fx fx-in',
        html: `${gameArt(game)}
      <span class="tro-info"><span class="tro-name">${escapeHtml(game.name)}</span>
      <span class="tro-platform">${escapeHtml(sourceLabel(game))}</span></span>${rowStats(sum)}`,
      }),
      () => openAchievements(findGame(game.id) || game),
    );
    el._key = id;
    const recent = sum.items.reduce((time, a) => Math.max(time, (a.achieved && a.time) || 0), 0);
    known.set(id, { game, data: d, sum, el, recent });
  }
  function paint() {
    if (ctl.closed) return;
    clearTimeout(timer);
    timer = 0;
    const entries = [...known.values()].sort((a, b) => {
      if (order === 'recent') return b.recent - a.recent;
      if (order === 'progress') return b.sum.percent - a.sum.percent;
      return a.game.name.localeCompare(b.game.name);
    });
    const s = libraryStats(entries);
    header.innerHTML = `<span class="tro-title">${escapeHtml(t('Trophies'))}</span>
      <span class="tro-level">${rankBadgeHtml(s.rank)}${s.level}</span>
      <button class="tro-total"><small>${escapeHtml(t('Total'))}</small><b>${s.earned}</b></button>${tierStripHtml(s.counts)}`;
    header.querySelector('.tro-total').onclick = stats;
    const key = rows.nav.current?._key;
    rows.set(
      entries.map((e) => e.el),
      Math.max(
        0,
        entries.findIndex((e) => e.el._key === key),
      ),
    );
    empty.textContent = entries.length
      ? ''
      : t(loading ? 'Loading…' : 'No trophy data found yet. Launch a Steam or emulator game to populate trophies.');
  }
  async function hydrate(refresh = false) {
    const revision = ++generation;
    const candidates = new Map();
    for (const game of state.games || []) {
      const id = keyOf(game);
      if (!id || game.category === 'media') continue;
      if (!candidates.has(id) || game.source === 'steam') candidates.set(id, game);
    }
    for (const id of known.keys()) if (!candidates.has(id)) known.delete(id);
    const games = [...candidates.values()];
    for (const game of games) remember(game, cachedAchievements(game));
    loading = true;
    paint();
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, games.length) }, async () => {
        while (revision === generation && next < games.length) {
          const game = games[next++];
          const cached = cachedAchievements(game);
          if (!refresh && cached?.list?.length && Date.now() - cached.updated < 60000 && cached.list.every(a => a.rarity != null)) continue;
          const d = await achievementsFor(game, { rarity: true, refresh });
          if (revision !== generation) return;
          remember(game, d);
          if (!timer) timer = setTimeout(paint, 180);
        }
      }),
    );
    if (revision === generation) {
      loading = false;
      paint();
    }
  }
  const subscriptions = [
    on('scan', (p) => {
      if (p?.active === false) hydrate();
    }),
    on('achievements', async (e) => {
      const entry = known.get(String(e?.appId));
      if (!entry) return hydrate();
      const d = await achievementsFor(entry.game, { rarity: true });
      if (ctl.closed) return;
      remember(entry.game, d);
      paint();
    }),
  ];
  hydrate();
  return ctl;
}

/** Whether the game can have achievements to show (Steam, GOG/Epic/Achievement Watcher, RPCS3/shadPS4, or RetroAchievements). */
export function hasAchievements(g) {
  const id = keyOf(g);
  if (!id || !api.achievements) return false;
  const c = cache.get(id);
  if (isEmuAchievementGame(g) || isExternalAchievementGame(g)) {
    // Hide the Home box / hub card once checked if the game had no achievements at all.
    return !(c && !c.total);
  }
  // Not from Steam, and Steam had no progress of yours for it when asked.
  return !(g.source !== 'steam' && c && !c.known);
}

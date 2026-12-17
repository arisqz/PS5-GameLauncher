// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Steam achievements, shown the PS5's trophy way (main/achievements.js reads
// them from Steam on this PC, or Steam's Web API):
// - Home: the PS5's trophy box at the bottom right of a game (its trophy
//   glyph, "Progress" and "Earned"), measured from a video of a PS5;
// - the hub's Achievements card (progress, the latest ones unlocked);
// - the list (openAchievements), the newest unlocks pop up as the PS5's
//   trophy notification while the game runs (toast.js, kind 'trophy').

import { h, escapeHtml, fmtDate } from '../util.js';
import { icon } from '../icons.js';
import { api, state, emit, artUrl } from '../state.js';
import { sfx } from '../sound.js';
import { mouseActive } from '../input.js';
import { mountOverlay, FocusList } from './overlay.js';
import { optionsMenu } from './dialogs.js';
import { renderHints } from './glyphs.js';
import { t, language } from '../i18n.js';
import { overlayLight } from './ps5light.js';

const cache = new Map(); // appId -> the last answer
const pending = new Map();
let listening = false;

function listen() {
  if (listening || !api.on) return;
  listening = true;
  // A game unlocked some while it ran: shown again wherever they are.
  api.on('achievements:changed', (e) => {
    if (!e || !e.appId) return;
    cache.delete(String(e.appId));
    emit('achievements', e);
  });
}

const EMU_ACH = new Set(['rpcs3', 'shadps4', 'duckstation', 'pcsx2', 'dolphin']);
const iconSrc = (src) => (src ? (window.appUrl ? window.appUrl(src) : src) : null);

/** Clear cached achievements (e.g. after RetroAchievements credentials change). */
export function clearAchievementsCache() {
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

/** Backend lookup key: `"game:<id>"` for supported emulators, else Steam app id. */
function keyOf(g) {
  if (isEmuAchievementGame(g)) {
    return state.settings.emulatorAchievements === false ? null : `game:${g.id}`;
  }
  if (state.settings.steamAchievements === false) return null;
  return steamAppOf(g);
}

/**
 * A game that isn't from Steam (imported from a folder, Epic, Xbox…) is tied
 * to a Steam app only for its artwork. Steam's achievements go with it only
 * when Steam has your progress for that app (you own it and played it
 * there): otherwise nothing would ever unlock. Emulated games show whenever
 * local trophies or RetroAchievements data were found.
 */
function forGame(g, d) {
  if (!d) return null;
  if (isEmuAchievementGame(g)) return d.total > 0 || d.error ? d : null;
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
  const k = `${id}|${refresh ? 1 : 0}|${rarity ? 1 : 0}`;
  if (pending.has(k)) return pending.get(k).then((d) => forGame(g, d));
  const p = api
    .achievements(id, { lang: language(), refresh, rarity })
    .then((d) => {
      if (d) cache.set(id, d);
      return d || null;
    })
    .catch(() => cache.get(id) || null)
    .finally(() => pending.delete(k));
  pending.set(k, p);
  return p.then((d) => forGame(g, d));
}

/*
 * Home's trophy box (a PS5 video, 2026-12-04, at 1440p scaled to 1080p): a
 * dark box 36.9 × 10.1 rem, the trophy glyph 4.3 rem wide on the left, then
 * two columns of a grey label (2.1 rem) over a white value (3.1 rem):
 * "Progress" with the percent and, right-aligned, "Earned" with n/total.
 */
export function trophyBoxHtml(d) {
  const known = !!d.known;
  return `<span class="ht-icon">${icon('trophy')}</span>
    <span class="ht-col"><small>${escapeHtml(t('Progress'))}</small><b>${known ? `${d.percent}%` : '–'}</b></span>
    <span class="ht-col ht-end"><small>${escapeHtml(t('Earned'))}</small><b>${known ? `${d.unlocked}/${d.total}` : `–/${d.total}`}</b></span>`;
}

/** The hub card: how far along, and the latest unlocked (or the first ones to get). */
export function trophyCardHtml(d) {
  const known = !!d.known;
  const got = d.list.filter((a) => a.achieved).sort((a, b) => (b.time || 0) - (a.time || 0));
  const show = (got.length ? got : d.list.filter((a) => !a.hidden)).slice(0, 5);
  const latest = got[0];
  const foot = !known
    ? t('Progress unknown')
    : latest && latest.time
      ? t('Last unlocked {date}', { date: fmtDate(latest.time) })
      : got.length
        ? t('{n} unlocked', { n: got.length })
        : t('None unlocked yet');
  return `
    <div class="card-head">${icon('trophy')}<span>${escapeHtml(t('Achievements'))}</span><em>${known ? `${d.unlocked}/${d.total}` : d.total}</em></div>
    <div class="tc-progress"><b>${known ? `${d.percent}%` : '–'}</b><span class="tc-bar"><i style="width:${known ? d.percent : 0}%"></i></span></div>
    <div class="tc-icons">${show
      .map((a) => {
        const src = iconSrc(a.achieved ? a.icon : a.iconGray || a.icon);
        return `<span class="tc-icon${a.achieved ? '' : ' locked'}">${src ? `<img src="${escapeHtml(src)}" alt="" loading="lazy">` : icon('trophy')}</span>`;
      })
      .join('')}</div>
    <div class="card-foot">${escapeHtml(foot)}</div>`;
}

const SORTS = [
  { value: 'default', label: 'Default' },
  { value: 'recent', label: 'Recently Unlocked' },
  { value: 'rarity', label: 'Rarest First' },
];

/**
 * The list of a game's achievements, as a full screen: the game and how far
 * along on the left, the achievements on the right (unlocked ones in colour
 * with the date, the rest grey; hidden ones stay hidden until unlocked), each
 * with how many Steam players have it.
 */
export function openAchievements(g) {
  let sort = 'default';
  let data = cachedAchievements(g);
  let rows = [];
  let done = false;

  const title = h('div', { class: 'sel-title ach-title', text: g.name });
  const art = artUrl(g, 'grid') || artUrl(g, 'capsule') || artUrl(g, 'banner') || artUrl(g, 'icon');
  const side = h('div', { class: 'ach-side' });
  const sortBtn = h('button', { class: 'ach-sort fx' });
  const list = h('div', { class: 'ach-list' });
  const listWrap = h('div', { class: 'ach-list-wrap' }, list);
  const empty = h('div', { class: 'ach-empty' });
  const hints = h('div', { class: 'gal-hints ach-hints' });
  renderHints(hints, [
    ['options', 'Sort'],
    ['back', 'Back'],
  ]);
  const root = h('div', { class: 'overlay sel-overlay ach-overlay' }, title, side, sortBtn, listWrap, empty, hints);
  // On Settings' background (the PS5's light), and in as Settings comes in:
  // the screen behind fades and shrinks, then this one fades in and grows
  // (css/library.css .ach-overlay).
  overlayLight.use(root);
  document.body.classList.remove('ach-back');
  document.body.classList.add('ach-open');
  const nav = new FocusList([], { onChange: () => scroll() });

  sortBtn.addEventListener('click', () => pickSort());
  listWrap.addEventListener('wheel', (e) => {
    if (!rows.length) return;
    const i = Math.max(0, Math.min(rows.length - 1, nav.index + (e.deltaY > 0 ? 1 : -1)));
    if (i !== nav.index) nav.set(i);
  });

  function sorted(all) {
    const list = [...all];
    if (sort === 'recent') list.sort((a, b) => Number(b.achieved) - Number(a.achieved) || (b.time || 0) - (a.time || 0));
    else if (sort === 'rarity') list.sort((a, b) => (a.rarity ?? 101) - (b.rarity ?? 101));
    return list;
  }

  function paintSide() {
    const d = data;
    const known = d && d.known;
    const pct = known ? d.percent : 0;
    const sourceNote =
      d && d.source === 'rpcs3'
        ? t('From RPCS3 on this PC')
        : d && d.source === 'shadps4'
          ? t('From shadPS4 on this PC')
          : d && d.source === 'retroachievements'
            ? t('From RetroAchievements')
            : d && d.source === 'local'
              ? t('From Steam on this PC')
              : t('From your Steam profile');
    const note = !d
      ? t('Loading…')
      : !d.total
        ? ''
        : !known
          ? (d.error && t(d.error)) || t('Steam has no record of your progress in this game on this PC. Play it once here, or add a Steam Web API key in Settings › Users and Accounts › Steam Friends.')
          : sourceNote;
    side.innerHTML = `
      <div class="ach-art">${art ? `<img src="${escapeHtml(art)}" alt="">` : icon('gamepad')}</div>
      <div class="ach-kind">${icon('trophy')}<span>${escapeHtml(t('Achievements'))}</span></div>
      <div class="ach-pct">${known ? `${pct}%` : '–'}</div>
      <div class="ach-bar"><i style="width:${pct}%"></i></div>
      <div class="ach-count">${d && d.total ? escapeHtml(known ? t('{n} of {total} unlocked', { n: d.unlocked, total: d.total }) : t('{total} achievements', { total: d.total })) : ''}</div>
      ${note ? `<div class="ach-note">${escapeHtml(note)}</div>` : ''}`;
    sortBtn.innerHTML = `${icon('sort')}<span>${escapeHtml(t(SORTS.find((s) => s.value === sort).label))}</span>`;
    sortBtn.style.display = d && d.total ? '' : 'none';
  }

  function row(a) {
    const locked = !a.achieved;
    const secret = locked && a.hidden;
    const src = secret ? null : iconSrc(locked ? a.iconGray || a.icon : a.icon);
    const name = secret ? t('Hidden Achievement') : a.name;
    const desc = secret ? t('Unlock it to see what it is.') : a.desc;
    const when = a.achieved ? (a.time ? fmtDate(a.time) : t('Unlocked')) : t('Locked');
    const rare = typeof a.rarity === 'number' ? `${a.rarity < 10 ? a.rarity.toFixed(1) : Math.round(a.rarity)}%` : '';
    const extra = !rare && a.grade ? t(a.grade[0].toUpperCase() + a.grade.slice(1)) : '';
    const el = h('div', {
      class: `ach-row fx fx-in${locked ? ' locked' : ''}`,
      html: `
        <span class="ach-icon">${src ? `<img src="${escapeHtml(src)}" alt="" loading="lazy">` : icon(secret ? 'eyeOff' : 'trophy')}</span>
        <span class="ach-info"><span class="ach-name">${escapeHtml(name)}</span>${desc ? `<span class="ach-desc">${escapeHtml(desc)}</span>` : ''}</span>
        <span class="ach-meta"><span class="ach-when">${escapeHtml(when)}</span>${rare ? `<span class="ach-rare" title="${escapeHtml(t('Players who have it'))}">${icon('friends')}${rare}</span>` : extra ? `<span class="ach-rare">${escapeHtml(extra)}</span>` : ''}</span>`,
    });
    return el;
  }

  function build() {
    paintSide();
    const keep = rows[nav.index] && rows[nav.index]._id;
    const all = data ? sorted(data.list) : [];
    rows = all.map((a) => {
      const el = row(a);
      el._id = a.id;
      return el;
    });
    rows.forEach((el, i) => el.addEventListener('mouseenter', () => mouseActive() && nav.set(i)));
    list.replaceChildren(...rows);
    empty.textContent = !data ? '' : data.total ? '' : (data.error && t(data.error)) || t(isEmuAchievementGame(g) ? 'No achievements found for this game.' : 'This game has no Steam achievements.');
    const at = Math.max(0, rows.findIndex((el) => el._id === keep));
    nav.setItems(rows, at);
    scroll();
  }

  function scroll() {
    const el = nav.current;
    if (!el) return (list.style.transform = '');
    const view = listWrap.clientHeight;
    const top = el.offsetTop;
    const cur = -(parseFloat((list.style.transform.match(/-?[\d.]+/) || [0])[0]) || 0);
    let next = cur;
    const pad = view * 0.2;
    if (top + el.offsetHeight - cur > view - pad) next = top + el.offsetHeight - view + pad;
    if (top - cur < pad * 0.5) next = Math.max(0, top - pad * 0.5);
    list.style.transform = `translateY(${-next}px)`;
  }

  async function pickSort() {
    if (!data || !data.total) return sfx.bump();
    sfx.optionsOpen ? sfx.optionsOpen() : sfx.select();
    const choice = await optionsMenu({
      title: t('Sort by'),
      anchor: sortBtn,
      side: 'below-right',
      index: Math.max(0, SORTS.findIndex((s) => s.value === sort)),
      items: SORTS.map((s) => ({ label: t(s.label), value: s.value, checked: s.value === sort })),
    });
    if (done || !choice || choice.value === sort) return;
    sort = choice.value;
    nav.setItems(rows, 0);
    build();
  }

  function close() {
    if (done) return;
    done = true;
    ctl.close();
  }

  const ctl = mountOverlay(root, (action) => {
    if (action === 'back') {
      sfx.back();
      close();
    } else if (action === 'up' || action === 'down') {
      if (nav.move(action === 'up' ? -1 : 1)) sfx.move();
      else sfx.bump();
    } else if (action === 'options') pickSort();
    else if (action === 'confirm') {
      // (Nothing to do with one: as the PS5's list without a trophy's details.)
    } else sfx.bump();
    return true;
  }, {
    closeDelay: 340,
    onClose: () => {
      done = true;
      document.body.classList.remove('ach-open');
      document.body.classList.add('ach-back');
      setTimeout(() => {
        if (!document.body.classList.contains('ach-open')) document.body.classList.remove('ach-back');
        overlayLight.release(root);
      }, 460);
    },
  });

  sfx.open();
  build();
  // Steam is asked again when the list opens (and how rare they are).
  achievementsFor(g, { refresh: true, rarity: true }).then((d) => {
    if (done) return;
    if (d) data = d;
    else if (!data) data = { total: 0, list: [], known: false, error: t(isEmuAchievementGame(g) ? 'No achievements found for this game.' : 'Steam couldn’t be asked about this game’s achievements.') };
    build();
  });
  return ctl;
}

/** Whether the game can have achievements to show (Steam, RPCS3/shadPS4 local trophies, or RetroAchievements). */
export function hasAchievements(g) {
  const id = keyOf(g);
  if (!id || !api.achievements) return false;
  const c = cache.get(id);
  if (isEmuAchievementGame(g)) {
    // Hide the Home box / hub card once checked if the game had no achievements at all.
    return !(c && !c.total);
  }
  // Not from Steam, and Steam had no progress of yours for it when asked.
  return !(g.source !== 'steam' && c && !c.known);
}

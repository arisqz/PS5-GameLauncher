// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Steam updates and Epic downloads in the interface: wording, progress, the
// tile progress bar and starting an update (the data comes from
// main/steamdownloads.js and main/epicdownloads.js).

import { h, fmtBytes, escapeHtml } from '../util.js';
import { icon } from '../icons.js';
import { api, state, findGame, downloadFor, pushNotification, isInstalled } from '../state.js';
import { sfx } from '../sound.js';
import { mouseActive } from '../input.js';
import { mountOverlay, FocusList } from './overlay.js';
import { renderHints } from './glyphs.js';
import { tileArt } from './tiles.js';
import { t } from '../i18n.js';

import { ACTIVE } from './downloadBatch.js';
export { ACTIVE };

/** Steam is working on it right now: the bar gets the PS5's moving glow. */
export const pulsing = (d) => !!d && (d.status === 'downloading' || d.status === 'installing');

/** "10 min left", "1 h 5 min left". */
export function fmtLeft(sec) {
  if (!(sec > 0)) return '';
  const m = Math.ceil(sec / 60);
  if (m < 2) return t('Less than a minute left');
  if (m < 60) return t('{m} min left', { m });
  return t('{h} h {m} min left', { h: Math.floor(m / 60), m: m % 60 });
}

/** Convert bytes/s to decimal network-speed units; sizes stay in bytes. */
export function fmtSpeed(bytesPerSecond) {
  if (!(bytesPerSecond > 0) || !Number.isFinite(bytesPerSecond)) return '';
  const megabits = (bytesPerSecond * 8) / 1_000_000;
  if (megabits >= 1000) return `${(megabits / 1000).toFixed(2)} Gb/s`;
  return `${megabits.toFixed(megabits < 1 ? 2 : 1)} Mb/s`;
}

/** What is happening, in a few words. */
export function statusText(d) {
  if (!d) return '';
  switch (d.status) {
    case 'downloading':
      return d.phase === 'preparing' ? t('Preparing…') : d.install ? t('Downloading…') : t('Downloading update');
    case 'installing':
      return d.phase === 'checking' ? t('Checking game files…') : d.phase === 'verifying' ? t('Verifying…') : t('Installing…');
    case 'queued':
      return t('Queued');
    case 'starting':
      if (d.restartingSteam) return t('Restarting Steam…');
      if (d.waitingSteam) return t('Starting Steam…');
      return d.phase === 'confirm' ? t('Confirm the install in Steam') : t('Starting…');
    case 'paused':
      if (d.legendary || d.xbox) return t('Paused');
      if (d.source === 'epic') return d.launcherRunning ? t('Paused') : t('Waiting for the Epic Games Launcher');
      return d.steamRunning ? t('Paused') : t('Waiting for Steam');
    case 'error':
      return d.error ? t(d.error) : t("Couldn't update");
    default:
      return d.scheduled ? t('Update available · Steam updates it {when}', { when: when(d.scheduled) }) : t('Update available');
  }
}

function when(ts) {
  const d = new Date(ts);
  const today = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === today.toDateString()) return t('at {time}', { time });
  return t('on {date}', { date: d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }) });
}

/** 0…1 for the progress bar (installing: what has been written so far). */
export function progressOf(d) {
  if (!d) return 0;
  if (d.status === 'installing' && d.phase !== 'checking' && d.stageTotal > 0) return Math.min(1, d.staged / d.stageTotal);
  return d.total > 0 ? Math.min(1, d.done / d.total) : 0;
}

/** "8.0 GB/23.3 GB (10 min left)" for the Downloads screen. */
export function sizeLine(d) {
  if (!d || !d.total) return '';
  const left = d.status === 'downloading' ? fmtLeft(d.eta) : '';
  return `${fmtBytes(d.done)}/${fmtBytes(d.total)}${left ? ` (${left})` : ''}`;
}

/** Ask Steam to update the game now (Epic: its launcher, where downloads are resumed). */
export async function startUpdate(game) {
  if (!game) return;
  sfx.select();
  // An Xbox game in the Microsoft Store's install queue (src-tauri/src/xboxinstalls.rs):
  // the paused or failed download carries on.
  if (game.source === 'xbox') {
    const d = downloadFor(game);
    if (!d || !d.xbox) return isInstalled(game) ? undefined : startInstall(game);
    try {
      await api.downloadsControl(d.appid, 'resume');
    } catch (err) {
      sfx.error();
      pushNotification({ error: true, title: t("Can't download {name}", { name: game.name }), body: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), icon: 'info', kind: 'downloads', gameId: game.id });
    }
    return;
  }
  // Installed through Legendary (signed in to Epic here): the update, or the
  // download that stopped, carries on in the background.
  if (game.source === 'epic' && game.legendaryApp && (!isInstalled(game) || (game.launch && game.launch.type === 'legendary'))) {
    try {
      await api.downloadsUpdate(game.id);
    } catch (err) {
      sfx.error();
      pushNotification({ error: true, title: t("Can't update {name}", { name: game.name }), body: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), icon: 'info', kind: 'downloads', gameId: game.id });
    }
    return;
  }
  if (game.source === 'epic') {
    api.downloadsOpenEpic();
    pushNotification({ title: 'Resume the download in the Epic Games Launcher', body: game.name, icon: 'download', kind: 'downloads', gameId: game.id, silent: true });
    return;
  }
  try {
    await api.downloadsUpdate(game.id);
    pushNotification({ title: state.info.platform === 'linux' ? 'Start the update in Steam Downloads' : 'Update requested', body: game.name, icon: 'download', kind: 'downloads', gameId: game.id, silent: true });
  } catch (err) {
    sfx.error();
    pushNotification({ error: true, title: t("Can't update {name}", { name: game.name }), body: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), icon: 'info', kind: 'downloads', gameId: game.id });
  }
}

/** Instant fallback drive list from cached storage info so Epic install opens with zero wait. */
function cachedEpicInfo() {
  const drives = state.storage && Array.isArray(state.storage.drives) ? state.storage.drives : [];
  if (!drives.length) return null;
  const libraries = drives
    .filter((d) => d && d.root && d.root.length >= 2)
    .map((d) => ({
      path: `${d.root.replace(/[\\/]+$/, '')}\\Epic Games`,
      drive: d.root.slice(0, 2).toUpperCase(),
      free: d.free || 0,
      total: d.total || 0,
    }));
  return libraries.length ? { libraries, size: 0, download: 0, loadingSizes: true } : null;
}

/** Download any Xbox / PC Game Pass title directly by Store Product ID (zero login required). */
export async function startXboxProductInstall(productId, name) {
  const pid = String(productId || '').trim().toUpperCase();
  if (!pid) return;
  sfx.select();
  const key = `xbox:${pid}`;
  const pseudoGame = { id: `xbox-store-${pid.toLowerCase()}`, name: name || pid, source: 'xbox', storeId: pid };
  const picked = await installDialog(pseudoGame, () => api.downloadsInstallInfo(key));
  if (picked === null) return;
  const target = picked === 'fallback' ? '' : picked;
  try {
    const r = await api.downloadsInstall(key, target, name || '');
    if (r && r.handedOff) {
      pushNotification({
        title: r.handedOff === 'store' ? 'Install it in the Microsoft Store' : 'Install it in the Xbox app',
        body: name || pid,
        icon: 'download',
        kind: 'downloads',
        silent: true,
      });
    }
  } catch (err) {
    sfx.error();
    pushNotification({
      error: true,
      title: t("Can't download {name}", { name: name || pid }),
      body: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''),
      icon: 'info',
      kind: 'downloads',
    });
  }
}

/** Download a game the account owns: Steam asks where to install it, then it downloads like an update. */
export async function startInstall(game) {
  if (!game) return;
  sfx.select();
  // An Xbox game (signed in to Xbox here): the Microsoft Store's install
  // service downloads it in the background, into Downloads; when it can't,
  // the game's page in the Xbox app, where it installs. The library has it as
  // installed once Windows does.
  if (game.source === 'xbox') {
    const picked = await installDialog(game, () => api.downloadsInstallInfo(game.id));
    if (picked === null) return;
    const target = picked === 'fallback' ? '' : picked;
    try {
      const r = await api.downloadsInstall(game.id, target);
      if (r && r.handedOff) pushNotification({ title: r.handedOff === 'store' ? 'Install it in the Microsoft Store' : 'Install it in the Xbox app', body: game.name, icon: 'download', kind: 'downloads', gameId: game.id, silent: true });
    } catch (err) {
      sfx.error();
      pushNotification({ error: true, title: t("Can't download {name}", { name: game.name }), body: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), icon: 'info', kind: 'downloads', gameId: game.id });
    }
    return;
  }
  // Signed in to Epic here: where to (the launcher's own dialog), then
  // Legendary downloads it in the background.
  if (game.source === 'epic' && game.legendaryApp) {
    const base = await installDialog(game, () => api.downloadsInstallInfo(game.id), { initial: cachedEpicInfo() });
    if (base === null) return;
    if (base !== 'fallback') {
      try {
        await api.downloadsInstall(game.id, base);
      } catch (err) {
        sfx.error();
        pushNotification({ error: true, title: t("Can't download {name}", { name: game.name }), body: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), icon: 'info', kind: 'downloads', gameId: game.id });
      }
      return;
    }
    // (Signed out since: the Epic Games Launcher's dialog, below.)
  }
  // An Epic game: Epic's own install dialog (where to, then its download); the
  // library has it as installed once Epic is done.
  if (game.source === 'epic') {
    try {
      await api.downloadsInstall(game.id);
      pushNotification({ title: 'Finish the install in the Epic Games Launcher', body: game.name, icon: 'download', kind: 'downloads', gameId: game.id, silent: true });
    } catch (err) {
      sfx.error();
      pushNotification({ error: true, title: t("Can't download {name}", { name: game.name }), body: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), icon: 'info', kind: 'downloads', gameId: game.id });
    }
    return;
  }
  // No library to choose from (Steam not found…): Steam's own install dialog.
  const picked = await installDialog(game, () => api.downloadsInstallInfo(game.id));
  if (picked === null) return; // cancelled
  const library = picked === 'fallback' ? undefined : picked;
  try {
    await api.downloadsInstall(game.id, library);
    if (!library) pushNotification({ title: 'Confirm the install in Steam', body: game.name, icon: 'download', kind: 'downloads', gameId: game.id, silent: true });
  } catch (err) {
    sfx.error();
    pushNotification({ error: true, title: t("Can't download {name}", { name: game.name }), body: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), icon: 'info', kind: 'downloads', gameId: game.id });
  }
}

/**
 * The launcher's own "where to install" step: opens immediately (showing
 * cached drives or a loading indicator while manifest sizes arrive) so
 * clicking Download never stalls, and scrolls cleanly with many partitions.
 * Resolves with the chosen folder path, `'fallback'` when no drives are
 * available (hand off to the store's own dialog), or `null` when cancelled.
 */
function installDialog(game, loadInfo, { initial = null } = {}) {
  return new Promise((resolve) => {
    const sizesEl = h('div', { class: 'id-sizes' });
    const libsEl = h('div', { class: 'id-libs' });
    const noteEl = h('div', { class: 'dlg-msg id-note' });
    noteEl.style.display = 'none';
    const go = h('button', { class: 'dlg-btn fx disabled', text: t('Download') });
    const cancel = h('button', { class: 'dlg-btn fx', text: t('Cancel') });
    const hints = h('div', { class: 'dlg-hints' });
    renderHints(hints, [
      ['confirm', 'Select'],
      ['back', 'Cancel'],
    ]);
    const root = h(
      'div',
      { class: 'overlay dialog-overlay' },
      h(
        'div',
        { class: 'dialog install-dialog' },
        h(
          'div',
          { class: 'id-head' },
          h('div', { class: 'id-cover' }, tileArt(game)),
          h('div', { class: 'id-title' }, h('div', { class: 'dlg-title', text: game.name }), sizesEl)
        ),
        h('div', { class: 'id-label', text: t('Install To') }),
        libsEl,
        noteEl,
        h('div', { class: 'dlg-btns' }, go, cancel),
        hints
      )
    );

    let libEls = [];
    let els = [cancel];
    let chosen = null;
    let userPicked = false;
    let blocked = false;
    let resolved = false;
    const scrollFocus = (el) => {
      if (el && el.classList.contains('id-lib')) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    };
    const nav = new FocusList(els, { index: 0, onChange: scrollFocus });

    const paint = () => libEls.forEach((el) => el.classList.toggle('on', el._lib.path === chosen));

    const bindItem = (el, idx) => {
      el.addEventListener('mouseenter', () => mouseActive() && !el.classList.contains('disabled') && nav.set(idx));
      el.addEventListener('click', () => {
        nav.set(idx);
        press();
      });
    };

    const applyInfo = (info, { preliminary = false } = {}) => {
      if (resolved) return;
      const need = info.size || info.download || 0;
      const fits = (l) => !need || !l.free || l.free > need * 1.05;
      const sorted = info.libraries.slice().sort((a, b) => (b.free || 0) - (a.free || 0));
      const best = (sorted.find(fits) || sorted[0]).path;
      const prevChosen = chosen && info.libraries.find((l) => l.path === chosen);
      if (!userPicked || !prevChosen || !fits(prevChosen)) chosen = best;
      blocked = !!info.gameRunning || !info.libraries.some(fits);

      sizesEl.replaceChildren();
      if (info.download) sizesEl.append(h('span', { html: `${escapeHtml(t('Download size'))} <b>${escapeHtml(fmtBytes(info.download))}</b>` }));
      if (info.size) sizesEl.append(h('span', { html: `${escapeHtml(t('Space needed'))} <b>${escapeHtml(fmtBytes(info.size))}</b>` }));
      if (preliminary || info.loadingSizes) {
        sizesEl.append(h('span', { class: 'id-calc', text: t('Calculating…') }));
      }

      const prevFocusEl = nav.current;
      const prevFocusLib = prevFocusEl && prevFocusEl._lib ? prevFocusEl._lib.path : null;
      const prevOnCancel = prevFocusEl === cancel;

      libEls = info.libraries.map((l) => {
        const ok = fits(l);
        const el = h('button', {
          class: `id-lib fx${ok ? '' : ' disabled'}`,
          html: `<span class="id-radio"><i></i></span>
            <span class="id-drive">${icon('storage')}</span>
            <span class="id-text"><b>${escapeHtml(l.drive)}</b><em>${escapeHtml(l.path)}</em></span>
            <span class="id-free">${escapeHtml(ok ? t('{size} free', { size: fmtBytes(l.free) }) : t('Not enough space'))}</span>
            ${l.total ? `<span class="id-bar"><i style="width:${Math.min(100, Math.round(((l.total - l.free) / l.total) * 100))}%"></i></span>` : ''}`,
        });
        el._lib = l;
        return el;
      });
      libsEl.replaceChildren(...libEls);
      libsEl.classList.toggle('many', libEls.length > 4);

      const note = info.gameRunning
        ? t('Close the game first: Steam restarts in the background to start the download.')
        : info.steamRunning
          ? t('Steam restarts in the background to start the download.')
          : info.note
            ? t(info.note)
            : '';
      noteEl.textContent = note;
      noteEl.style.display = note ? '' : 'none';

      go.classList.toggle('disabled', blocked);
      els = [...libEls, go, cancel];
      libEls.forEach((el, i) => bindItem(el, i));
      paint();

      let nextIdx;
      if (prevFocusLib) {
        const i = libEls.findIndex((el) => el._lib.path === prevFocusLib && !el.classList.contains('disabled'));
        nextIdx = i >= 0 ? i : blocked ? els.length - 1 : els.indexOf(go);
      } else if (prevOnCancel && userPicked) {
        nextIdx = els.length - 1;
      } else {
        nextIdx = blocked ? els.length - 1 : els.indexOf(go);
      }
      nav.blur();
      nav.setItems(els, nextIdx);
      scrollFocus(nav.current);
    };

    go.addEventListener('mouseenter', () => mouseActive() && !go.classList.contains('disabled') && nav.set(els.indexOf(go)));
    go.addEventListener('click', () => {
      nav.set(els.indexOf(go));
      press();
    });
    cancel.addEventListener('mouseenter', () => mouseActive() && nav.set(els.indexOf(cancel)));
    cancel.addEventListener('click', () => {
      nav.set(els.indexOf(cancel));
      press();
    });

    if (initial && initial.libraries && initial.libraries.length) {
      applyInfo(initial, { preliminary: true });
    } else {
      sizesEl.append(h('span', { class: 'id-calc', text: t('Calculating…') }));
      libsEl.replaceChildren(h('div', { class: 'id-loading' }, h('span', { class: 'id-spin' }), h('span', { text: t('Loading…') })));
    }

    function press() {
      const el = nav.current;
      if (!el || el.classList.contains('disabled')) return sfx.bump();
      if (el === cancel) return done(null);
      if (el === go) return chosen ? done(chosen) : sfx.bump();
      chosen = el._lib.path;
      userPicked = true;
      sfx.toggle(true);
      paint();
    }

    const ctl = mountOverlay(
      root,
      (action) => {
        if (action === 'left' || action === 'right') {
          const cur = nav.current;
          if (cur === go || cur === cancel) {
            const target = action === 'left' ? go : cancel;
            const ti = els.indexOf(target);
            if (ti >= 0 && !target.classList.contains('disabled') && ti !== nav.index) {
              nav.set(ti);
              sfx.move();
            } else sfx.bump();
          } else {
            const d = action === 'left' ? -1 : 1;
            if (nav.move(d)) sfx.move();
            else sfx.bump();
          }
        } else if (action === 'up' || action === 'down') {
          const d = action === 'up' ? -1 : 1;
          if (action === 'up' && (nav.current === go || nav.current === cancel) && libEls.length) {
            // Jump cleanly from Download/Cancel back onto the chosen (or last enabled) drive.
            const ci = libEls.findIndex((el) => el._lib.path === chosen && !el.classList.contains('disabled'));
            let ti = ci;
            if (ti < 0) {
              for (let i = libEls.length - 1; i >= 0; i--) {
                if (!libEls[i].classList.contains('disabled')) { ti = i; break; }
              }
            }
            if (ti >= 0) {
              nav.set(ti);
              sfx.move();
            } else sfx.bump();
          } else if (nav.move(d)) sfx.move();
          else sfx.bump();
        } else if (action === 'confirm') press();
        else if (action === 'back') done(null);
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

    Promise.resolve()
      .then(() => (typeof loadInfo === 'function' ? loadInfo() : loadInfo))
      .then((info) => {
        if (resolved) return;
        if (info && info.libraries && info.libraries.length) {
          applyInfo(info, { preliminary: false });
        } else {
          resolved = true;
          ctl.close();
          resolve('fallback');
        }
      })
      .catch(() => {
        if (resolved) return;
        if (libEls.length) {
          // Keep cached drives usable even if fetching manifest size failed.
          sizesEl.querySelectorAll('.id-calc').forEach((n) => n.remove());
          return;
        }
        resolved = true;
        ctl.close();
        resolve('fallback');
      });

    function done(v) {
      if (resolved) return;
      resolved = true;
      v ? sfx.select() : sfx.back();
      ctl.close();
      resolve(v);
    }
  });
}

/* Tiles -------------------------------------------------------------- */

/** A progress bar (download under way) or a badge (update available) on a game tile. */
export function tileDownload(game) {
  const el = h('div', { class: 'tile-dl', dataset: { id: game.id } }, h('i'));
  paintTile(el, downloadFor(game));
  return el;
}

function paintTile(el, d) {
  const active = !!d && ACTIVE.has(d.status);
  el.classList.toggle('active', active);
  el.classList.toggle('available', !!d && (d.status === 'available' || d.status === 'error'));
  el.classList.toggle('paused', !!d && (d.status === 'paused' || d.status === 'queued'));
  el.classList.toggle('pulse', pulsing(d));
  el.firstChild.style.width = active ? `${Math.max(2, progressOf(d) * 100)}%` : '0';
  if (!!d && !active && !el.querySelector('.tdl-ic')) el.append(h('span', { class: 'tdl-ic', html: icon('download') }));
  else if ((!d || active) && el.querySelector('.tdl-ic')) el.querySelector('.tdl-ic').remove();
}

/** Bring every tile under root up to date. */
export function updateTileDownloads(root) {
  if (!root) return;
  root.querySelectorAll('.tile-dl').forEach((el) => paintTile(el, downloadFor(findGame(el.dataset.id))));
}

/** Changes worth rebuilding things for (status, not progress). */
export function downloadsSig() {
  return (state.downloads.items || []).map((d) => `${d.appid}:${d.status}`).join(',');
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Built-in PS5-style Web Browser overlay (modeled on Sce.Vsh.WebBrowser):
// centered ~80% x 75% floating frame over a darkened Settings light-ray
// backdrop, dark title/URL bar with WWW + padlock icons, bottom-right prompts
// (△ Reload, L3 / R3 Zoom, Options), full controller pointer & on-screen
// keyboard support, and Windows clipboard copy/paste integration.

import { h, clamp } from '../util.js';
import { api, pushNotification } from '../state.js';
import { sfx } from '../sound.js';
import { icon } from '../icons.js';
import { overlayLight } from './ps5light.js';
import { mountOverlay } from './overlay.js';
import { renderHints } from './glyphs.js';
import { WebPointer } from './webpointer.js';
import { optionsMenu } from './dialogs.js';
import { t } from '../i18n.js';

let activeBrowser = null;

/**
 * Open an HTTP(S) URL in the PS5-style built-in browser.
 * Non-HTTP(S) schemes (ms-settings:, steam:, com.epicgames.launcher:) go
 * straight to Windows' shell handler.
 */
export function openBrowser(url, { title = '', autoCloseOn = '' } = {}) {
  const raw = String(url || '').trim();
  if (!raw) return Promise.resolve();
  if (!/^https?:\/\//i.test(raw)) {
    return api.openExternal(raw).catch(() => {});
  }
  if (activeBrowser) {
    activeBrowser.navigate(raw, { title, autoCloseOn });
    return activeBrowser.done;
  }

  let resolveDone;
  const donePromise = new Promise((r) => { resolveDone = r; });

  let currentUrl = raw;
  let currentTitle = title || raw.replace(/^https?:\/\//i, '').split('/')[0];
  let closeTarget = autoCloseOn || '';
  let zoom = 1;
  let zoomTimer = 0;
  let autoCloseTimer = 0;
  let closed = false;

  const titleEl = h('span', { class: 'psb-title', text: currentTitle });
  const zoomBadge = h('span', { class: 'psb-zoom' });
  const lockEl = h('span', { class: 'psb-lock', html: icon('networkLock') });
  const urlEl = h('span', { class: 'psb-url', text: currentUrl });
  const loadBar = h('div', { class: 'psb-loadbar' });

  const head = h(
    'header',
    { class: 'psb-head' },
    h('div', { class: 'psb-row1' }, h('span', { class: 'psb-www', html: icon('browser') }), titleEl, zoomBadge),
    h('div', { class: 'psb-row2' }, lockEl, urlEl),
    loadBar
  );

  const web = document.createElement('webview');
  web.className = 'su-webview';
  web.setAttribute('partition', 'persist:browser');
  web.setAttribute('allowpopups', '');
  web.setAttribute('useragent', navigator.userAgent.replace(/ (?:Electron|ps5[\w-]*)\/\S+/gi, ''));
  web.setAttribute('src', raw);

  const body = h(
    'div',
    { class: 'psb-body loading' },
    web,
    h('div', { class: 'su-web-load', html: '<span class="spinner"></span>' })
  );

  const frame = h('div', { class: 'psb-frame' }, head, body);
  const hints = h('div', { class: 'psb-hints' });
  renderHints(hints, [
    ['y', 'Reload'],
    ['zoom', 'Zoom'],
    ['options', 'Options'],
  ]);

  const stage = h('div', { class: 'psb-stage' }, frame, hints);
  const root = h('div', { class: 'overlay psb-overlay' }, stage);

  root.addEventListener('mousedown', (e) => {
    if (e.target === root || e.target === stage) {
      e.preventDefault();
      close();
    }
  });

  const syncMeta = () => {
    urlEl.textContent = currentUrl;
    lockEl.style.display = /^https:\/\//i.test(currentUrl) ? '' : 'none';
    titleEl.textContent = currentTitle || currentUrl.replace(/^https?:\/\//i, '').split('/')[0];
  };
  syncMeta();

  const setBusy = (on) => {
    clearTimeout(body._busy);
    body.classList.toggle('loading', on);
    head.classList.toggle('loading', on);
    if (on) {
      body._busy = setTimeout(() => {
        body.classList.remove('loading');
        head.classList.remove('loading');
      }, 9000);
    }
  };

  const applyZoom = (next) => {
    zoom = clamp(Math.round(next * 100) / 100, 0.7, 1.75);
    try { web.setZoomFactor(zoom); } catch {}
    zoomBadge.textContent = `${Math.round(zoom * 100)}%`;
    zoomBadge.classList.add('show');
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => zoomBadge.classList.remove('show'), 1400);
  };

  const checkAutoClose = () => {
    if (!closeTarget || closed || autoCloseTimer) return;
    if (currentUrl.toLowerCase().startsWith(closeTarget.toLowerCase())) {
      autoCloseTimer = setTimeout(() => close(), 750);
    }
  };

  web.addEventListener('did-start-navigation', (e) => {
    if (e.url) currentUrl = e.url;
    syncMeta();
    if (e.isMainFrame && !e.isInPlace) setBusy(true);
    checkAutoClose();
  });
  web.addEventListener('url', (e) => {
    if (e.url) {
      currentUrl = e.url;
      syncMeta();
      checkAutoClose();
    }
  });
  web.addEventListener('title', (e) => {
    if (e.title) {
      currentTitle = e.title;
      syncMeta();
    }
  });
  web.addEventListener('dom-ready', () => {
    web._ready = true;
    setBusy(false);
    try { web.setZoomFactor(zoom); } catch {}
    checkAutoClose();
  });
  web.addEventListener('did-fail-load', (e) => {
    if (e.isMainFrame) setBusy(false);
  });
  web.addEventListener('close', () => close());

  const pointer = new WebPointer(body, { getWeb: () => web, onWake: () => pointer.show() });

  async function copySelectionOrUrl() {
    let text = '';
    try {
      text = await web.executeJavaScript(`(() => {
        const sel = String(window.getSelection?.() || '').trim();
        if (sel) return sel;
        const el = document.activeElement;
        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && el.type !== 'password' && el.value) return String(el.value).trim();
        return '';
      })()`);
    } catch {}
    const value = text || currentUrl;
    if (!value) return sfx.bump();
    await api.clipboardWrite?.(value).catch(() => {});
    sfx.select();
    pushNotification({
      template: 'A',
      title: text ? t('Copied to Clipboard') : t('Page URL Copied'),
      body: value.length > 64 ? `${value.slice(0, 64)}…` : value,
      icon: 'browser',
      kind: 'system',
    });
  }

  async function pasteIntoPage() {
    const clip = await api.clipboardText?.().catch(() => '');
    if (!clip) {
      sfx.bump();
      pushNotification({ template: 'A', title: t('Clipboard Empty'), body: t('Copy something first to paste it here.'), icon: 'browser', kind: 'system' });
      return;
    }
    web.focus();
    await web.insertText(clip).catch(() => {});
    sfx.select();
  }

  async function openOptions() {
    sfx.select();
    const choice = await optionsMenu({
      title: t('Browser Options'),
      anchor: hints,
      side: 'above',
      items: [
        { id: 'copy', icon: 'file', label: 'Copy Selected Text' },
        { id: 'paste', icon: 'edit', label: 'Paste from Clipboard' },
        { id: 'copyUrl', icon: 'link', label: 'Copy Page URL' },
        { id: 'back', icon: 'chevronLeft', label: 'Go Back' },
        { id: 'forward', icon: 'chevronRight', label: 'Go Forward' },
        { id: 'reload', icon: 'refresh', label: 'Reload Page' },
        { id: 'resetZoom', icon: 'search', label: 'Reset Zoom (100%)' },
        { id: 'external', icon: 'external', label: 'Open in Windows Browser' },
        { id: 'close', icon: 'close', label: 'Close Browser', danger: true },
      ],
    });
    if (!choice || closed) return;
    switch (choice.id) {
      case 'copy':
        await copySelectionOrUrl();
        break;
      case 'paste':
        await pasteIntoPage();
        break;
      case 'copyUrl':
        await api.clipboardWrite?.(currentUrl).catch(() => {});
        pushNotification({ template: 'A', title: t('Page URL Copied'), body: currentUrl.slice(0, 64), icon: 'browser', kind: 'system' });
        break;
      case 'back':
        if (!(await web.goBack().catch(() => false))) sfx.bump();
        break;
      case 'forward':
        if (!(await web.goForward().catch(() => false))) sfx.bump();
        break;
      case 'reload':
        setBusy(true);
        web.reload().catch(() => {});
        break;
      case 'resetZoom':
        applyZoom(1);
        break;
      case 'external':
        api.openExternal(currentUrl).catch(() => {});
        close();
        break;
      case 'close':
        close();
        break;
    }
  }

  overlayLight.use(root);
  const ctl = mountOverlay(
    root,
    (action, meta) => {
      if (closed) return true;
      switch (action) {
        case 'confirm':
          pointer.click();
          return true;
        case 'up':
        case 'down':
          pointer.scroll(action === 'up' ? -1 : 1);
          return true;
        case 'y':
          sfx.select();
          setBusy(true);
          web.reload().catch(() => {});
          return true;
        case 'l3':
          sfx.move();
          applyZoom(zoom - 0.15);
          return true;
        case 'r3':
          sfx.move();
          applyZoom(zoom + 0.15);
          return true;
        case 'l1':
          web.goBack().then((ok) => sfx[ok ? 'move' : 'bump']()).catch(() => {});
          return true;
        case 'r1':
          web.goForward().then((ok) => sfx[ok ? 'move' : 'bump']()).catch(() => {});
          return true;
        case 'x':
          copySelectionOrUrl();
          return true;
        case 'options':
          openOptions();
          return true;
        case 'back':
          if (meta?.key === 'Escape') {
            close();
          } else {
            web.goBack().then((ok) => {
              if (ok) sfx.back();
              else close();
            }).catch(() => close());
          }
          return true;
        default:
          return true;
      }
    },
    {
      dimApp: true,
      closeDelay: 220,
      onClose: () => cleanup(),
    }
  );

  sfx.open();
  requestAnimationFrame(() => requestAnimationFrame(() => !closed && pointer.show()));

  function close() {
    if (closed) return;
    sfx.back();
    ctl.close();
  }

  function cleanup() {
    if (closed) return;
    closed = true;
    clearTimeout(body._busy);
    clearTimeout(zoomTimer);
    clearTimeout(autoCloseTimer);
    pointer.destroy();
    if (activeBrowser?.root === root) activeBrowser = null;
    setTimeout(() => {
      web.remove();
      web.disposeGuest?.();
      overlayLight.release(root);
    }, 240);
    resolveDone();
  }

  activeBrowser = {
    root,
    done: donePromise,
    navigate(nextUrl, nextOpts = {}) {
      currentUrl = nextUrl;
      currentTitle = nextOpts.title || nextUrl.replace(/^https?:\/\//i, '').split('/')[0];
      closeTarget = nextOpts.autoCloseOn || '';
      clearTimeout(autoCloseTimer);
      autoCloseTimer = 0;
      syncMeta();
      setBusy(true);
      web.loadURL(nextUrl).catch(() => {});
    },
  };

  return donePromise;
}

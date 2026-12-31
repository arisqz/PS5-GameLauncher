// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Built-in PS5-style Web Browser overlay (modeled on Sce.Vsh.WebBrowser):
// centered ~80% x 75% floating frame over a darkened Settings light-ray
// backdrop, dark title/URL bar with WWW + padlock icons, bottom-right prompts
// (△ Reload, L3 / R3 Zoom, Options), spatial controller focus navigation &
// on-screen keyboard support, and Windows clipboard copy/paste integration.

import { h, clamp, sleep } from '../util.js';
import { api, pushNotification } from '../state.js';
import { rightStick } from '../input.js';
import { sfx } from '../sound.js';
import { icon } from '../icons.js';
import { overlayLight } from './ps5light.js';
import { mountOverlay } from './overlay.js';
import { renderHints } from './glyphs.js';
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

  let typing = false;
  let scrollRaf = 0;
  let lastScrollAt = 0;
  let wheelAccX = 0;
  let wheelAccY = 0;

  function scrollPage(dx, dy) {
    if (!web.isConnected) return;
    const x = Math.round((body.clientWidth || 800) / 2);
    const y = Math.round((body.clientHeight || 600) / 2);
    try {
      web.sendInputEvent({
        type: 'mouseWheel',
        x,
        y,
        deltaX: -Math.round(dx),
        deltaY: -Math.round(dy),
        canScroll: true,
      });
    } catch {}
  }

  // Right stick smoothly scrolls the page without showing or moving a mouse cursor.
  function pollScroll(now) {
    if (closed || !body.isConnected) return;
    if (!document.hidden && !document.body.classList.contains('asleep') && !typing) {
      const dt = Math.min(0.05, (now - (lastScrollAt || now)) / 1000);
      lastScrollAt = now;
      const { x, y } = rightStick();
      const mag = Math.hypot(x, y);
      if (mag > 0.22) {
        const covered = [...document.querySelectorAll('#overlays > .overlay:not(.setup):not(.closing)')].some(
          (o) => o !== root && !(root.compareDocumentPosition(o) & Node.DOCUMENT_POSITION_PRECEDING)
        );
        if (!covered) {
          const speed = Math.pow(Math.min(1, (mag - 0.22) / 0.78), 1.6) * 1400;
          wheelAccX += (x / mag) * speed * dt;
          wheelAccY += (y / mag) * speed * dt;
          if (Math.abs(wheelAccX) >= 30 || Math.abs(wheelAccY) >= 30) {
            scrollPage(wheelAccX, wheelAccY);
            wheelAccX = 0;
            wheelAccY = 0;
          }
        }
      } else {
        wheelAccX = 0;
        wheelAccY = 0;
      }
    }
    scrollRaf = requestAnimationFrame(pollScroll);
  }
  scrollRaf = requestAnimationFrame(pollScroll);

  // Spatial element-to-element focus navigation for D-pad / Left Stick (no virtual cursor).
  async function moveFocus(dir) {
    if (typing || !web.isConnected) return;
    try {
      const res = await web.executeJavaScript(`(() => {
        if (!window.__ps5NavInit) {
          window.__ps5NavInit = true;
          const st = document.createElement('style');
          st.textContent = '[data-ps5-nav-focus="1"]{outline:2.5px solid #fff!important;outline-offset:2px!important;box-shadow:0 0 0 4px rgba(0,112,243,.65)!important;}';
          (document.head || document.documentElement).appendChild(st);
          const clear = () => document.querySelectorAll('[data-ps5-nav-focus="1"]').forEach((n) => n.removeAttribute('data-ps5-nav-focus'));
          window.addEventListener('pointerdown', clear, true);
        }
        const dir = ${JSON.stringify(dir)};
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 720;
        const sel = 'a[href],button,input:not([type="hidden"]),textarea,select,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex]:not([tabindex="-1"]),[contenteditable="true"]';
        const items = [];
        for (const el of document.querySelectorAll(sel)) {
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
          const r = el.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          if (r.bottom < -40 || r.top > vh + 40 || r.right < -40 || r.left > vw + 40) continue;
          const cs = getComputedStyle(el);
          if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) continue;
          items.push({ el, r, cx: r.left + r.width / 2, cy: r.top + r.height / 2 });
        }
        const cur = document.querySelector('[data-ps5-nav-focus="1"]') || (document.activeElement && document.activeElement !== document.body ? document.activeElement : null);
        const curItem = cur ? items.find((i) => i.el === cur) : null;
        let next = null;
        if (!curItem) {
          const inView = items.filter((i) => i.r.top >= 0 && i.r.bottom <= vh && i.r.left >= 0 && i.r.right <= vw);
          next = (inView[0] || items[0])?.el || null;
        } else {
          let bestScore = Infinity;
          for (const it of items) {
            if (it.el === curItem.el) continue;
            const dx = it.cx - curItem.cx;
            const dy = it.cy - curItem.cy;
            let primary = 0, ortho = 0;
            if (dir === 'right') { if (dx <= 4) continue; primary = dx; ortho = Math.abs(dy); }
            else if (dir === 'left') { if (dx >= -4) continue; primary = -dx; ortho = Math.abs(dy); }
            else if (dir === 'down') { if (dy <= 4) continue; primary = dy; ortho = Math.abs(dx); }
            else if (dir === 'up') { if (dy >= -4) continue; primary = -dy; ortho = Math.abs(dx); }
            const score = primary + ortho * 2.5;
            if (score < bestScore) { bestScore = score; next = it.el; }
          }
        }
        if (next) {
          document.querySelectorAll('[data-ps5-nav-focus="1"]').forEach((n) => n.removeAttribute('data-ps5-nav-focus'));
          next.setAttribute('data-ps5-nav-focus', '1');
          next.focus({ preventScroll: false });
          next.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
          return 'moved';
        }
        return 'edge';
      })()`);
      if (res === 'moved') {
        sfx.move();
      } else if (dir === 'up' || dir === 'down') {
        scrollPage(0, dir === 'up' ? -280 : 280);
      } else if (dir === 'left' || dir === 'right') {
        scrollPage(dir === 'left' ? -240 : 240, 0);
      }
    } catch {
      if (dir === 'up' || dir === 'down') scrollPage(0, dir === 'up' ? -280 : 280);
    }
  }

  async function typeIfField() {
    if (!web.isConnected || typing || closed) return false;
    let field = null;
    try {
      field = await web.executeJavaScript(`(() => {
        const el = document.querySelector('[data-ps5-nav-focus="1"]') || document.activeElement;
        if (!el || el === document.body) return null;
        const type = (el.type || '').toLowerCase();
        const text = el.isContentEditable || el.tagName === 'TEXTAREA' ||
          (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color', 'hidden'].includes(type));
        if (!text || el.disabled || el.readOnly) return null;
        el.focus();
        const r = el.getBoundingClientRect();
        const label = (el.getAttribute('aria-label') || el.placeholder || (el.labels && el.labels[0] && el.labels[0].textContent) || '').trim();
        return { password: type === 'password', value: el.isContentEditable ? el.textContent : el.value, label: label.slice(0, 60), rect: [r.left, r.top, r.width, r.height] };
      })()`);
    } catch {}
    if (!field || closed) return false;
    const wr = web.getBoundingClientRect();
    const [fx, fy, fw, fh] = field.rect;
    const left = wr.left + fx * zoom;
    const top = wr.top + fy * zoom;
    const anchor = { left, top, width: fw * zoom, height: fh * zoom, right: left + fw * zoom, bottom: top + fh * zoom };
    typing = true;
    try {
      const { textDialog } = await import('./dialogs.js');
      const v = await textDialog({ title: field.label || t('Text'), value: field.password ? '' : field.value || '', secret: field.password, anchor });
      if (v === null || closed || !web.isConnected) return true;
      await web.executeJavaScript(`(() => {
        const el = document.querySelector('[data-ps5-nav-focus="1"]') || document.activeElement;
        if (!el) return;
        el.focus();
        if (el.select) el.select();
        else { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
      })()`);
      web.focus();
      if (v) await web.insertText(v);
      else await web.executeJavaScript(`document.execCommand('delete')`);
    } catch {
    } finally {
      typing = false;
      if (document.activeElement === web) web.blur();
    }
    return true;
  }

  async function activateFocused() {
    if (typing || !web.isConnected) return;
    if (await typeIfField()) return;
    let activated = false;
    try {
      activated = !!(await web.executeJavaScript(`(() => {
        const el = document.querySelector('[data-ps5-nav-focus="1"]') || (document.activeElement && document.activeElement !== document.body ? document.activeElement : null);
        if (!el) return false;
        el.focus();
        el.click();
        return true;
      })()`));
    } catch {}
    if (activated) {
      sfx.select();
      await sleep(160);
      if (!closed) await typeIfField();
    } else {
      sfx.bump();
    }
  }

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
          activateFocused();
          return true;
        case 'up':
        case 'down':
        case 'left':
        case 'right':
          moveFocus(action);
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
    cancelAnimationFrame(scrollRaf);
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

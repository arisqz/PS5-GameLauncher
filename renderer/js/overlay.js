// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The in-game overlay window: the same quick menu as the launcher, drawn in a
// transparent always-on-top window above the game. Navigation targets
// (Home, Library, Settings…) are opened in the launcher window instead.

import { state, on, emit, loadState, api, artUrl } from './state.js';
import { initDualsense } from './dualsense.js';
import { setHandler, setGamepadPolling, externalAction, useGamepadApi, linuxDpad, linuxButton } from './input.js';
import { configureSound, unlockAudio, setSoundPacks, resetAudio, withBuiltinPacks } from './sound.js';
import { topOverlay } from './ui/overlay.js';
import { watchFocusRings } from './ui/focusfx.js';
import { QuickMenu } from './views/quickmenu.js';
import { loadDiscord } from './discord.js';
import { watchDebug } from './state.js';
import { loadFriends } from './steamfriends.js';
import { setLanguage, language } from './i18n.js';
import { toast, guideDownloadPrompt, dismissDownloadPrompt } from './ui/toast.js';
import { openCaptureBar } from './ui/capturebar.js';
import { applyAppearance } from './appearance.js';
import { Ripple, DEGREE, rippleSupported, rippleMask, layer, drawCover } from './ui/ripple.js';

const router = {
  home: (params, from) => api.overlayNavigate({ view: 'home', params, from: from || null }),
  open: (view, params) => api.overlayNavigate({ view, params }),
  openSearch: () => api.overlayNavigate({ view: 'search' }),
};

let packsKey = null;

function applySettings() {
  const s = state.settings;
  document.documentElement.style.setProperty('--ui-scale', String((s.uiScale || 100) / 100));
  document.body.classList.toggle('reduce-motion', !!s.reduceMotion);
  document.documentElement.classList.toggle('font-sst', s.font === 'sst');
  document.documentElement.dataset.badgeStyle = s.platformBadgeStyle === 'accent' ? 'accent' : 'mono';
  applyAppearance();
  configureSound(s);
  const key = s.soundPack || '';
  if (key !== packsKey) {
    packsKey = key;
    api
      .soundPacks()
      .then(withBuiltinPacks)
      .then((list) => setSoundPacks(list, s.soundPack, null, undefined, { overlay: true }))
      .catch(() => {});
  }
  updateClock();
}

function updateClock() {
  const s = state.settings;
  const text = new Date().toLocaleTimeString(language(), { hour: 'numeric', minute: '2-digit', hour12: !s.clock24 });
  document.querySelectorAll('[data-clock]').forEach((el) => {
    el.textContent = text;
    el.style.visibility = s.showClock === false ? 'hidden' : '';
  });
}

async function main() {
  await loadState({ overlay: true });
  watchDebug('overlay');
  const lang = state.settings.language || 'auto';
  setLanguage(lang);
  on('settings', () => (state.settings.language || 'auto') !== lang && location.reload());
  loadDiscord();
  loadFriends();
  applySettings();
  // On Windows, controller input comes from the native helper (the browser only
  // sees gamepads while this window is focused, which a game may not allow).
  if (window.linuxHost) useGamepadApi();
  setGamepadPolling(!!window.linuxHost);

  let clockTimer = 0;
  const startClock = () => {
    updateClock();
    if (!clockTimer) clockTimer = setInterval(updateClock, 5000);
  };
  const stopClock = () => {
    clearInterval(clockTimer);
    clockTimer = 0;
  };

  const quick = new QuickMenu(router, { overlay: true });
  quick.onClosed = () => {
    stopClock();
    if (!quick.ctl) api.overlayClosed();
  };

  on('download-prompt-closed', () => {
    if (!quick.ctl) {
      stopClock();
      api.overlayClosed();
    }
  });

  // The capture menu (Create button) is the other thing this window shows.
  let capture = null;
  let captureTimer;
  const closeCapture = () => {
    if (capture) capture.close();
    else api.overlayClosed();
  };

  setHandler((action, meta) => {
    unlockAudio();
    if (action === 'guide' && !capture) {
      if (guideDownloadPrompt()) return;
      if (quick.ctl) quick.close();
      else api.overlayClosed();
      return;
    }
    const o = topOverlay();
    if (o) o.handle(action, meta);
  });

  // A game which loses its picture on focus change gets its own last
  // usable frame, then game artwork. Never substitute the desktop.
  let backdrop = null;
  let backdropGen = 0;
  const dropBackdrop = () => {
    backdropGen++;
    if (backdrop) backdrop.remove();
    backdrop = null;
  };
  const showBackdrop = async ({ backdrop: src, gameId }) => {
    dropBackdrop();
    const gen = backdropGen;
    const game = state.games.find(g => g.id === gameId);
    let el = document.createElement('div');
    for (const url of [typeof src === 'string' && src, artUrl(game, 'hero'), artUrl(game, 'capsule')]) {
      if (!url) continue;
      const image = new Image();
      image.src = url;
      try { await image.decode(); } catch { continue; }
      el = image;
      break;
    }
    if (gen !== backdropGen) return;
    el.className = 'ov-backdrop';
    backdrop = el;
    document.body.prepend(el);
    api.overlayBackdrop().catch(() => {});
  };

  api.on('overlay:fallback', (info) => {
    if (quick.ctl || capture) showBackdrop(info);
  });
  api.on('overlay:open', (info) => {
    clearTimeout(captureTimer);
    clearTimeout(quick.closedTimer);
    quick.endPrewarm();
    if (info?.gameId) state.activeGame = info.gameId;
    if (info && info.backdrop) showBackdrop(info);
    else dropBackdrop();
    if (info && info.mode === 'capture') {
      if (!capture && !quick.ctl) {
        capture = openCaptureBar({
          capture: info.capture,
          navigate: (nav) => api.overlayNavigate(nav),
          onClosed: () => {
            capture = null;
            // After the closing animation, like the quick menu.
            captureTimer = setTimeout(() => !quick.ctl && !capture && api.overlayClosed(), 280);
          },
        });
      }
      return;
    }
    quick.youtubeRunning = !!info?.youtube;
    if (!quick.ctl && !guideDownloadPrompt()) quick.open();
    startClock();
  });
  api.on('overlay:toast', (n) => toast({ ...n, sound: true }));
  const setPassthrough = (st) => {
    state.passthrough = st || null;
    emit('passthrough');
  };
  api.on('passthrough:state', setPassthrough);
  api.passthroughStatus().then(setPassthrough).catch(() => {});
  initDualsense();
  watchFocusRings();
  on('sleep', (asleep) => asleep && resetAudio());
  // Going to the launcher with the game's picture: it goes under our closing
  // menu (the game as it is, frozen), so the launcher coming up behind this
  // window never shows through. Once it has drawn Home, this window plays the
  // wave back to it (a hole out of the Home button, the launcher behind) and
  // only then goes: there's no hand-over for an old picture to show in.
  // With WebGL2 that wave is the PS5's own ripple (ui/ripple.js), the game's
  // picture rippling away (CustomImageRipple, Normal); what's left of the
  // menu over it goes as the ripple passes. Else a CSS mask over all of it.
  let cover = null;
  let rip = null;
  let from = null;
  let revealing = null;
  let revealEnd = null;
  let coverGen = 0;
  let handoff = null;
  let pendingPicture = null;
  let prepareTimer;
  const discardPrepared = () => {
    clearTimeout(prepareTimer);
    pendingPicture = null;
  };
  api.on('overlay:prepare', (warm) => {
    discardPrepared();
    if (!warm?.frame || cover || capture || (quick.ctl && !quick.prewarming)) return;
    const img = new Image();
    img.src = warm.frame;
    pendingPicture = { token: warm.token, img, ready: img.decode().catch(() => {}) };
    prepareTimer = setTimeout(discardPrepared, 1300);
  });
  const remnants = () => [...document.body.children].filter((el) => el !== cover && el.tagName !== 'SCRIPT');
  const uncover = () => {
    coverGen++;
    handoff = null;
    if (rip) rip.destroy();
    rip = null;
    if (cover) cover.remove();
    cover = null;
    clearTimeout(revealing);
    revealing = null;
    if (revealEnd) {
      document.body.removeEventListener('animationend', revealEnd);
      revealEnd = null;
    }
    document.body.classList.remove('ov-reveal');
    remnants().forEach((el) => {
      el.style.webkitMaskImage = '';
      el.style.maskImage = '';
    });
  };
  api.on('overlay:cover', async (c) => {
    uncover();
    const my = coverGen;
    handoff = c?.handoff;
    const src = c && c.frame;
    from = (c && c.from) || null;
    const staged = c?.direct && c.token != null && pendingPicture?.token === c.token ? pendingPicture : null;
    const img = staged?.img || new Image();
    if (staged) {
      await staged.ready;
    } else if (src) {
      img.src = src;
      await img.decode().catch(() => {});
    }
    if (my !== coverGen) return;
    const direct = !!c?.direct;
    discardPrepared();
    if (direct) {
      // Start fading the game on the first frame. The backing stays opaque
      // until Home has painted, even during a slow fullscreen mode switch.
      cover = document.createElement('div');
      cover.className = 'ov-cover guide-return';
      if (img.naturalWidth) cover.append(img);
      document.body.prepend(cover);
    } else if (!img.naturalWidth) {
      cover = document.createElement('div');
      cover.className = 'ov-cover';
      cover.style.background = '#070b18';
      document.body.prepend(cover);
    } else if (rippleSupported() && !document.body.classList.contains('reduce-motion')) {
      const canvas = document.createElement('canvas');
      canvas.className = 'ov-cover';
      document.body.prepend(canvas);
      try { rip = new Ripple(canvas); } catch {}
      if (rip?.ok) {
        const { width: w, height: h } = canvas;
        const frameCanvas = layer(w, h, (ctx) => drawCover(ctx, img, { x: 0, y: 0, w, h }));
        rip.set(0, frameCanvas);
        frameCanvas.width = frameCanvas.height = 0;
        rip.draw(0);
        cover = canvas;
      } else {
        rip = null;
        canvas.remove();
      }
    }
    if (!cover) {
      img.className = 'ov-cover';
      cover = img;
      document.body.prepend(img);
    }
    // (The same picture: the cover takes over from it.)
    dropBackdrop();
    requestAnimationFrame(() => requestAnimationFrame(() => my === coverGen && api.overlayCovered(handoff)));
  });
  api.on('overlay:reveal', (id) => {
    if (!cover || revealing || (handoff != null && id !== handoff)) return;
    const my = coverGen;
    const left = () => {
      if (my !== coverGen || !revealing) return;
      clearTimeout(revealing);
      revealing = null;
      if (revealEnd) {
        document.body.removeEventListener('animationend', revealEnd);
        revealEnd = null;
      }
      api.overlayLeft(handoff).catch(() => {});
    };
    const b = document.body;
    const p = from || { x: 0.5, y: 0.5 };
    if (cover.classList.contains('guide-return')) {
      revealing = setTimeout(left, 700);
      if (b.classList.contains('reduce-motion')) return left();
      cover.classList.add('reveal');
      cover.addEventListener('animationend', e => {
        if (e.target === cover && e.animationName === 'arriveFade') left();
      });
      return;
    }
    if (rip) {
      revealing = setTimeout(left, 2000);
      const origin = [p.x, p.y];
      const parts = remnants();
      rip
        .play({
          origin,
          degree: DEGREE.normal,
          kind: 'image',
          onFrame: (P) => {
            const mask = rippleMask(origin, P, DEGREE.normal, window.innerWidth, window.innerHeight);
            parts.forEach((el) => {
              el.style.webkitMaskImage = mask;
              el.style.maskImage = mask;
            });
          },
        })
        .then(left);
      return;
    }
    b.style.setProperty('--lx', `${p.x * window.innerWidth}px`);
    b.style.setProperty('--ly', `${p.y * window.innerHeight}px`);
    revealing = setTimeout(left, 1200);
    if (b.classList.contains('reduce-motion')) return left();
    revealEnd = (e) => {
      if (e.target !== b || e.animationName !== 'arriveOut') return;
      left();
    };
    b.addEventListener('animationend', revealEnd);
    b.classList.add('ov-reveal');
  });
  api.on('overlay:open', () => {
    discardPrepared();
    uncover();
  });
  // The window was hidden without the page closing its menu (it opened the
  // launcher, or the game ended): close what is left, quietly.
  api.on('overlay:hidden', () => {
    dismissDownloadPrompt({ quiet: true });
    stopClock();
    discardPrepared();
    uncover();
    dropBackdrop();
    if (capture) capture.close();
    if (quick.ctl) quick.close({ quiet: true });
    // Already hidden by the host. A delayed close would dismiss a newly opened menu.
    clearTimeout(captureTimer);
    clearTimeout(quick.closedTimer);
  });
  api.on('overlay:close', () => {
    if (dismissDownloadPrompt()) return;
    if (capture) closeCapture();
    else if (quick.ctl) quick.close();
    else api.overlayClosed();
  });
  api.on('pad:action', (a) => {
    if (!a) return;
    if (a.dpad !== undefined) return linuxDpad(a);
    if (a.linuxFallback) return linuxButton(a);
    if (typeof a === 'string') externalAction(a);
    else externalAction(a.action, { repeat: !!a.repeat, kind: a.kind, hd: a.hd });
  });

  on('settings', applySettings);
  on('clock', updateClock);
  // The menu once, unseen, while this window is still hidden (see QuickMenu.prewarm).
  if (window.linuxHost) await window.linuxHost.ready();
  else quick.prewarm().catch(() => {});
}

main().catch((err) => console.error(err));

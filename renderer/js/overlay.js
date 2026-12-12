// The in-game overlay window: the same quick menu as the launcher, drawn in a
// transparent always-on-top window above the game. Navigation targets
// (Home, Library, Settings…) are opened in the launcher window instead.

import { state, on, emit, loadState, api } from './state.js';
import { initDualsense } from './dualsense.js';
import { setHandler, setGamepadPolling, externalAction } from './input.js';
import { configureSound, unlockAudio, setSoundPacks, resetAudio, withBuiltinPacks } from './sound.js';
import { topOverlay } from './ui/overlay.js';
import { watchFocusRings } from './ui/focusfx.js';
import { QuickMenu } from './views/quickmenu.js';
import { loadDiscord } from './discord.js';
import { startDebug } from './debug.js';
import { loadFriends } from './steamfriends.js';
import { setLanguage, language } from './i18n.js';
import { toast } from './ui/toast.js';
import { openCaptureBar } from './ui/capturebar.js';
import { applyAppearance } from './appearance.js';
import { applyRenderSettings } from './customRender.js';
import { installEffects, pulseConfirm, syncEffects } from './customEffects.js';
import { Ripple, DEGREE, rippleSupported, rippleMask, layer, drawCover } from './ui/ripple.js';

const router = {
  home: (params, from) => api.overlayNavigate({ view: 'home', params, from: from || null }),
  open: (view, params) => api.overlayNavigate({ view, params }),
  openSearch: () => api.overlayNavigate({ view: 'search' }),
};

let packsKey = null;

function applySettings() {
  const s = state.settings;
  applyRenderSettings(s);
  document.documentElement.style.setProperty('--ui-scale', String((s.uiScale || 100) / 100));
  document.body.classList.toggle('reduce-motion', !!s.reduceMotion || !!s.maxPerformance);
  syncEffects();
  document.documentElement.classList.toggle('font-sst', s.font === 'sst');
  applyAppearance();
  configureSound(s);
  const key = `${s.soundPack || ''}|${s.musicPack || ''}`;
  if (key !== packsKey) {
    packsKey = key;
    api.soundPacks().then(withBuiltinPacks).then((list) => setSoundPacks(list, s.soundPack, null)).catch(() => {});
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
  await loadState();
  const lang = state.settings.language || 'auto';
  await setLanguage(lang);
  // The launcher changed the language: rebuild this window too.
  on('settings', () => (state.settings.language || 'auto') !== lang && location.reload());
  loadDiscord();
  loadFriends();
  applySettings();
  installEffects();
  startDebug('overlay');
  // Controller input comes from the native helper (the browser only sees
  // gamepads while this window is focused, which a game may not allow).
  setGamepadPolling(false);

  const quick = new QuickMenu(router, { overlay: true });
  quick.onClosed = () => {
    if (!quick.ctl) api.overlayClosed();
  };

  // The capture menu (Create button) is the other thing this window shows.
  let capture = null;
  const closeCapture = () => {
    if (capture) capture.close();
    else api.overlayClosed();
  };

  setHandler((action, meta) => {
    unlockAudio();
    if (action === 'guide' && !capture) {
      if (quick.ctl) quick.close();
      else api.overlayClosed();
      return;
    }
    if (action === 'confirm' && !meta?.repeat) pulseConfirm();
    const o = topOverlay();
    if (o) o.handle(action, meta);
  });

  api.on('overlay:open', (info) => {
    if (info && info.mode === 'capture') {
      if (!capture && !quick.ctl) {
        capture = openCaptureBar({
          capture: info.capture,
          navigate: (nav) => api.overlayNavigate(nav),
          onClosed: () => {
            capture = null;
            // After the closing animation, like the quick menu.
            setTimeout(() => !quick.ctl && !capture && api.overlayClosed(), 280);
          },
        });
      }
      return;
    }
    quick.endPrewarm();
    if (!quick.ctl) quick.open();
    updateClock();
  });
  api.on('overlay:toast', (n) => toast({ ...n, sound: true }));
  // Controller passthrough (the quick menu's controller rows show it).
  const setPassthrough = (st) => {
    state.passthrough = st || null;
    emit('passthrough');
  };
  api.on('passthrough:state', setPassthrough);
  api.passthroughStatus().then(setPassthrough).catch(() => {});
  initDualsense();
  // Static CSS focus ring in fast mode; richer rings return after restart.
  if (state.settings.fastQuickMenu === false) watchFocusRings();
  // In-game sleep: close the audio output until the next menu or notification.
  on('sleep', (asleep) => asleep && state.settings.warmOverlay === false && resetAudio());
  if (state.settings.warmOverlay !== false) unlockAudio();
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
  let revealing = null,coverRevision=0;
  const reduced=()=>document.body.classList.contains('reduce-motion')||matchMedia('(prefers-reduced-motion: reduce)').matches;
  const remnants = () => [...document.body.children].filter((el) => el !== cover && el.tagName !== 'SCRIPT');
  const uncover = () => {
    ++coverRevision;
    if (rip) rip.destroy();
    rip = null;
    if (cover) cover.remove();
    cover = null;
    clearTimeout(revealing);
    revealing = null;
    document.body.classList.remove('ov-reveal');
    remnants().forEach((el) => {
      el.style.webkitMaskImage = '';
      el.style.maskImage = '';
    });
  };
  api.on('overlay:cover', async (c) => {
    uncover();
    const src = c && c.frame;
    from = (c && c.from) || null;
    const rev=coverRevision;
    const covered=()=>{if(rev===coverRevision)api.overlayCovered().catch(()=>{});};
    if(!src||reduced()){covered();return;}
    const img=new Image();
    img.src=src;
    // Do not let a stale screenshot appear over a newer transition or a
    // closed overlay. A late decode does not block the native handoff.
    let timer;
    const ready=await Promise.race([img.decode().then(()=>true,()=>false),new Promise(r=>{timer=setTimeout(()=>r(false),150);})]);
    clearTimeout(timer);
    if(rev!==coverRevision)return;
    if(!ready){covered();return;}
    if(state.settings.performanceMode==='quality'&&rippleSupported()){
      const canvas = document.createElement('canvas');
      canvas.className = 'ov-cover';
      document.body.prepend(canvas);
      try {
        rip = new Ripple(canvas);
      } catch {}
      if (rip && rip.ok) {
        const w = canvas.width;
        const h = canvas.height;
        rip.set(0, layer(w, h, (ctx) => drawCover(ctx, img, { x: 0, y: 0, w, h })));
        rip.set(1, null);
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
    let sent=false,fallback=0;
    const done=()=>{if(sent)return;sent=true;clearTimeout(fallback);covered();};
    fallback=setTimeout(done,70);
    requestAnimationFrame(()=>requestAnimationFrame(done));
  });
  api.on('overlay:reveal', () => {
    const rev=++coverRevision;
    clearTimeout(revealing);
    const left = () => {
      if (rev!==coverRevision||!revealing) return;
      clearTimeout(revealing);
      revealing = null;
      api.overlayLeft().catch(() => {});
    };
    if(!cover||reduced()){revealing=setTimeout(left,0);return;}
    // Balanced uses a single already-decoded frame and opacity, not an
    // animated full-screen mask on multiple WebView layers.
    if(state.settings.performanceMode!=='quality'){
      revealing=setTimeout(left,360);
      const motion=cover.animate?.([{opacity:1},{opacity:0}],{duration:265,easing:'cubic-bezier(.21,.76,.27,1)',fill:'forwards'});
      motion?.finished.then(left,()=>{});
      return;
    }
    const b = document.body;
    const p = from || { x: 0.5, y: 0.5 };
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
    b.addEventListener('animationend', function end(e) {
      if (e.target !== b || e.animationName !== 'arriveOut') return;
      b.removeEventListener('animationend', end);
      left();
    });
    b.classList.add('ov-reveal');
  });
  api.on('overlay:open', uncover);
  // The window was hidden without the page closing its menu (it opened the
  // launcher, or the game ended): close what is left, quietly.
  api.on('overlay:hidden', () => {
    uncover();
    if (capture) capture.close();
    if (quick.ctl) quick.close({ quiet: true });
  });
  api.on('overlay:close', () => {
    if (capture) closeCapture();
    else if (quick.ctl) quick.close();
    else api.overlayClosed();
  });
  api.on('pad:action', (a) => {
    if (!a) return;
    if (typeof a === 'string') externalAction(a);
    else externalAction(a.action, { repeat: !!a.repeat, kind: a.kind });
  });

  on('settings', applySettings);
  on('clock', updateClock);
  setInterval(updateClock, 5000);
  // The menu once, unseen, while this window is still hidden (see QuickMenu.prewarm).
  quick.prewarm().catch(() => {});
}

main().catch((err) => console.error(err));

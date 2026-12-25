(() => {
  'use strict';

  const REPO = 'arisqz/PS5-GameLauncher';
  const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
  const FALLBACK_VERSION = '2.0.5';

  /* -----------------------------------------------------------------------
   * 1. Live GitHub Releases Hydration (All downloads strictly through GitHub)
   * --------------------------------------------------------------------- */
  function formatMB(bytes) {
    if (!bytes || !Number.isFinite(bytes)) return '';
    return `${(bytes / 1048576).toFixed(1)} MB`;
  }

  function formatDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  async function hydrateGitHubRelease() {
    const setupFallback = `https://github.com/${REPO}/releases/download/v${FALLBACK_VERSION}/PS5-Game-Launcher-Setup-${FALLBACK_VERSION}.exe`;
    const zipFallback = `https://github.com/${REPO}/releases/download/v${FALLBACK_VERSION}/PS5-Game-Launcher-${FALLBACK_VERSION}-win-x64.zip`;

    const els = {
      navVer: document.getElementById('nav-version'),
      navDl: document.getElementById('nav-download'),
      heroSetup: document.getElementById('hero-setup-btn'),
      heroSetupMeta: document.getElementById('hero-setup-meta'),
      heroZip: document.getElementById('hero-zip-btn'),
      heroDate: document.getElementById('hero-release-date'),
      dlTag: document.getElementById('dl-version-tag'),
      dlDate: document.getElementById('dl-release-date'),
      dlSetupCard: document.getElementById('dl-setup-card'),
      dlSetupFile: document.getElementById('dl-setup-file'),
      dlSetupSize: document.getElementById('dl-setup-size'),
      dlZipCard: document.getElementById('dl-zip-card'),
      dlZipFile: document.getElementById('dl-zip-file'),
      dlZipSize: document.getElementById('dl-zip-size'),
    };

    const renderTotalDownloads = (total) => {
      if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return;
      const formatted = total.toLocaleString();
      document.querySelectorAll('[data-download-count]').forEach((el) => {
        const mode = el.getAttribute('data-download-count');
        el.textContent = mode === 'full' ? `${formatted} total downloads` : `${formatted} downloads`;
        el.hidden = false;
      });
      document.querySelectorAll('[data-download-sep]').forEach((sep) => {
        sep.hidden = false;
      });
    };

    const applyRelease = (rel, totalDownloads) => {
      const tag = rel.tag_name || `v${FALLBACK_VERSION}`;
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const setupAsset = assets.find((a) => /Setup-.*\.exe$/i.test(a.name)) || assets.find((a) => /\.exe$/i.test(a.name));
      const zipAsset = assets.find((a) => /\.zip$/i.test(a.name));

      const setupUrl = setupAsset ? setupAsset.browser_download_url : (rel.html_url || RELEASES_PAGE);
      const zipUrl = zipAsset ? zipAsset.browser_download_url : (rel.html_url || RELEASES_PAGE);
      const dateStr = formatDate(rel.published_at);

      if (els.navVer) els.navVer.textContent = tag;
      if (els.dlTag) els.dlTag.textContent = tag;
      if (dateStr) {
        if (els.heroDate) els.heroDate.textContent = `${tag} · ${dateStr}`;
        if (els.dlDate) els.dlDate.textContent = `Published ${dateStr}`;
      }

      if (els.navDl) els.navDl.href = setupUrl;
      if (els.heroSetup) els.heroSetup.href = setupUrl;
      if (els.dlSetupCard) els.dlSetupCard.href = setupUrl;
      if (els.heroZip) els.heroZip.href = zipUrl;
      if (els.dlZipCard) els.dlZipCard.href = zipUrl;

      if (setupAsset) {
        const size = formatMB(setupAsset.size);
        if (els.heroSetupMeta && size) els.heroSetupMeta.textContent = `${tag} · ${size}`;
        if (els.dlSetupFile) els.dlSetupFile.textContent = setupAsset.name;
        if (els.dlSetupSize && size) els.dlSetupSize.textContent = `${size} · GitHub`;
      }
      if (zipAsset) {
        const size = formatMB(zipAsset.size);
        if (els.dlZipFile) els.dlZipFile.textContent = zipAsset.name;
        if (els.dlZipSize && size) els.dlZipSize.textContent = `${size} · GitHub`;
      }
      renderTotalDownloads(totalDownloads);
    };

    try {
      const cached = JSON.parse(sessionStorage.getItem('ps5gl_releases') || 'null');
      if (cached && cached.latest && Date.now() - cached.at < 600000) {
        applyRelease(cached.latest, cached.totalDownloads);
        return;
      }
    } catch {}

    try {
      const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=100`, {
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const releases = await res.json();
      if (!Array.isArray(releases) || !releases.length) throw new Error('No releases');

      const latest = releases.find((r) => !r.draft && !r.prerelease) || releases[0];
      let totalDownloads = 0;
      for (const r of releases) {
        if (r.draft || !Array.isArray(r.assets)) continue;
        for (const a of r.assets) {
          if (/\.(exe|zip|msi|7z)$/i.test(a.name || '') && typeof a.download_count === 'number') {
            totalDownloads += a.download_count;
          }
        }
      }

      applyRelease(latest, totalDownloads);
      try {
        sessionStorage.setItem('ps5gl_releases', JSON.stringify({ latest, totalDownloads, at: Date.now() }));
      } catch {}
    } catch {
      // Static fallback straight to GitHub Releases
      if (els.navDl) els.navDl.href = RELEASES_PAGE;
      if (els.heroSetup) els.heroSetup.href = setupFallback;
      if (els.heroZip) els.heroZip.href = zipFallback;
      if (els.dlSetupCard) els.dlSetupCard.href = setupFallback;
      if (els.dlZipCard) els.dlZipCard.href = zipFallback;
    }
  }

  async function hydrateGitHubStars() {
    const badges = Array.from(document.querySelectorAll('[data-star-count]'));
    if (!badges.length) return;
    const render = (count) => {
      if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return;
      const text = count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
      badges.forEach((b) => {
        b.textContent = text;
        b.hidden = false;
      });
    };
    try {
      const cached = JSON.parse(sessionStorage.getItem('ps5gl_stars') || 'null');
      if (cached && Date.now() - cached.at < 600000) {
        render(cached.count);
        return;
      }
    } catch {}
    try {
      const res = await fetch(`https://api.github.com/repos/${REPO}`, {
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (typeof data.stargazers_count === 'number') {
        render(data.stargazers_count);
        try {
          sessionStorage.setItem('ps5gl_stars', JSON.stringify({ count: data.stargazers_count, at: Date.now() }));
        } catch {}
      }
    } catch {}
  }

  function initDownloadThanks() {
    const bar = document.getElementById('dl-thanks-bar');
    const closeBtn = document.getElementById('dl-thanks-close');
    const starBtn = document.getElementById('dl-thanks-star');
    if (!bar) return;

    let hideTimer = 0;
    const hide = () => {
      clearTimeout(hideTimer);
      bar.classList.remove('is-open');
      setTimeout(() => {
        if (!bar.classList.contains('is-open')) bar.hidden = true;
      }, 320);
    };

    const show = () => {
      clearTimeout(hideTimer);
      bar.hidden = false;
      requestAnimationFrame(() => bar.classList.add('is-open'));
      hideTimer = setTimeout(hide, 24000);
    };

    ['nav-download', 'hero-setup-btn', 'hero-zip-btn', 'dl-setup-card', 'dl-zip-card'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', show);
    });
    if (closeBtn) closeBtn.addEventListener('click', hide);
    if (starBtn) starBtn.addEventListener('click', () => setTimeout(hide, 500));
  }

  /* -----------------------------------------------------------------------
   * 2. Hero Real Footage Player + Interactive Chapters
   * --------------------------------------------------------------------- */
  function initVideoPlayer() {
    const video = document.getElementById('hero-video');
    const toggleBtn = document.getElementById('video-toggle');
    const iconPause = document.getElementById('icon-pause');
    const iconPlay = document.getElementById('icon-play');
    const fsBtn = document.getElementById('video-fs');
    const progress = document.getElementById('video-progress');
    const chapters = Array.from(document.querySelectorAll('.chapter-btn'));
    if (!video) return;

    const syncPlayIcon = () => {
      const paused = video.paused;
      if (iconPause) iconPause.hidden = paused;
      if (iconPlay) iconPlay.hidden = !paused;
      if (toggleBtn) toggleBtn.setAttribute('aria-label', paused ? 'Play footage' : 'Pause footage');
    };

    const chipText = document.getElementById('video-chip-text');
    video.addEventListener('loadedmetadata', () => {
      if (!chipText) return;
      const isAv1 = (video.currentSrc || '').includes('-av1.');
      chipText.textContent = isAv1 ? 'Real capture · 1440p60 AV1' : 'Real capture · 1440p60';
    });

    const togglePlay = () => {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    };

    video.addEventListener('click', togglePlay);
    if (toggleBtn) toggleBtn.addEventListener('click', togglePlay);
    video.addEventListener('play', syncPlayIcon);
    video.addEventListener('pause', syncPlayIcon);

    if (fsBtn) {
      fsBtn.addEventListener('click', () => {
        if (video.requestFullscreen) video.requestFullscreen().catch(() => {});
      });
    }

    chapters.forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = parseFloat(btn.dataset.time || '0');
        video.currentTime = t;
        video.play().catch(() => {});
        chapters.forEach((c) => c.classList.toggle('is-active', c === btn));
      });
    });

    video.addEventListener('timeupdate', () => {
      if (video.duration && progress) {
        progress.style.width = `${Math.min(100, (video.currentTime / video.duration) * 100)}%`;
      }
      const cur = video.currentTime;
      for (const btn of chapters) {
        const start = parseFloat(btn.dataset.time || '0');
        const end = parseFloat(btn.dataset.end || '99');
        btn.classList.toggle('is-active', cur >= start - 0.25 && cur < end);
      }
    });

    // Respect reduced motion: pause autoplay if user prefers reduced motion
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      video.pause();
      syncPlayIcon();
    }
  }

  /* -----------------------------------------------------------------------
   * 3. Interactive Console Screen Explorer + Live Web Gamepad API
   * --------------------------------------------------------------------- */
  const SCREENS = [
    {
      id: 'home',
      short: 'Home',
      title: 'Home Carousel',
      desc: 'Your active game enlarges with a travelling PS5 focus glint, full-bleed hero art crossfade, game logo, Play / Continue, and playtime.',
      src: 'media/screens/home.jpg',
      alt: 'PS5 Game Launcher Home screen showing Horizon Forbidden West full-bleed artwork and top game carousel',
      hotspots: [
        { x: 14, y: 20, cls: 'flip-down align-left', title: 'Travelling Focus Ring', body: 'Light glides continuously around the selected tile with a subtle specular sweep after settling.' },
        { x: 18, y: 79, cls: 'align-left', title: 'Play / Continue', body: 'Starts games directly or silently via their store. While a game runs, Play becomes Continue to bring it back cleanly.' },
        { x: 89, y: 79, cls: 'align-right', title: 'Live Playtime Tracking', body: 'Tracks sessions across Steam, Epic, Xbox, Ubisoft, shortcuts, and all 9 emulators automatically.' },
      ],
    },
    {
      id: 'welcome',
      short: 'Welcome',
      title: 'Welcome Back & Cold Boot',
      desc: 'Drifting golden particles, warm spotlight, and multi-user profiles. Selecting a profile triggers the staggered PS5 Home build-in animation.',
      src: 'media/screens/welcome.jpg',
      alt: 'Welcome Back user selection screen with drifting golden particles and warm upper-left spotlight',
      hotspots: [
        { x: 50, y: 50, cls: '', title: 'Multi-User Profiles', body: 'Create local profiles with custom avatars and accent colors, or disable the welcome screen in Settings › System.' },
        { x: 50, y: 92, cls: '', title: 'Console Power Menu', body: 'Sleep, Restart, Shut Down, or Exit Launcher with the PS5 log-out sound directly from your controller.' },
      ],
    },
    {
      id: 'trophies',
      short: 'Trophies',
      title: 'Game Hub & Trophies',
      desc: 'Press Down on any game to slide into its Game Hub with PS5-style Trophy progress, unlocked achievement badges, playtime, and screenshots.',
      src: 'media/screens/trophies.jpg',
      alt: 'Apex Legends Game Hub showing 75 percent trophy progress, 9 of 12 earned achievements, and playtime',
      hotspots: [
        { x: 78, y: 63, cls: 'align-right', title: 'Unified Trophy Box', body: 'Shows Steam achievements, offline RPCS3 & shadPS4 trophies, and RetroAchievements (DuckStation, PCSX2, Dolphin) as PS5 trophies.' },
        { x: 46, y: 88, cls: '', title: 'Full Trophy List & Pop-Ups', body: 'Sort by Recently Unlocked or Rarest First, keep hidden trophies masked, and receive PS5 trophy pop-ups in-game.' },
      ],
    },
    {
      id: 'quick-menu',
      short: 'Quick Menu',
      title: 'Control Center & In-Game Overlay',
      desc: 'Tap the PS / Guide button (or F1) anywhere to open Spotify / media playback, recent games, Discord party, notifications, and Windows hardware toggles.',
      src: 'media/screens/quick-menu.jpg',
      alt: 'Quick Menu overlay showing Spotify playback card, recent games, notifications, and bottom system bar',
      hotspots: [
        { x: 16, y: 56, cls: 'align-left', title: 'System-Wide Media Control', body: 'Reads live Windows media sessions (Spotify, YouTube, browser audio) with cover art, seek bar, and playback buttons.' },
        { x: 50, y: 93, cls: '', title: 'Windows Hardware Controls', body: 'Volume, default audio output switcher, DDC/CI monitor brightness, Night Light, Bluetooth pairing, and Discord Party.' },
      ],
    },
    {
      id: 'library',
      short: 'Library',
      title: 'Unified Game Library',
      desc: 'Every installed and owned title across Steam, Epic, Xbox, Ubisoft, shortcuts, and emulators — with Favorites, Media, Hidden tabs, and instant filtering.',
      src: 'media/screens/library.jpg',
      alt: 'Game Library grid displaying PC and emulated games with collection, favorites, media, and hidden tabs',
      hotspots: [
        { x: 17, y: 40, cls: 'align-left', title: 'Automatic Artwork & Store Badges', body: 'Pulls heroes, logos, and box art from Steam CDN with optional SteamGridDB integration for non-Steam and emulated games.' },
        { x: 30, y: 15, cls: 'flip-down', title: 'Collection & Media Tabs', body: 'Organize favorites, browse your captured screenshots and gameplay recordings under Media, or hide unwanted tools.' },
      ],
    },
    {
      id: 'hub',
      short: 'Game Page',
      title: 'Activity, About & Captures',
      desc: 'Every title gets a full-screen console hub showing total playtime, launch count, game description, screenshots, and quick options.',
      src: 'media/screens/hub.jpg',
      alt: 'Horizon Forbidden West Game Hub showing Your Activity, About, and Screenshots cards',
      hotspots: [
        { x: 22, y: 86, cls: 'align-left', title: 'Your Activity', body: 'Tracks playtime, last played date, and launch count locally in %APPDATA%\\PS5 Game Launcher.' },
        { x: 75, y: 86, cls: 'align-right', title: 'In-Game Captures', body: 'Press Create on DualSense or Share on Xbox / GameSir in-game to take screenshots or save gameplay replays.' },
      ],
    },
    {
      id: 'settings',
      short: 'Settings',
      title: 'PS5-Style System Settings',
      desc: 'Two-pane settings with a built-in User Guide, 30th Anniversary themes, sound packs, DualSense haptics, emulator paths, and one-click Software Update.',
      src: 'media/screens/settings.jpg',
      alt: 'PS5-style Settings list showing Users and Accounts, System, Storage, Sound, Screen and Video, Accessories, Bluetooth, and Library',
      hotspots: [
        { x: 46, y: 46, cls: '', title: 'Sound & 30th Anniversary Packs', body: 'Browse Steam Deck audio packs from deckthemes.com directly inside Settings or switch between PS1–PS5 sound themes.' },
        { x: 46, y: 64, cls: '', title: 'Accessories & Passthrough', body: 'Configure DualSense haptics intensity, Discord Mute LED sync, and optional HidHide + VIIPER controller passthrough.' },
      ],
    },
  ];

  const GLYPHS = {
    dualsense: { dpad: 'D-Pad', guide: 'PS', confirm: '✕' },
    xbox: { dpad: 'D-Pad', guide: 'Xbox', confirm: 'A' },
    keyboard: { dpad: '← →', guide: 'F1', confirm: 'Enter' },
  };

  function initExplorer() {
    const deck = document.getElementById('console-deck');
    const imgA = document.getElementById('deck-img-a');
    const imgB = document.getElementById('deck-img-b');
    const qmLayer = document.getElementById('deck-qm-layer');
    const hotspotsEl = document.getElementById('deck-hotspots');
    const titleEl = document.getElementById('deck-title');
    const descEl = document.getElementById('deck-desc');
    const counterEl = document.getElementById('deck-counter');
    const railEl = document.getElementById('deck-rail');
    const prevBtn = document.getElementById('deck-prev');
    const nextBtn = document.getElementById('deck-next');
    const toggleQmBtn = document.getElementById('toggle-qm-btn');
    const cycleHotspotBtn = document.getElementById('cycle-hotspot-btn');
    if (!deck || !railEl) return;

    let current = 0;
    let activeImg = 0;
    let qmOpen = false;
    let openHotspotIdx = -1;

    // Build rail tiles
    SCREENS.forEach((s, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rail-tile' + (idx === 0 ? ' is-active' : '');
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
      btn.innerHTML = `<img src="${s.src}" alt="" loading="lazy" /><span class="rail-tile-name">${s.short}</span>`;
      btn.addEventListener('click', () => selectScreen(idx));
      railEl.appendChild(btn);
    });

    const railTiles = Array.from(railEl.querySelectorAll('.rail-tile'));

    function renderHotspots(screen) {
      hotspotsEl.innerHTML = '';
      openHotspotIdx = -1;
      (screen.hotspots || []).forEach((h, idx) => {
        const wrap = document.createElement('div');
        wrap.className = `hotspot ${h.cls || ''}`.trim();
        wrap.style.left = `${h.x}%`;
        wrap.style.top = `${h.y}%`;

        const pin = document.createElement('button');
        pin.type = 'button';
        pin.className = 'hotspot-pin';
        pin.setAttribute('aria-label', `Inspect ${h.title}`);
        pin.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleHotspot(idx);
        });

        const card = document.createElement('div');
        card.className = 'hotspot-card';
        card.innerHTML = `<strong>${h.title}</strong><span>${h.body}</span>`;

        wrap.appendChild(pin);
        wrap.appendChild(card);
        hotspotsEl.appendChild(wrap);
      });
    }

    function toggleHotspot(idx) {
      const nodes = Array.from(hotspotsEl.querySelectorAll('.hotspot'));
      if (!nodes.length) return;
      openHotspotIdx = openHotspotIdx === idx ? -1 : idx;
      nodes.forEach((n, i) => n.classList.toggle('is-open', i === openHotspotIdx));
    }

    function cycleHotspot() {
      const nodes = Array.from(hotspotsEl.querySelectorAll('.hotspot'));
      if (!nodes.length) return;
      openHotspotIdx = (openHotspotIdx + 1) % nodes.length;
      nodes.forEach((n, i) => n.classList.toggle('is-open', i === openHotspotIdx));
    }

    function setQuickMenu(open) {
      qmOpen = open;
      qmLayer.classList.toggle('is-open', qmOpen);
      qmLayer.setAttribute('aria-hidden', qmOpen ? 'false' : 'true');
      if (qmOpen) {
        titleEl.textContent = 'In-Game Quick Menu Overlay';
        descEl.textContent = 'Press F1 / PS / Xbox again to dismiss. Overlays any running game without injecting into its process.';
      } else {
        const s = SCREENS[current];
        titleEl.textContent = s.title;
        descEl.textContent = s.desc;
      }
    }

    function selectScreen(idx) {
      const next = (idx + SCREENS.length) % SCREENS.length;
      if (qmOpen) setQuickMenu(false);
      current = next;
      const s = SCREENS[current];

      // Crossfade images smoothly
      const incoming = activeImg === 0 ? imgB : imgA;
      const outgoing = activeImg === 0 ? imgA : imgB;
      incoming.src = s.src;
      incoming.alt = s.alt;
      incoming.removeAttribute('aria-hidden');
      outgoing.setAttribute('aria-hidden', 'true');
      incoming.classList.add('is-visible');
      outgoing.classList.remove('is-visible');
      activeImg = activeImg === 0 ? 1 : 0;

      titleEl.textContent = s.title;
      descEl.textContent = s.desc;
      counterEl.textContent = `${current + 1} / ${SCREENS.length}`;

      railTiles.forEach((t, i) => {
        t.classList.toggle('is-active', i === current);
        t.setAttribute('aria-selected', i === current ? 'true' : 'false');
      });

      renderHotspots(s);
    }

    prevBtn.addEventListener('click', () => selectScreen(current - 1));
    nextBtn.addEventListener('click', () => selectScreen(current + 1));
    toggleQmBtn.addEventListener('click', () => setQuickMenu(!qmOpen));
    cycleHotspotBtn.addEventListener('click', cycleHotspot);

    // Click empty area on screen closes open hotspot or Quick Menu
    deck.querySelector('.deck-screen-wrap').addEventListener('click', (e) => {
      if (e.target.closest('.hotspot') || e.target.closest('.deck-caption-bar')) return;
      if (qmOpen) setQuickMenu(false);
      else if (openHotspotIdx !== -1) toggleHotspot(openHotspotIdx);
    });

    // Keyboard navigation when explorer is in view or focused
    window.addEventListener('keydown', (e) => {
      if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      if (e.key === 'F1') {
        e.preventDefault();
        setQuickMenu(!qmOpen);
        return;
      }
      const rect = deck.getBoundingClientRect();
      const inView = rect.top < window.innerHeight * 0.85 && rect.bottom > window.innerHeight * 0.15;
      if (!inView && document.activeElement !== deck) return;

      if (e.key === 'ArrowRight') { e.preventDefault(); selectScreen(current + 1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); selectScreen(current - 1); }
      else if (e.key === 'Escape' && qmOpen) { e.preventDefault(); setQuickMenu(false); }
      else if (e.key === 'Enter' && document.activeElement === deck) { e.preventDefault(); cycleHotspot(); }
    });

    // Glyph switcher (DualSense / Xbox / Keyboard)
    const glyphBtns = Array.from(document.querySelectorAll('[data-set-glyphs]'));
    function setGlyphMode(mode) {
      document.documentElement.dataset.glyphs = mode;
      glyphBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.setGlyphs === mode));
      const map = GLYPHS[mode] || GLYPHS.dualsense;
      document.querySelectorAll('[data-glyph]').forEach((el) => {
        const key = el.dataset.glyph;
        if (map[key]) el.textContent = map[key];
      });
    }
    glyphBtns.forEach((b) => b.addEventListener('click', () => setGlyphMode(b.dataset.setGlyphs)));

    // 30th Anniversary Theme Switcher
    const swatches = Array.from(document.querySelectorAll('[data-set-theme]'));
    swatches.forEach((sw) => {
      sw.addEventListener('click', () => {
        document.documentElement.dataset.theme = sw.dataset.setTheme;
        swatches.forEach((s) => s.classList.toggle('is-active', s === sw));
      });
    });

    // Live Web Gamepad API support so plugged-in DualSense/Xbox controllers drive the website!
    const statusBox = document.getElementById('gamepad-status');
    const statusLabel = document.getElementById('gamepad-label');
    let prevButtons = {};
    let lastStickMove = 0;

    function detectPadType(id) {
      const low = (id || '').toLowerCase();
      if (low.includes('dualsense') || low.includes('dualshock') || low.includes('054c') || low.includes('wireless controller')) return 'dualsense';
      return 'xbox';
    }

    function updatePadStatus() {
      const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()).filter(Boolean) : [];
      if (pads.length > 0) {
        const pad = pads[0];
        const kind = detectPadType(pad.id);
        setGlyphMode(kind);
        if (statusBox) statusBox.classList.add('is-connected');
        if (statusLabel) statusLabel.textContent = kind === 'dualsense' ? 'DualSense connected · Use D-Pad' : 'Controller connected · Use D-Pad';
      } else {
        if (statusBox) statusBox.classList.remove('is-connected');
        if (statusLabel) statusLabel.textContent = 'No controller connected';
      }
    }

    window.addEventListener('gamepadconnected', updatePadStatus);
    window.addEventListener('gamepaddisconnected', updatePadStatus);

    function pollGamepads() {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      const pad = pads && Array.from(pads).find(Boolean);
      if (pad) {
        const now = performance.now();
        const pressed = (i) => Boolean(pad.buttons[i] && pad.buttons[i].pressed);
        const edge = (i) => {
          const p = pressed(i);
          const was = Boolean(prevButtons[i]);
          prevButtons[i] = p;
          return p && !was;
        };

        // D-pad Left (14) / Right (15) or L1 (4) / R1 (5)
        if (edge(14) || edge(4)) selectScreen(current - 1);
        if (edge(15) || edge(5)) selectScreen(current + 1);
        // Cross/A (0) cycles detail pin
        if (edge(0)) cycleHotspot();
        // Circle/B (1) closes Quick Menu or hotspot
        if (edge(1)) { if (qmOpen) setQuickMenu(false); else if (openHotspotIdx !== -1) toggleHotspot(openHotspotIdx); }
        // Guide (16) or Triangle/Y (3) toggles Quick Menu
        if (edge(16) || edge(3)) setQuickMenu(!qmOpen);

        // Left stick horizontal flick
        const ax = pad.axes[0] || 0;
        if (Math.abs(ax) > 0.65 && now - lastStickMove > 340) {
          lastStickMove = now;
          selectScreen(ax > 0 ? current + 1 : current - 1);
        }
      }
      requestAnimationFrame(pollGamepads);
    }

    renderHotspots(SCREENS[0]);
    setGlyphMode('dualsense');
    requestAnimationFrame(pollGamepads);
  }

  /* -----------------------------------------------------------------------
   * 4. Interactive Storefront & Emulator Launch Matrix
   * --------------------------------------------------------------------- */
  const PLATFORMS = {
    stores: [
      {
        name: 'Steam',
        tag: 'Silent Launch + Trophies + Store',
        body: 'Reads libraryfolders.vdf, appmanifest files, and local playtime automatically. Launches via steam.exe -silent -applaunch so Steam stays out of sight in the tray. Includes a full PlayStation Store-style Steam Store browser.',
        specs: [
          ['Discovery', 'Automatic from Windows registry & VDF manifests'],
          ['Trophies', 'Full Steam Achievements as PS5 trophies + live pop-ups'],
          ['Artwork', 'Official heroes, logos & box art from Steam CDN'],
        ],
      },
      {
        name: 'Epic Games',
        tag: 'Full Owned Library + Live Downloads',
        body: 'Shows both installed and uninstalled Epic games you own without signing in. Live installs and updates appear in Downloads, on the game tile, and in the Quick Menu with speed and time remaining.',
        specs: [
          ['Discovery', 'Reads Epic Games Launcher manifests automatically'],
          ['Launch', 'Silent Epic launch or optional direct offline launch'],
          ['Downloads', 'Live progress bar, transfer speed & ETA'],
        ],
      },
      {
        name: 'Xbox / Game Pass',
        tag: 'Direct UWP Activation',
        body: 'Finds installed PC Game Pass and Microsoft Store titles via Windows package APIs and launches the game package directly — skipping the Xbox desktop app completely.',
        specs: [
          ['Discovery', 'Windows AppX / MicrosoftGame.config packages'],
          ['Launch', 'Direct Windows AUMID activation (no Xbox app pop-up)'],
          ['Artwork', 'Matched via Steam CDN or optional SteamGridDB key'],
        ],
      },
      {
        name: 'Ubisoft Connect',
        tag: 'Registry Auto-Scan',
        body: 'Detects installed Ubisoft Connect titles from the Windows registry and integrates them into your main carousel with unified artwork, playtime tracking, and the in-game overlay.',
        specs: [
          ['Discovery', 'Ubisoft Connect Windows registry install list'],
          ['Launch', 'Launches cleanly via Ubisoft Connect or direct exe'],
          ['Overlay', 'Zero-injection overlay compatible with anti-cheat'],
        ],
      },
      {
        name: 'GOG Galaxy',
        tag: 'DRM-Free + Registry Auto-Scan',
        body: 'Automatically scans installed GOG Galaxy titles from the Windows registry (filtering out DLC entries) and launches via GOG Galaxy or straight from the DRM-free executable.',
        specs: [
          ['Discovery', 'Automatic from GOG.com Windows registry entries'],
          ['Launch', 'GOG Galaxy client or direct DRM-free executable'],
          ['Artwork', 'Unified high-res heroes, logos & playtime tracking'],
        ],
      },
      {
        name: 'Shortcut Folders',
        tag: 'Drag & Drop Any Game',
        body: 'Point Settings › Library at any folder (or drag and drop shortcuts/exes onto the window). Picks up .lnk, .url, .exe, .bat, and .cmd files, or scans install folders for the main game executable.',
        specs: [
          ['Formats', '.lnk, .url, .exe, .bat, .cmd & install folders'],
          ['Artwork', 'Auto-matched by title + custom image override'],
          ['Launch', 'Direct execution with full playtime tracking'],
        ],
      },
    ],
    emus: [
      {
        name: 'RPCS3',
        tag: 'PS3 · Offline Trophies',
        body: 'Scans your RPCS3 PlayStation 3 library and reads local TROPCONF.SFM and TROPUSR.DAT files directly from RPCS3’s home directory — no internet account required for real PS3 trophies.',
        specs: [
          ['System', 'PlayStation 3'],
          ['Trophies', 'Native local offline PS3 trophy progress & unlock dates'],
          ['Controllers', 'Auto-configures controller slots for Couch Play'],
        ],
      },
      {
        name: 'shadPS4',
        tag: 'PS4 · Offline Trophies',
        body: 'Integrates PlayStation 4 titles from shadPS4 and parses local trophy XML files directly from the emulator’s user trophy directory into the launcher’s PS5 Trophy viewer.',
        specs: [
          ['System', 'PlayStation 4'],
          ['Trophies', 'Native local offline PS4 trophy progress & icons'],
          ['Launch', 'Direct full-screen launch with automatic window handoff'],
        ],
      },
      {
        name: 'PCSX2',
        tag: 'PS2 · RetroAchievements',
        body: 'Imports your PlayStation 2 ISO/CHD library with auto-detected RetroAchievements username from PCSX2.ini so your PS2 achievements appear right alongside PC trophies.',
        specs: [
          ['System', 'PlayStation 2'],
          ['Trophies', 'RetroAchievements API (username auto-detected, DPAPI-sealed key)'],
          ['Artwork', 'High-res box art & backgrounds via SteamGridDB'],
        ],
      },
      {
        name: 'DuckStation',
        tag: 'PS1 · RetroAchievements',
        body: 'Brings PlayStation 1 classics into the PS5 carousel with full RetroAchievements integration and automatic username detection from DuckStation’s settings.ini.',
        specs: [
          ['System', 'PlayStation 1'],
          ['Trophies', 'RetroAchievements API with Hardcore & Softcore support'],
          ['Controllers', 'Automatic pad configuration & pause-on-overlay'],
        ],
      },
      {
        name: 'Dolphin',
        tag: 'GameCube & Wii · RetroAchievements',
        body: 'Scans GameCube and Wii ROMs, auto-configures connected GameCube/Wii controllers, and syncs GameCube RetroAchievements via Dolphin’s RetroAchievements.ini.',
        specs: [
          ['System', 'Nintendo GameCube & Wii'],
          ['Trophies', 'RetroAchievements API for GameCube titles'],
          ['Controllers', 'Automatic Dolphin pad mapping'],
        ],
      },
      {
        name: 'Eden / Switch',
        tag: 'Nintendo Switch',
        body: 'Integrates Nintendo Switch titles seamlessly into the PS5 carousel with multi-player controller slot syncing and clean full-screen launching.',
        specs: [
          ['System', 'Nintendo Switch'],
          ['Launch', 'Direct full-screen launch & clean exit return'],
          ['Controllers', 'Syncs active players automatically'],
        ],
      },
      {
        name: 'Cemu',
        tag: 'Wii U',
        body: 'Imports your Wii U library from Cemu with official high-res artwork, full-screen launch, playtime tracking, and the PS5 in-game Quick Menu overlay.',
        specs: [
          ['System', 'Nintendo Wii U'],
          ['Launch', 'Direct full-screen launch'],
          ['Artwork', 'Matched automatically via SteamGridDB / Steam'],
        ],
      },
      {
        name: 'Xenia',
        tag: 'Xbox 360',
        body: 'Launches Xbox 360 titles through Xenia directly from your home carousel with unified artwork, playtime tracking, and controller-first navigation.',
        specs: [
          ['System', 'Xbox 360'],
          ['Launch', 'Direct full-screen launch'],
          ['Overlay', 'In-game Quick Menu & Close Game support'],
        ],
      },
      {
        name: 'Kyty',
        tag: 'PlayStation 5',
        body: 'Dedicated PlayStation 5 emulator integration with official logo, clean ROM discovery, and controller-first launching straight from the carousel.',
        specs: [
          ['System', 'PlayStation 5'],
          ['Launch', 'Direct launch with window handoff'],
          ['Library', 'Unified collection, favorites & playtime tracking'],
        ],
      },
      {
        name: 'Vita3K',
        tag: 'PlayStation Vita',
        body: 'Scans installed PlayStation Vita titles from Vita3K’s custom or default storage path and brings them straight into your PS5 carousel with unified artwork and playtime.',
        specs: [
          ['System', 'PlayStation Vita'],
          ['Discovery', 'Automatic installed Title ID scan from Vita3K storage'],
          ['Launch', 'Direct full-screen launch via Vita3K'],
        ],
      },
      {
        name: 'Azahar',
        tag: 'Nintendo 3DS',
        body: 'Integrates Nintendo 3DS titles from Azahar by reading its configured Qt game directories and launching straight into full screen with controller-first navigation.',
        specs: [
          ['System', 'Nintendo 3DS'],
          ['Discovery', 'Scans launchable 3DS titles from Azahar Qt paths'],
          ['Launch', 'Direct full-screen launch & clean exit return'],
        ],
      },
    ],
  };

  function initMatrix() {
    const storeEl = document.getElementById('store-pills');
    const emuEl = document.getElementById('emu-pills');
    const nameEl = document.getElementById('detail-name');
    const tagEl = document.getElementById('detail-tag');
    const bodyEl = document.getElementById('detail-body');
    const specsEl = document.getElementById('detail-specs');
    if (!storeEl || !emuEl) return;

    const allButtons = [];
    const render = (item, btn) => {
      allButtons.forEach((b) => {
        b.classList.toggle('is-active', b === btn);
        b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
      });
      nameEl.textContent = item.name;
      tagEl.textContent = item.tag;
      bodyEl.textContent = item.body;
      specsEl.innerHTML = item.specs
        .map(([k, v]) => `<div class="detail-spec-row"><dt>${k}</dt><dd>${v}</dd></div>`)
        .join('');
    };

    const mount = (list, container) => {
      list.forEach((item) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'platform-pill';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', 'false');
        btn.textContent = item.name;
        btn.addEventListener('click', () => render(item, btn));
        container.appendChild(btn);
        allButtons.push(btn);
      });
    };

    mount(PLATFORMS.stores, storeEl);
    mount(PLATFORMS.emus, emuEl);
    render(PLATFORMS.stores[0], allButtons[0]);
  }

  /* -----------------------------------------------------------------------
   * 5. Interactive Rust Runtime Architecture Switcher
   * --------------------------------------------------------------------- */
  const ARCH_STATES = {
    home: {
      title: 'Full PS5 Fluidity on Home',
      body: 'Hardware-accelerated WebView2 renders the PS5 shaders, travelling focus ring, and hero crossfades while Rust handles background library scans, Steam/Epic downloads, and trophy syncing off the UI thread.',
      metrics: [
        ['Engine', 'Rust + Tauri 2'],
        ['UI Stack', 'Plain HTML/CSS/JS'],
        ['Memory vs Electron', '~50% lower'],
      ],
    },
    ingame: {
      title: 'Deep Sleep While You Play',
      body: 'The moment your game window takes focus, the launcher hides itself, pauses all canvas animations and polling loops, and trims WebView memory so every frame belongs to your game. Only syshelper.exe listens passively for Guide, Share, and Mute.',
      metrics: [
        ['Renderer Loop', 'Suspended (0% GPU)'],
        ['Game Injection', 'None (Zero Hooks)'],
        ['Anti-Cheat Safe', 'EAC, BattlEye, Javelin'],
      ],
    },
    overlay: {
      title: 'Instant Transparent Quick Menu',
      body: 'Press the PS or Xbox Guide button to raise a lightweight transparent overlay window on top of borderless and windowed games. Single-player offline games can pause cleanly while open; online and anti-cheat games are never suspended.',
      metrics: [
        ['Activation', 'PS / Guide / Ctrl+Alt+Home'],
        ['Process Safety', 'Auto-resumes on exit'],
        ['Capture Menu', 'Create / Xbox Share'],
      ],
    },
  };

  function initArchSwitch() {
    const tabs = Array.from(document.querySelectorAll('[data-arch-state]'));
    const out = document.getElementById('arch-readout');
    if (!tabs.length || !out) return;

    const show = (key) => {
      const s = ARCH_STATES[key];
      if (!s) return;
      tabs.forEach((t) => {
        const active = t.dataset.archState === key;
        t.classList.toggle('is-active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      out.innerHTML = `
        <h3>${s.title}</h3>
        <p>${s.body}</p>
        <div class="arch-metrics">
          ${s.metrics.map(([l, v]) => `<div><span class="arch-metric-label">${l}</span><span class="arch-metric-val">${v}</span></div>`).join('')}
        </div>
      `;
    };

    tabs.forEach((t) => t.addEventListener('click', () => show(t.dataset.archState)));
    show('home');
  }

  /* -----------------------------------------------------------------------
   * 6. Subtle PS5 Welcome-Screen Drifting Particles Canvas (Zero-overhead)
   * --------------------------------------------------------------------- */
  function initParticles() {
    const canvas = document.getElementById('particle-canvas');
    if (!canvas || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let w = 0;
    let h = 0;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    const COUNT = 44;
    const pts = [];

    const resize = () => {
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    window.addEventListener('resize', resize, { passive: true });

    for (let i = 0; i < COUNT; i++) {
      pts.push({
        x: Math.random() * w,
        y: Math.random() * h,
        r: 1.0 + Math.random() * 2.2,
        vx: 0.08 + Math.random() * 0.22,
        vy: -0.06 - Math.random() * 0.16,
        alpha: 0.12 + Math.random() * 0.36,
        warm: i % 3 !== 0,
      });
    }

    let rafId = 0;
    const tick = () => {
      if (document.hidden) {
        rafId = requestAnimationFrame(tick);
        return;
      }
      ctx.clearRect(0, 0, w, h);
      const cs = getComputedStyle(document.documentElement);
      const colA = cs.getPropertyValue('--particle-a').trim() || '229, 190, 150';
      const colB = cs.getPropertyValue('--particle-b').trim() || '96, 178, 255';

      for (const p of pts) {
        p.x += p.vx;
        p.y += p.vy;
        if (p.x > w + 20) p.x = -20;
        if (p.y < -20) { p.y = h + 20; p.x = Math.random() * w; }

        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${p.warm ? colA : colB}, ${p.alpha})`;
        ctx.fill();
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    window.addEventListener('pagehide', () => cancelAnimationFrame(rafId));
  }

  hydrateGitHubRelease();
  hydrateGitHubStars();
  initDownloadThanks();
  initVideoPlayer();
  initExplorer();
  initMatrix();
  initArchSwitch();
  initParticles();
})();

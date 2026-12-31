// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Platform bridge, loaded before the app's modules.
//
// Electron: the preload script has already put `window.api` in place, and
// app:// URLs work as they are.
//
// Rust (Tauri): `window.api` is built here with the same functions as
// main/preload.js. Every call goes to one Rust command ("ipc") with the
// Electron channel name, so src-tauri/src/ipc.rs mirrors main/main.js handler
// by handler. app:// URLs are served by the Rust "app" protocol, which
// WebView2 reaches as http://app.localhost/<root>/...; URLs the Rust side
// sends arrive in that form already.

(() => {
  const tauri = window.__TAURI__ || window.linuxHost;
  if (!tauri) {
    window.appUrl = (url) => url;
    window.appFallbackUrl = () => null;
    return;
  }

  // Folders WebView2 serves itself from disk (src-tauri/src/protocol.rs
  // FOLDERS, keep in step); the rest through the app protocol.
  const FOLDERS = {
    art: 'art.ps5launcher.example',
    avatar: 'avatar.ps5launcher.example',
    sounds: 'sounds.ps5launcher.example',
    captures: 'captures.ps5launcher.example',
    capthumbs: 'capthumbs.ps5launcher.example',
  };
  // WebKitGTK serves every root through one origin, including local media.
  const nativeScheme = window.location.protocol === 'app:';
  window.appUrl = (url) => {
    if (typeof url !== 'string' || !url.startsWith('app://')) return url;
    if (nativeScheme) return url.startsWith('app://localhost/') ? url : 'app://localhost/' + url.slice(6);
    const rest = url.slice(6);
    const slash = rest.indexOf('/');
    const host = FOLDERS[slash < 0 ? rest : rest.slice(0, slash)];
    return host ? `https://${host}/${slash < 0 ? '' : rest.slice(slash + 1)}` : `http://app.localhost/${rest}`;
  };

  // A picture or clip WebView2 won't serve from a mapped folder (started from
  // inside an MSIX app, the launcher sees a virtualized AppData that WebView2
  // doesn't: net::ERR_ACCESS_DENIED): once more through the
  // app protocol, which reads the file itself. (A mapped host's first label
  // is its root there: captures.ps5launcher.example -> /captures/.)
  const viaProtocol = (u) => {
    if (nativeScheme) return null;
    const m = typeof u === 'string' && /^https:\/\/([a-z]+)\.ps5launcher\.example\//.exec(u);
    return m ? `http://app.localhost/${m[1]}/${u.slice(m[0].length)}` : null;
  };
  window.appFallbackUrl = viaProtocol;
  document.addEventListener(
    'error',
    (e) => {
      const el = e.target;
      if (!(el instanceof HTMLImageElement || el instanceof HTMLMediaElement || el instanceof HTMLSourceElement)) return;
      const alt = viaProtocol(el.getAttribute('src'));
      if (!alt) return;
      el.setAttribute('src', alt);
      if (el instanceof HTMLSourceElement && el.parentElement instanceof HTMLMediaElement) el.parentElement.load();
    },
    true
  );

  // The same names and channels as main/preload.js.
  const CHANNELS = {
    getState: 'state:get',
    getInfo: 'info:get',
    audioPlugins: 'audio:plugins',
    steamProfileView: 'profile:steamView',
    openSteamClient: 'profile:steamOpen',
    setSettings: 'settings:set',
    getGpuPreference: 'gpu:getPreference',
    setGpuPreference: 'gpu:setPreference',

    scan: 'library:scan',
    refreshAll: 'library:refreshAll',
    addFolder: 'library:addFolder',
    removeFolder: 'library:removeFolder',
    addFiles: 'library:addFiles',
    importPaths: 'library:import',
    restoreExcluded: 'library:restoreExcluded',
    resetLibrary: 'library:reset',

    updateGame: 'game:update',
    removeGame: 'game:remove',
    refreshArt: 'game:refreshArt',
    setMatch: 'game:setMatch',
    customArt: 'game:customArt',
    themeFind: 'theme:find',
    themeAudio: 'theme:audio',
    themeCandidates: 'theme:candidates',
    themeTrackAudio: 'theme:trackAudio',
    themeCacheSize: 'theme:cacheSize',
    themeClearCache: 'theme:clearCache',
    themeFetchAll: 'theme:fetchAll',
    themeFetchState: 'theme:fetchState',
    themeStopFetch: 'theme:stopFetch',
    legendaryState: 'legendary:state',
    legendaryInstall: 'legendary:install',
    legendaryLogin: 'legendary:login',
    legendaryLogout: 'legendary:logout',
    legendaryRefresh: 'legendary:refresh',
    xboxState: 'xbox:state',
    xboxLoginUrl: 'xbox:loginUrl',
    xboxLogin: 'xbox:login',
    xboxDeviceStart: 'xbox:deviceStart',
    xboxDeviceCancel: 'xbox:deviceCancel',
    xboxLogout: 'xbox:logout',
    xboxRefresh: 'xbox:refresh',
    ytdlpState: 'ytdlp:state',
    ytdlpInstall: 'ytdlp:install',
    ytdlpRemove: 'ytdlp:remove',
    sgdbSearch: 'sgdb:search',
    sgdbList: 'sgdb:list',
    sgdbApply: 'sgdb:apply',
    gameLocation: 'game:location',
    pickProfileImage: 'profile:pickImage',
    removeProfileImage: 'profile:removeImage',
    launch: 'game:launch',
    closeGame: 'game:close',
    continueGame: 'game:continue',
    launchCancel: 'game:launchCancel',
    gamesRunning: 'games:running',
    tvState: 'tv:state',
    closeTv: 'tv:close',
    overlayClosed: 'overlay:closed',
    overlayNavigate: 'overlay:navigate',
    launcherDrawn: 'launcher:drawn',
    overlayCovered: 'overlay:covered',
    overlayBackdrop: 'overlay:backdrop',
    overlayLeft: 'overlay:left',
    gameFrame: 'game:frame',
    overlayToggle: 'overlay:toggle',
    popupInGame: 'notify:popup',
    passthroughStatus: 'passthrough:status',
    padPreview: 'pad:preview',
    dualsenseInfo: 'dualsense:info',
    storageInfo: 'storage:info',
    storageDelete: 'storage:delete',
    downloadsState: 'downloads:state',
    downloadsUpdate: 'downloads:update',
    downloadsInstall: 'downloads:install',
    downloadsInstallInfo: 'downloads:installInfo',
    downloadsOpenSteam: 'downloads:openSteam',
    downloadsOpenEpic: 'downloads:openEpic',
    downloadsOpenXbox: 'downloads:openXbox',
    downloadsControl: 'downloads:control',
    captureState: 'capture:state',
    captureEncoders: 'capture:encoders',
    captureList: 'capture:list',
    captureLast: 'capture:last',
    captureAction: 'capture:action',
    captureDelete: 'capture:delete',
    captureFavorite: 'capture:favorite',
    captureDir: 'capture:dir',
    capturePickDir: 'capture:pickDir',
    captureOpen: 'capture:open',
    padFallback: 'pad:fallback',
    padHaptic: 'pad:haptic',
    soundPacks: 'sounds:list',
    browseSoundPacks: 'sounds:browse',
    downloadSoundPack: 'sounds:download',
    removeSoundPack: 'sounds:remove',
    installSoundPack: 'sounds:installLocal',

    searchSteam: 'steam:search',
    storeQuery: 'store:query',
    storeItems: 'store:items',
    storeFeatured: 'store:featured',
    storeSearch: 'store:search',
    storeTags: 'store:tags',
    storeApp: 'store:app',
    gamepassShelves: 'gamepass:shelves',
    gamepassBrowse: 'gamepass:browse',
    gamepassSearch: 'gamepass:search',
    gamepassProduct: 'gamepass:product',

    updateState: 'update:state',
    updateCheck: 'update:check',
    updateDownload: 'update:download',
    updateInstall: 'update:install',
    steamFriends: 'steamfriends:get',
    steamFriendsSetKey: 'steamfriends:setKey',
    steamFriendsForget: 'steamfriends:forget',
    steamFriendsOpen: 'steamfriends:open',
    achievements: 'achievements:get',
    raState: 'ra:state',
    raSet: 'ra:set',
    raForget: 'ra:forget',
    discordState: 'discord:state',
    discordSetup: 'discord:setup',
    discordConnect: 'discord:connect',
    discordDisconnect: 'discord:disconnect',
    discordForget: 'discord:forget',
    discordCmd: 'discord:cmd',
    discordGuilds: 'discord:guilds',
    discordVoiceChannels: 'discord:voiceChannels',
    discordDirectChats: 'discord:directChats',
    discordOpenChat: 'discord:openChat',
    discordCloseChat: 'discord:closeChat',
    spotifyState: 'spotify:state',
    spotifySetup: 'spotify:setup',
    spotifyConnect: 'spotify:connect',
    spotifyDisconnect: 'spotify:disconnect',
    spotifyForget: 'spotify:forget',
    spotifyPlaylists: 'spotify:playlists',
    spotifyTracks: 'spotify:tracks',
    spotifyPlay: 'spotify:play',
    discordOpenInDiscord: 'discord:openInDiscord',

    sysAvailable: 'sys:available',
    media: 'sys:media',
    mediaPlaying: 'sys:mediaPlaying',
    mediaCommand: 'sys:mediaCmd',
    getVolume: 'sys:volume',
    setVolume: 'sys:setVolume',
    setMute: 'sys:setMute',
    setAppVolume: 'sys:setAppVolume',
    setAppMute: 'sys:setAppMute',
    audioOutputs: 'sys:audioOutputs',
    setAudioOutput: 'sys:setAudioOutput',
    audioInputs: 'sys:audioInputs',
    setAudioInput: 'sys:setAudioInput',
    getBrightness: 'sys:brightness',
    setBrightness: 'sys:setBrightness',
    guideButton: 'sys:guide',
    networkStatus: 'network:status',
    wifi: 'network:wifi',
    getNightLight: 'sys:nightLight',
    setNightLight: 'sys:setNightLight',
    getHdr: 'sys:hdr',
    setHdr: 'sys:setHdr',
    btState: 'bt:state',
    btRadio: 'bt:radio',
    btConnect: 'bt:connect',
    btPair: 'bt:pair',
    btUnpair: 'bt:unpair',
    btScan: 'bt:scan',
    cacheSize: 'cache:size',
    dataDir: 'app:dataDir',

    fsList: 'fs:list',
    fsPlaces: 'fs:places',
    fsIcon: 'fs:icon',
    fsMkdir: 'fs:mkdir',
    fsKind: 'fs:kind',
    fsShowInExplorer: 'fs:showInExplorer',
    fsOpen: 'fs:open',

    emulatorsInfo: 'emulators:info',
    emulatorsSet: 'emulators:set',
    emulatorsRemove: 'emulators:remove',
    emulatorsPads: 'emulators:pads',
    emulatorsFind: 'emulators:find',
    emulatorsConfig: 'emulators:config',
    emulatorsOpen: 'emulators:open',
    gamingHome: 'app:gamingHome',
    openExternal: 'app:openExternal',
    windowAction: 'window:action',
    clipboardText: 'clipboard:text',
    clipboardWrite: 'clipboard:write',
    displayProject: 'display:project',
    moveGameDrive: 'game:moveDrive',
    perfHitch: 'perf:hitch',
    power: 'power:action',
    debugRecord: 'debug:record',
    debugReport: 'debug:report',
    debugRecover: 'debug:recover',
    debugState: 'debug:state',
    debugOpenFolder: 'debug:openFolder',
  };

  const EVENTS = ['library:changed', 'scan:progress', 'notify', 'game:exited', 'game:running', 'window:state', 'settings:changed', 'discord:state', 'spotify:state', 'browser:open', 'steamfriends:state', 'achievements:changed', 'update:state', 'ytdlp:state', 'legendary:state', 'xbox:state', 'xbox:device', 'theme:fetch', 'navigate', 'pad:action', 'pad:stick', 'tv:close', 'overlay:open', 'overlay:fallback', 'overlay:close', 'overlay:hidden', 'overlay:prepare', 'overlay:cover', 'overlay:reveal', 'overlay:toast', 'game:started', 'discord:message', 'discord:chat', 'passthrough:state', 'dualsense:state', 'storage:changed', 'capture:state', 'capture:saved', 'app:sleep', 'downloads:state', 'debug:sample'];

  // Answers that are raw bytes (theme music audio): an ArrayBuffer, or null.
  const BINARY = new Set(['theme:audio', 'theme:trackAudio']);

  const { invoke } = tauri.core;
  const api = {};
  for (const [name, channel] of Object.entries(CHANNELS)) {
    const bin = BINARY.has(channel);
    // Rust errors arrive as strings; the UI expects Error objects (err.message).
    const call = (...args) =>
      invoke(bin ? 'ipc_bin' : 'ipc', { channel, args }).catch((e) => {
        if (bin && e === '__null__') return null;
        throw e instanceof Error ? e : new Error(typeof e === 'string' ? e : (e && e.message) || String(e));
      });
    // Debug mode (debug.js) times every request.
    const own = channel.startsWith('debug:') || channel.startsWith('network:');
    api[name] = (...args) => {
      const tap = !own && window.__ipcTap;
      if (!tap) return call(...args);
      const t0 = performance.now();
      return call(...args).then(
        (v) => (tap(channel, t0, true), v),
        (e) => {
          tap(channel, t0, false);
          throw e;
        }
      );
    };
  }

  // One listener per channel for this window (Electron's ipcRenderer.on).
  const thisWindow = tauri.webviewWindow.getCurrentWebviewWindow();
  const handlers = new Map();
  api.on = (channel, cb) => {
    if (!EVENTS.includes(channel)) return () => {};
    let set = handlers.get(channel);
    if (!set) {
      set = new Set();
      handlers.set(channel, set);
      thisWindow.listen(channel, (e) => {
        // Debug mode (debug.js): how long the page took over each event.
        const tap = channel !== 'debug:sample' && window.__evTap;
        const t0 = tap ? performance.now() : 0;
        for (const fn of [...set]) fn(e.payload);
        if (tap) tap(channel, t0);
      });
    }
    set.add(cb);
    return () => set.delete(cb);
  };

  // Dropped files: Tauri's window reports them with their paths. They reach
  // the page as the usual drag events, with dataTransfer.files standing for
  // the paths (api.pathForFile gives each one's path, as webUtils does).
  api.pathForFile = window.linuxHost?.pathForFile || ((file) => (file && typeof file.__path === 'string' ? file.__path : null));
  const fire = (type, paths) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: { files: (paths || []).map((p) => ({ __path: p, name: p.split(/[\\/]/).pop() })), types: ['Files'] } });
    window.dispatchEvent(ev);
  };
  if (thisWindow.label === 'main' && tauri.webview) {
    tauri.webview.getCurrentWebview().onDragDropEvent((e) => {
      const p = e.payload || {};
      if (p.type === 'enter') fire('dragenter');
      else if (p.type === 'leave') fire('dragleave');
      else if (p.type === 'drop') fire('drop', p.paths || []);
    });
  }

  window.api = Object.freeze(api);

  if (thisWindow.label !== 'main') return;

  /* ---------------------------------------------------------------- */
  /* Out of sight (src-tauri/src/games.rs, update_occlusion)            */
  /* ---------------------------------------------------------------- */
  // Electron's Chromium stops a page's animation frames while its window is
  // minimized or covered by another one (a full-screen game), and the page
  // reads as hidden. WebView2 leaves that to the app: the launcher tells the
  // page, and here animation frames wait until it is back in sight (its
  // picture stays, so coming back shows it at once).
  {
    const nativeRaf = window.requestAnimationFrame.bind(window);
    const nativeCaf = window.cancelAnimationFrame.bind(window);
    const realHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get;
    const realState = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState').get;
    let out = false;
    let held = new Map(); // id (negative) -> callback
    const forwarded = new Map(); // negative id -> native rAF id once flushed
    let lastId = 0;
    window.requestAnimationFrame = (cb) => {
      if (!out) return nativeRaf(cb);
      lastId -= 1;
      held.set(lastId, cb);
      return lastId;
    };
    window.cancelAnimationFrame = (id) => {
      if (id < 0) {
        held.delete(id);
        const nid = forwarded.get(id);
        if (nid !== undefined) {
          forwarded.delete(id);
          nativeCaf(nid);
        }
      } else nativeCaf(id);
    };
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => out || realHidden.call(document) });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (out ? 'hidden' : realState.call(document)) });
    // Chromium reads the controllers for a page while it listens for gamepads
    // (in WebView2's browser process: ~5% of a core, more with a virtual pad),
    // and stops for a hidden page. Out of sight those listeners come off (the
    // gamepad poll isn't asking meanwhile: its frames wait), and go back on.
    // Putting them back must not announce the controllers that were there all
    // along ("Controller connected" after every game): for a moment after
    // coming back, a connection of a pad seen before going is let pass quietly.
    const PAD_EVENTS = new Set(['gamepadconnected', 'gamepaddisconnected']);
    const padListeners = []; // [type, listener, options, wrapped]
    const addListener = window.addEventListener.bind(window);
    const removeListener = window.removeEventListener.bind(window);
    const padKey = (p) => (p ? `${p.index}|${p.id}` : '');
    let padsBefore = new Set();
    let quietUntil = 0;
    window.addEventListener = (type, fn, opts) => {
      if (!PAD_EVENTS.has(type)) return addListener(type, fn, opts);
      const wrapped = function (ev) {
        if (ev.type === 'gamepadconnected' && performance.now() < quietUntil && padsBefore.has(padKey(ev.gamepad))) return;
        return typeof fn === 'function' ? fn.call(this, ev) : fn.handleEvent(ev);
      };
      padListeners.push([type, fn, opts, wrapped]);
      if (!out) addListener(type, wrapped, opts);
    };
    window.removeEventListener = (type, fn, opts) => {
      if (!PAD_EVENTS.has(type)) return removeListener(type, fn, opts);
      const i = padListeners.findIndex(([t, f]) => t === type && f === fn);
      if (i < 0) return;
      removeListener(type, padListeners[i][3], opts);
      padListeners.splice(i, 1);
    };
    thisWindow.listen('window:occluded', (e) => {
      const was = document.hidden;
      if (out === !!e.payload) return;
      out = !!e.payload;
      if (out) {
        // Only when the page reads controllers anyway: asking starts Chromium's
        // reading, which the launcher avoids with controller passthrough.
        padsBefore = new Set();
        if (padListeners.length) {
          try {
            padsBefore = new Set([...navigator.getGamepads()].filter((p) => p && p.connected).map(padKey));
          } catch {}
        }
      } else quietUntil = performance.now() + 2000;
      for (const [type, , opts, wrapped] of padListeners) (out ? removeListener : addListener)(type, wrapped, opts);
      if (!out) {
        const waiting = [...held.entries()];
        held = new Map();
        for (const [negId, cb] of waiting) {
          const nid = nativeRaf((ts) => {
            forwarded.delete(negId);
            cb(ts);
          });
          forwarded.set(negId, nid);
        }
      }
      if (document.hidden !== was) document.dispatchEvent(new Event('visibilitychange'));
    });
  }

  /* ---------------------------------------------------------------- */
  /* <webview> (the setup's SteamGridDB and Discord pages)              */
  /* ---------------------------------------------------------------- */
  // Electron's <webview> was part of the page. Here the page is a WebView2 of
  // its own (src-tauri/src/webview.rs) laid over the element, following it
  // every frame. Whenever something of the launcher's is drawn over it (the
  // loading veil, a dialog such as the keyboard), a picture of the page takes
  // its place so that shows above it, as it did in Electron. The pointer
  // (ui/webpointer.js) is drawn inside the page itself.
  const webCall = (op, args) => invoke('ipc', { channel: `web:${op}`, args: [args] });
  const webs = new Map(); // id -> element
  let nextWeb = 1;
  thisWindow.listen('web:event', (e) => {
    const p = e.payload || {};
    const el = webs.get(p.id);
    if (!el) return;
    if (p.url) el._url = p.url;
    if (p.title !== undefined) el._title = p.title;
    if (p.type === 'close') el._gone = true;
    if (p.type === 'dom-ready') {
      el._live = true;
      el._lastCursor = null; // a new document: the pointer goes in again
      el._lastCursorKey = null;
    }
    const ev = new Event(p.type);
    Object.assign(ev, { isMainFrame: p.isMainFrame !== false, isInPlace: !!p.isInPlace, url: p.url || '', title: p.title || '' });
    el.dispatchEvent(ev);
  });

  const rootPx = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const opacityOf = (el) => {
    let o = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden') return 0;
      o *= parseFloat(s.opacity);
    }
    return o;
  };

  function makeWebview(el) {
    const id = nextWeb++;
    el.tabIndex = -1;
    Object.assign(el, { _id: id, _url: '', _zoom: 1, _made: false, _gone: false, _live: false, _shown: false, _snap: null, _sig: '' });
    el.loadURL = (url) => {
      el._gone = false;
      return webCall('navigate', { id, url });
    };
    el.reload = () => webCall('reload', { id });
    el.goBack = () => webCall('back', { id });
    el.goForward = () => webCall('forward', { id });
    el.getURL = () => {
      if (el._gone || !el._made) throw new Error('The page is gone.');
      return el._url;
    };
    el.executeJavaScript = (code) => webCall('exec', { id, code });
    el.setZoomFactor = (factor) => {
      el._zoom = factor;
      webCall('zoom', { id, factor });
    };
    el.getZoomFactor = () => el._zoom;
    el.sendInputEvent = (ev) => {
      webCall('input', { id, ev, zoom: el._zoom });
      if (ev.type === 'mouseMove') el._cursorAt = [ev.x, ev.y];
    };
    el.insertText = (text) => webCall('insertText', { id, text });
    el.focus = () => {
      HTMLElement.prototype.focus.call(el);
      webCall('focus', { id, on: true });
    };
    el.blur = () => {
      HTMLElement.prototype.blur.call(el);
      webCall('focus', { id, on: false });
    };
    el.setParked = parked => {
      el._parked = parked;
      el._sig = '';
      if (parked) {
        el._shown = false;
        el._snap?.remove();
        el._snap = null;
        if (el._made) webCall('bounds', { id, rect: el._rect, visible: false }).catch(() => {});
      } else startFollowing();
    };
    el.freezeForOverlay = async () => {
      if (!el._made || !el._shown || el._parked || el._dead) return;
      await showSnapshot(el);
      if (el._dead || el._parked) return;
      const rect = el._rect || [0, 0, Math.round(window.innerWidth * (window.devicePixelRatio || 1)), Math.round(window.innerHeight * (window.devicePixelRatio || 1))];
      const box = el.parentElement;
      const radius = box ? parseFloat(getComputedStyle(box).borderTopLeftRadius) || 0 : 0;
      const dpr = window.devicePixelRatio || 1;
      el._shown = false;
      el._sig = `${rect}|${radius}|false`;
      await webCall('bounds', { id, rect, radius: Math.round(radius * dpr), visible: false }).catch(() => {});
      await new Promise((r) => requestAnimationFrame(() => r()));
    };
    el.disposeGuest = () => {
      if (el._made && !el._dead) {
        el._dead = true;
        webCall('destroy', { id }).catch(() => {});
      }
      webs.delete(id);
    };
    webs.set(id, el);
    startFollowing();
  }

  const createElement = Document.prototype.createElement;
  Document.prototype.createElement = function (tag, opts) {
    const el = createElement.call(this, tag, opts);
    if (typeof tag === 'string' && tag.toLowerCase() === 'webview') makeWebview(el);
    return el;
  };

  // The pointer, inside the page (sizes as the launcher's .wp-cursor, in the page's zoom).
  function cursorKey(el, box) {
    const on = box.classList.contains('pointing') ? 1 : 0;
    const press = box.querySelector('.wp-cursor.press') ? 1 : 0;
    const [x, y] = el._cursorAt || [0, 0];
    const z = el._zoom || 1;
    return `${on}|${press}|${x.toFixed(1)}|${y.toFixed(1)}|${z}`;
  }

  function cursorScript(el, box) {
    const on = box.classList.contains('pointing');
    const press = !!box.querySelector('.wp-cursor.press');
    const [x, y] = el._cursorAt || [0, 0];
    const z = el._zoom || 1;
    const r = rootPx() / z;
    const ease = getComputedStyle(document.documentElement).getPropertyValue('--ease').trim() || 'ease';
    const easeOut = getComputedStyle(document.documentElement).getPropertyValue('--ease-out').trim() || 'ease-out';
    const css = `.c{position:absolute;left:0;top:0;width:0;height:0;opacity:0;transition:opacity .15s ${ease}}.c.on{opacity:1}.c::before{content:"";position:absolute;left:${-1.6 * r}px;top:${-1.6 * r}px;width:${3.2 * r}px;height:${3.2 * r}px;box-sizing:border-box;border-radius:50%;background:rgba(255,255,255,.32);border:${0.28 * r}px solid #fff;box-shadow:0 0 0 ${0.12 * r}px rgba(0,0,0,.45),0 ${0.5 * r}px ${1.4 * r}px rgba(0,0,0,.45)}.c.press::before{animation:p .22s ${easeOut}}@keyframes p{40%{transform:scale(.78);background:rgba(255,255,255,.6)}}`;
    return `(() => {
      let h = window.__ps5Pointer;
      if (!h || !h.isConnected) {
        h = document.createElement('div');
        h.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
        const s = h.attachShadow({ mode: 'closed' });
        s.innerHTML = '<style></style><div class="c"></div>';
        h.__s = s.querySelector('style');
        h.__c = s.querySelector('.c');
        document.documentElement.appendChild(h);
        window.__ps5Pointer = h;
      }
      const css = ${JSON.stringify(css)};
      if (h.__s.textContent !== css) h.__s.textContent = css;
      const c = h.__c;
      c.style.transform = 'translate(${(x / z).toFixed(1)}px, ${(y / z).toFixed(1)}px)';
      c.classList.toggle('on', ${on});
      if (${press} && !c.classList.contains('press')) { c.classList.remove('press'); void c.offsetWidth; c.classList.add('press'); }
      if (!${press}) c.classList.remove('press');
    })()`;
  }

  async function showSnapshot(el) {
    if (el._snap || !el._shown) return;
    if (el._snapPromise) return el._snapPromise;
    el._snapPromise = (async () => {
      const url = await webCall('snapshot', { id: el._id }).catch(() => null);
      if (!url || el._snap || el._parked || el._dead) return;
      const img = createElement.call(document, 'img');
      img.src = url;
      img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none;';
      if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
      el.append(img);
      el._snap = img;
      await img.decode().catch(() => {});
    })().finally(() => { el._snapPromise = null; });
    return el._snapPromise;
  }

  async function follow() {
    for (const el of [...webs.values()]) {
      if (!el.isConnected) {
        el.disposeGuest();
        continue;
      }
      if (el._parked) continue;
      const src = el.getAttribute('src');
      const r = el.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const box = el.parentElement;
      const radius = parseFloat(getComputedStyle(box).borderTopLeftRadius) || 0;
      // Covered by the launcher: its loading veil, or a dialog over the setup
      // (or over the overlay the page is in: a sign-in page, ui/weblogin.js).
      const host = el.closest('#overlays > .overlay');
      const covered =
        box.classList.contains('loading') ||
        [...document.querySelectorAll('#overlays > .overlay:not(.setup):not(.parked)')].some((o) => o !== host && !(host && host.compareDocumentPosition(o) & Node.DOCUMENT_POSITION_PRECEDING));
      const visible = r.width > 0 && r.height > 0 && opacityOf(el) > 0.999;
      const live = visible && !covered;
      const rect = [r.left * dpr, r.top * dpr, r.width * dpr, r.height * dpr].map(Math.round);
      el._rect = rect;
      if (!el._made && src) {
        el._made = true;
        el._url = src;
        webCall('create', { id: el._id, src, partition: el.getAttribute('partition') || '', ua: el.getAttribute('useragent') || '', rect, radius: Math.round(radius * dpr), visible: false }).then(ok => {
          if (!el.isConnected) return webCall('destroy', { id: el._id });
          if (!ok) el.dispatchEvent(new Event('did-fail-load'));
        }).catch(() => el.dispatchEvent(new Event('did-fail-load')));
        continue;
      }
      if (!el._made) continue;
      if (!live && el._shown && visible) await showSnapshot(el);
      if (el._dead || el._parked) continue;
      const sig = `${rect}|${radius}|${live}`;
      if (sig !== el._sig) {
        el._sig = sig;
        el._shown = live;
        webCall('bounds', { id: el._id, rect, radius: Math.round(radius * dpr), visible: live });
        if (live && el._snap) {
          const img = el._snap;
          el._snap = null;
          requestAnimationFrame(() => requestAnimationFrame(() => img.remove()));
        }
      }
      if (live && !box.classList.contains('yt-page') && box.querySelector('.wp-cursor')) {
        const ck = cursorKey(el, box);
        if (ck !== el._lastCursorKey) {
          el._lastCursorKey = ck;
          const cs = cursorScript(el, box);
          if (cs !== el._lastCursor) {
            el._lastCursor = cs;
            webCall('exec', { id: el._id, code: cs }).catch(() => {});
          }
        }
      }
    }
    // Only while there are pages to follow: otherwise this asked for every
    // frame (360 a second on a 360 Hz screen) for nothing, even in-game.
    if ([...webs.values()].some(el => !el._parked)) requestAnimationFrame(follow);
    else following = false;
  }
  let following = false;
  function startFollowing() {
    if (following) return;
    following = true;
    requestAnimationFrame(follow);
  }

  // yt-dlp's YouTube challenges, in a worker of this page (src-tauri/src/jsruntime.rs):
  // the launcher's own JavaScript engine stands in for Node, as Electron did.
  thisWindow.listen('jsc:run', (e) => {
    const { token } = e.payload || {};
    if (!token) return;
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      worker.terminate();
      invoke('ipc', { channel: 'jsc:done', args: [{ token, ...r }] }).catch(() => {});
    };
    const worker = new Worker(`http://app.localhost/jsc/${token}.js`);
    const guard = setTimeout(() => finish({ err: 'The script timed out.' }), 60000);
    worker.onmessage = (m) => finish({ out: String((m.data && m.data.out) || '') });
    worker.onerror = (err) => {
      err.preventDefault();
      finish({ err: String(err.message || 'The script failed.') });
    };
  });

  // F11: full screen. Electron's main process took the key before the page saw it.
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'F11') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) api.windowAction('toggleFullscreen');
    },
    true
  );

  // Windowed mode: the title strip's window buttons, as Electron drew them
  // over it (titleBarOverlay: 46 x 34 px each, 10 px glyphs in #e8ecf5; on
  // hover white at 34/255, pressed 66/255; Close #e81123 with a white glyph).
  const css = `
.caption-btns { position: absolute; top: 0; right: 0; display: flex; height: 34px; -webkit-app-region: no-drag; app-region: no-drag; }
.caption-btns button { position: relative; width: 46px; height: 34px; padding: 0; margin: 0; border: 0; outline: 0; border-radius: 0; color: #e8ecf5; background: transparent; transition: background-color .15s ease-out, color .15s ease-out; -webkit-app-region: no-drag; app-region: no-drag; cursor: default; }
.caption-btns button:hover { background: rgba(255, 255, 255, 0.1333); }
.caption-btns button:active { background: rgba(255, 255, 255, 0.2588); transition: none; }
.caption-btns button.cb-close:hover { background: #e81123; color: #fff; }
.caption-btns button.cb-close:active { background: rgba(232, 17, 35, 0.596); color: #fff; }
.caption-btns svg { position: absolute; left: 18px; top: 12px; width: 10px; height: 10px; overflow: visible; }
.caption-btns .cb-restore { display: none; }
.caption-btns.maximized .cb-restore { display: block; }
.caption-btns.maximized .cb-max { display: none; }
`;
  const svg = (body, cls = '') => `<svg class="${cls}" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1">${body}</svg>`;
  const px = (pts) => pts.map(([x, y]) => `<rect x="${x}" y="${y}" width="1" height="1" fill="currentColor" stroke="none"/>`).join('');
  const glyphs = {
    minimize: svg('<rect x="0" y="4" width="10" height="1" fill="currentColor" stroke="none"/>'),
    toggleMaximize:
      svg('<rect x="0.5" y="0.5" width="9" height="9" rx="1"/>', 'cb-max') +
      svg('<defs><mask id="cb-m"><rect x="-1" y="-1" width="12" height="12" fill="#fff"/><rect x="0" y="2" width="8" height="8" fill="#000"/></mask></defs><rect x="2.5" y="0.5" width="7" height="7" rx="1.5" mask="url(#cb-m)"/><rect x="0.5" y="2.5" width="7" height="7" rx="1"/>', 'cb-restore'),
    close: `<svg viewBox="0 0 10 10" shape-rendering="crispEdges">${px(Array.from({ length: 10 }, (_, i) => [i, i]).concat(Array.from({ length: 10 }, (_, i) => [9 - i, i])))}</svg>`,
  };
  const setup = () => {
    const strip = document.getElementById('drag-strip');
    if (!strip || strip.querySelector('.caption-btns')) return;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.append(style);
    const btns = document.createElement('div');
    btns.className = 'caption-btns';
    for (const act of ['minimize', 'toggleMaximize', 'close']) {
      const b = document.createElement('button');
      b.className = act === 'close' ? 'cb-close' : '';
      b.tabIndex = -1;
      b.innerHTML = glyphs[act];
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        api.windowAction(act);
      });
      btns.append(b);
    }
    strip.append(btns);
    api.on('window:state', (w) => btns.classList.toggle('maximized', !!(w && w.maximized)));
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup);
  else setup();
})();

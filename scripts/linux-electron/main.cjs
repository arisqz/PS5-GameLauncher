// SPDX-License-Identifier: AGPL-3.0-only
const { app, BrowserWindow, ipcMain, protocol, session, screen } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const transport = require('./transport.cjs');
const url = 'app://localhost/ui/index.html';
const menuUrl = 'app://localhost/ui/overlay.html';
const hostPath = process.env?.APPIMAGE || process.env?.PS5GL_LINUX_HOST;
const portable = process.argv.includes('--portable') && hostPath;
const profile = path.resolve(app.commandLine.getSwitchValue('user-data-dir') ||
  (portable ? path.join(path.dirname(hostPath), 'data') :
    path.join(process.env.XDG_DATA_HOME || path.join(app.getPath('home'), '.local/share'), 'ps5-game-launcher')));
app.setPath('userData', path.join(profile, 'chromium'));
// Keep V8's heap small without capping GPU memory or disabling acceleration.
if (!app.commandLine.hasSwitch('js-flags')) app.commandLine.appendSwitch('js-flags', '--optimize-for-size');
app.enableSandbox();
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true
} }]);

let win, host, backend, quitting = false, resumeFullscreen = false;
let menu, menuMode, menuTimeout, overlayEnabled = true, running = [];
const tiled = !!(process.env?.HYPRLAND_INSTANCE_SIGNATURE || process.env?.SWAYSOCK ||
  /hyprland|sway/i.test(process.env?.XDG_CURRENT_DESKTOP || ''));
let restoring = false, focusTimeout;
function finishRestore() {
  if (!restoring) return;
  restoring = false;
  clearTimeout(focusTimeout);
  changed();
}
function dismiss() {
  const old = menu;
  menu = null;
  clearTimeout(menuTimeout);
  if (old && !old.isDestroyed()) old.destroy();
  if (old) changed();
}
function showMenu(button) {
  menuMode = button === 'create' ? 'capture' : 'quick';
  const popup = menu = new BrowserWindow({
    ...screen.getDisplayMatching(win.getBounds()).bounds,
    frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
    show: false, resizable: false, backgroundColor: '#00000000',
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true,
      preload: path.join(__dirname, 'preload.cjs'), autoplayPolicy: 'no-user-gesture-required' }
  });
  const fallback = () => {
    if (menu !== popup || quitting) return;
    action('restore');
    publish('pad:action', button);
  };
  popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  popup.webContents.on('will-navigate', e => e.preventDefault());
  popup.webContents.on('render-process-gone', fallback);
  popup.on('closed', () => { if (popup === menu) dismiss(); });
  popup.on('focus', changed);
  popup.on('blur', () => { if (popup === menu) dismiss(); });
  menuTimeout = setTimeout(fallback, 4000);
  changed();
  popup.loadURL(menuUrl).catch(fallback);
}
function incoming(channel, value) {
  if (channel === 'host:ready') return create(value);
  if (channel === 'host:window') return action(value, true);
  if (channel === 'game:running') {
    running = value;
    if (!running.length) dismiss();
  }
  if (channel === 'pad:action' && (value === 'guide' || value === 'create')) {
    if (menu) {
      if (menu.isVisible()) menu.webContents.send('launcher-event', 'overlay:close');
      else dismiss();
      return;
    }
    if (!win?.isFocused() && running.length && overlayEnabled) return showMenu(value);
    if (!win?.isFocused()) action('restore');
  }
  if (menu) {
    menu.webContents.send('launcher-event', channel, value);
    if (channel === 'pad:action' || channel === 'pad:stick') return;
  }
  publish(channel, value);
}
function state() {
  return { focused: win.isFocused(), minimized: win.isMinimized() || !win.isVisible(),
    fullscreen: win.isFullScreen(), maximized: win.isMaximized() };
}
function publish(channel, value) {
  if (win && !win.isDestroyed()) win.webContents.send('launcher-event', channel, value);
}
function changed() {
  if (!win || win.isDestroyed()) return;
  const snapshot = state();
  // Hold virtual outputs neutral throughout menu creation and navigation.
  host.state({ ...snapshot, focused: snapshot.focused || !!menu || restoring });
  publish('window:state', snapshot);
}
function action(name, fromGame = false) {
  if (!win || win.isDestroyed()) return;
  switch (name) {
    case 'restore':
      if (tiled && !win.isFocused()) {
        restoring = true;
        clearTimeout(focusTimeout);
        focusTimeout = setTimeout(finishRestore, 1800);
      }
      dismiss();
      // Guide also sends this while the boot window is already focused.
      // Unconditionally restoring a Wayland window can leave fullscreen.
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      if (!win.isFocused()) win.focus();
      if (resumeFullscreen) win.setFullScreen(true);
      resumeFullscreen = false;
      if (restoring) {
        changed();
        // Wayland may map the fullscreen surface without assigning keyboard
        // focus. Let the compositor activate our own window after mapping.
        setTimeout(() => {
          if (restoring && !win.isDestroyed() && !win.isFocused())
            host.request({ op:'ipc', channel:'launcher:focus', args:[] }).catch(() => {});
        }, 120);
      }
      break;
    case 'minimize':
      finishRestore();
      resumeFullscreen ||= win.isFullScreen();
      // Tiling compositors can ignore minimize, leaving a half-width game.
      if (tiled && fromGame) win.hide();
      else win.minimize();
      break;
    case 'close': return win.close();
    case 'toggleMaximize': win.isMaximized() ? win.unmaximize() : win.maximize(); break;
    case 'toggleFullscreen':
      resumeFullscreen = false;
      win.setFullScreen(!win.isFullScreen());
      break;
  }
  return state();
}
function create(fullscreen) {
  win = new BrowserWindow({
    width: 1280, height: 720, minWidth: 640, minHeight: 360, frame: false,
    fullscreen: !!fullscreen && !process.argv.includes('--windowed'), backgroundColor: '#07080b',
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true,
      preload: path.join(__dirname, 'preload.cjs'), autoplayPolicy: 'no-user-gesture-required' }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('close', dismiss);
  win.on('focus', finishRestore);
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('render-process-gone', (_, details) => {
    if (!quitting) fail(Error('Renderer stopped: ' + details.reason));
  });
  for (const e of ['focus','blur','maximize','unmaximize','restore','minimize','show','hide','enter-full-screen','leave-full-screen'])
    win.on(e, changed);
  changed();
  win.loadURL(url).catch(fail);
}
function fail(err) {
  if (!quitting) {
    console.error('Linux launcher failed:', err.message);
    app.quit();
  }
}
async function start() {
  session.defaultSession.setPermissionRequestHandler((_, __, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  protocol.handle('app', async request => {
    if (request.method !== 'GET' || !request.url.startsWith('app://localhost/')) return new Response(null, {status:403});
    const { data, status, headers } = await host.request({
      op: 'asset', url: request.url, range: request.headers.get('range')
    });
    return new Response(data.length ? data : null, { status, headers });
  });
  ipcMain.handle('launcher', async (e, op, channel, args) => {
    const overlay = !!menu && e.sender === menu.webContents;
    const owner = overlay ? menu : win;
    if (!owner || owner.isDestroyed() || e.sender !== owner.webContents || e.senderFrame !== owner.webContents.mainFrame ||
        e.senderFrame.url !== (overlay ? menuUrl : url) || !['ipc','ipc_bin'].includes(op) || typeof channel !== 'string' ||
        !Array.isArray(args)) throw Error('Invalid launcher request');
    if (overlay) {
      if (channel === 'overlay:ready') {
        const info = { mode: menuMode, running };
        if (menuMode === 'capture') info.capture = await host.request({ op:'ipc', channel:'capture:state', args:[], overlay }).catch(() => null);
        if (menu !== owner) return;
        clearTimeout(menuTimeout);
        menu.show();
        menu.focus();
        menu.webContents.send('launcher-event', 'overlay:open', info);
        return;
      }
      if (channel === 'overlay:navigate') {
        action('restore');
        publish('navigate', { ...args[0], fromOverlay: true });
        return;
      }
      if (channel === 'overlay:closed') {
        dismiss();
        if (running.length === 1) await host.request({ op:'ipc', channel:'game:continue', args:[running[0].id] });
        return;
      }
      if (/^(window:action|network:|debug:|fs:|pad:preview|game:launch|app:openExternal)/.test(channel))
        throw Error('Main window required');
    }
    if (channel === 'window:action') return action(args[0]);
    if (channel === 'audio:plugins') return [];
    // Hyprland can leave fullscreen as soon as the game maps, before the
    // backend observes its PID and asks the host to minimize.
    if (!overlay && (channel === 'game:launch' || channel === 'game:continue')) resumeFullscreen = win.isFullScreen();
    const result = await host.request({ op, channel, args, overlay });
    if (channel === 'state:get') {
      result.window = overlay ? { focused:true, minimized:false } : state();
      if (!overlay) {
        running = result.running;
        overlayEnabled = result.settings.overlay !== false;
      }
    }
    if (channel === 'settings:set') {
      overlayEnabled = result.overlay !== false;
      if (overlay) publish('settings:changed', result);
      else menu?.webContents.send('launcher-event', 'settings:changed', result);
    }
    const info = channel === 'state:get' ? result.info : channel === 'info:get' ? result : null;
    if (info) {
      info.linuxElectron = process.versions.electron;
      info.webview = 'Chromium ' + process.versions.chrome;
    }
    if (channel === 'settings:set' && typeof args[0]?.fullscreen === 'boolean') {
      resumeFullscreen = false;
      win.setFullScreen(args[0].fullscreen);
    }
    return result;
  });
  const flags = process.argv.filter(a => ['--autostart','--windowed','--portable'].includes(a));
  backend = spawn(path.join(process.resourcesPath, '../usr/bin/ps5-game-launcher'),
    ['--user-data-dir=' + profile, ...flags], { stdio: ['ignore','inherit','inherit','pipe'] });
  backend.on('error', fail);
  backend.on('exit', () => {
    backend = null;
    if (quitting) app.quit();
    else fail(Error('Rust backend exited'));
  });
  host = transport(backend.stdio[3], incoming, fail);
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => action('restore'));
  app.on('before-quit', e => {
    if (!backend) return;
    e.preventDefault();
    if (quitting) return;
    quitting = true;
    host.end();
    setTimeout(() => backend?.kill(), 5000).unref();
  });
  app.whenReady().then(start).catch(fail);
}

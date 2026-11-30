# Rust port (branch `rust-port`)

Goal: the whole launcher on Rust (Tauri 2 + WebView2) with the lowest RAM /
CPU we can get, looking and behaving exactly like the Electron build.
`renderer/` is shared (Electron still runs from the same tree until the port
is done; the renderer changes are no-ops there).

## How it fits together

| Electron (`main/`)                     | Rust (`src-tauri/src/`)                               |
| -------------------------------------- | ----------------------------------------------------- |
| `preload.js` exposes `window.api`      | `renderer/js/bridge.js` builds the same `window.api`  |
| `ipcMain.handle('channel', …)`         | a `match` arm in `ipc.rs` (same channel names); binary answers (theme audio) via `ipc_bin` |
| `webContents.send('event', …)`         | `util::send` / `util::send_to` (emit to "main" / "overlay") |
| `protocol.handle('app')`               | `protocol.rs`; WebView2 sees `http://app.localhost/<root>/…` |
| `app://ui/index.html`                  | `http://app.localhost/ui/index.html` (embedded in release, read from renderer/ in debug) |
| `main.js` closure state                | `Launcher` in `main.rs`; launch/pause/sleep/quit in `games.rs`; buttons/passthrough in `controller.rs` |
| `<webview>` (setup)                    | `webview.rs` + the `<webview>` shim in bridge.js (own WebView2 per page, profile per partition, rounded host window, snapshot while covered, pointer drawn inside the page) |
| `store.js` (`JsonStore`)               | `store.rs` (`save_soon` = saveSoon)                   |
| `DEFAULT_SETTINGS`                     | `default_settings.json` (generated from main.js)       |
| every other `main/x.js`                | `x.rs` with the same name                             |

* URLs: Rust rewrites `app://` to `http://app.localhost/` in everything it
  sends the page, and back in what the page sends, so files on disk keep
  Electron's `app://` form. Renderer code that builds app:// URLs itself goes
  through `window.appUrl()` (state.js artUrl, sound.js, avatar.js).
* Windowed mode: bridge.js draws Electron's titleBarOverlay buttons (measured:
  46×34 px, 10 px glyphs #e8ecf5, hover white 34/255, pressed 66/255, close
  #e81123); the strip drags through WebView2's app-region support. F11 is
  taken in bridge.js like Electron's before-input-event did.
* syshelper.exe (C#) is still the helper (child process, detached, stderr to
  %LOCALAPPDATA%\PS5 Game Launcher\helper-errors.log).
* Test instance: `src-tauri\target\debug\ps5-game-launcher.exe --user-data-dir=<dir>`
  (data + WebView2 folder in <dir>); debug builds open the DevTools protocol
  on port 9334 (`--remote-debug` does that in release builds). Never two
  instances on one data dir at once.

## Results (release builds, same test profile, 2560x1440 at 360 Hz)

Private working set (Task Manager's "Memory") of all processes, and CPU as a
share of all cores. Electron 44 vs. this port, same flows:

| | Electron | Rust |
| --- | --- | --- |
| Home, after one quick-menu open | 712 MB (594-634 MB with today's renderer) | 280-301 MB |
| In game (launcher asleep behind it) | 112 MB, 0.05% | 110-130 MB (33-58 MB with the low-memory request, dropped for smoothness: see below), 0.02-0.03% |
| Minimized | 0.57% | 0.06% |
| Setup / portable zip | 108.5 / 149.0 MB | 5.5 / 6.7 MB |

(MB here = 1,048,576 bytes, as Task Manager and Explorer count. The Home rows
were measured again on 2026-11-29 after the audio-rate fix below, both builds
on the same renderer code, 4 runs each: medians 608 vs 288 MB. That pair is
in the release-page chart: dist/rust/chart/, rendered by its render.ps1.)

Home, Rust: page 112, gpu 60, WebView2 browser (with audio and network
services) 33, helper 12-17, launcher 11, storage service 3, crashpad 2,
overlay page ~0-8 (suspended). The "in game" runs used a stand-in
window (scratchpad standin.cs) launched through the launcher, never a game.

Visual check (scratchpad cmp.js + diff.ps1, Electron vs. Rust captures of the
same screens): 0.001-0.2% of pixels differ, all from animation timing (focus
ring, glint, light rays), the live disk-free figure, and sub-pixel image
scaling.

## What made the difference

Found with Chromium's memory-infra dumps over CDP (scratchpad memdump.js):

- Web Audio mixes at the output device's rate. At 192 kHz (this PC) every
  decoded sound was 4x the size of 48 kHz (a Steam Deck pack: 29 MB instead of
  7), the audio thread did 4x the work, and Blink's buffer partition held
  another ~65 MB. sound.js mixes at half the device's rate when the device
  is faster than 48 kHz (inaudible: the sounds are 44.1/48 kHz). Helps
  Electron too. On this PC, whole launcher: 451 MB at 192 kHz, 332 at 96,
  271 at 48 (debug build, overlay awake).
  Not 48 kHz: Chromium opens the device with the graph's buffer in frames
  (10 ms of the graph's rate, not rescaled), and when that equals the
  device's smallest period it asks Windows for it (IAudioClient3). A 48 kHz
  graph on a 192 kHz device asks for 480 frames = 2.5 ms, this device's
  minimum, so Windows switched the whole device's engine from 10 to 2.5 ms
  while the launcher ran: every app's sound blipped at the switch (the user
  heard it in Spotify on opening the launcher). Half the rate asks for 5 ms
  and leaves the engine at 10 ms, with the same 10 ms buffer as before.
  A 20 ms buffer at 48 kHz (latencyHint 0.02) also avoids it, but adds the
  delay to every UI sound. Checked with scratchpad engineperiod.ps1
  (IAudioClient3::GetCurrentSharedModeEnginePeriod, polled).
- The welcome screen's particle canvas (2560x1440, redrawn every frame) kept 4
  full-screen buffers (56 MB of GPU memory) until garbage collection got to
  it; BootStage.destroy() sets its size to 0.
- The hidden overlay page is frozen (TrySuspend) with its memory target low:
  48 MB -> 8 MB. Showing it resumes it (menu and notifications tested over a
  game). Making it only when first needed was tried: building a window later
  from another thread got stuck in Tauri, so it is still made at start-up.
- bridge.js followed `<webview>` elements with a requestAnimationFrame loop
  even when there were none: 360 callbacks a second, forever. Now only while
  a page exists.
- input.js polled the gamepads every frame even without the focus (nothing
  is read then); now every 250 ms until the focus comes back (then at once).
- Out of sight: Electron's Chromium stops a page's animation frames and its
  controller reading while the window is minimized or covered (a full-screen
  game). WebView2 leaves that to the app, and its own switch (the controller's
  IsVisible) also takes the page's picture away: coming back showed black for
  ~150 ms. So games.rs decides it as Chromium does (winapi::covers: an opaque
  window of another program covering the launcher, re-checked every second
  while in the background) and tells the page (`window:occluded`); bridge.js
  then holds animation frames, reports document.hidden / visibilitychange, and
  takes the gamepad listeners off (Chromium stops reading controllers). The
  picture stays, so coming back is instant. In game 0.33% -> 0.03%.
- The WinEvent hook's thread only passes events to a worker thread, and the
  window handle is cached: handling an event asks Tauri for window state,
  which waits for the main thread, and a hook thread that stops pumping can
  hold up other programs' windows (a test build hung the desktop's new
  processes until it was killed).

Left as is:

- The tiles' 3840x1240 heroes are decoded to full-size YUV (4:4:4 JPEG:
  13.6 MB each) in shared/discardable memory (not private). Chromium has no
  switch for it (YUV decodes are never scaled; checked in the source), and
  pre-scaled art would change how tiles look.
- `--process-per-site` (both pages in one renderer): no saving.
- syshelper.exe (C#, 12-17 MB): an empty .NET Framework program is 1.8 MB
  private, so nearly all of it is the helper's own work (libVIIPER's Go
  runtime, HID reading, media sessions) that a Rust helper would carry too.
  Rewriting its 4889 lines / 58 commands would save a few MB at a real risk
  to controllers: not worth it.

Also done: the audio and network services run inside WebView2's browser
process (`--disable-features=AudioServiceOutOfProcess`,
`--enable-features=NetworkServiceInProcess2`): 2 processes and ~10-25 MB
less (Home 238-264 MB in 8 processes over several runs, then with a 48 kHz audio graph; the page alone
varies 110-133 MB run to run); Web Audio, streamed <audio> and web images
checked the same as before.

First input after coming back (found with the user's Xbox pad, 2026-11-29):
the launcher throws its audio graph away after being away > 5 s (app.js),
and the first button press built a new one. Making an audio context takes
WebView2 8-20 ms (Electron 0.1 ms, either audio-service mode), and the
rate cap made two: a 54 ms long task on that press (profiled). sound.js
now remembers the graph's rate (one context), keeps the reverb's noise, and
app.js builds the fresh graph when the launcher comes back instead of on the
press: no long task on the first press after a restore, and the user found
it instant.

Port bugs found on the way: the overlay's navigation guard refused its own
first load (it stayed blank: no in-game menu), and its page didn't get the
keyboard focus (WebView2 needs MoveFocus; Escape didn't close the menu).

## Debug mode (Settings › System › Debug)

A flight recorder for hitches that come and go: nothing has to be
reproduced. Off by default; off it costs nothing (no listeners, no loops).

- Page (renderer/js/debug.js, both windows): every frame's time; Chromium's
  long-animation-frame breakdown of slow frames (which scripts, forced
  layouts, style/layout, paint); each button press with its handling time and
  the next frame; view changes, dialogs, requests (timed in bridge.js) and
  events from the native side (handling time), image loads, garbage
  collection, Chromium's event timing, `probe()` points (renderer/js/probe.js).
- Native (src-tauri/src/debug.rs): every request's handling time and answer
  size, events sent to the pages and their size, main-thread stalls (a task
  posted every 50 ms; the main thread hosts the WebView2 windows, so a stall
  there holds their input), and once a second the CPU and memory of every
  launcher process (by type: renderer, GPU, ...), the PC's CPU and 3D GPU
  load, and the other programs using the most of either.
- Files in `<data>\logs\debug`: session-<time>.jsonl (all of it, a JSON object
  per line, times in ms since 1970 on both sides; a hitch is written at once
  with the 3 s before it), report-<time>.json (F8 or L3 + R3: the last 30 s of
  everything), trace-<time>.json.gz with "Record Chromium Trace" (a rolling
  Chromium trace of the last ~20 s with GPU and compositor work; open in Edge
  DevTools › Performance or ui.perfetto.dev). Newest 20 sessions / reports
  and 3 traces are kept.
- A hitch: a frame of max(20 ms, 2.5 × the frames just before it). Chromium
  paces an idle page at ~10 ms (sometimes 20) on a 360 Hz screen and runs
  compositor animations without it, so the page's frame rate alone isn't
  what's on screen; the trace's frame verdicts (presented / dropped) are.
- The debugging port (127.0.0.1:9334) opens at the next start while debug
  mode is on; the trace needs it.
- Performance Overlay: page frame rate, slowest frame, hitches, heap, CPU,
  GPU, host lag, and a frame-time graph (top left).
- Reading it: `node scripts/debug-summary.js` (newest session of the
  installed launcher), or give it a data folder, session, report or trace:
  each hitch with what Chromium says ran, what came just before, the native
  side's stalls and slow requests, and that second's CPU / GPU use by the
  launcher and other programs.

## Smoothness (hitch hunt with debug mode, 2026-11-29)

Scripted tours (keyboard, never Enter on a game tile) through every view,
with the user's visual settings (animated background, hero motion), plus a
"game" (stand-in exe) started and closed through the launcher. Before → after:

- Every move on Home: a 40-55 ms frame ~130 ms after the press. The hero
  swap decoded the 3840 × 1240 picture twice and scaled it on the main thread
  (createImageBitmap of an <img>). Now a worker (pictureworker.js via
  ui/pictures.js) loads, decodes, scales and reads the tint; the page shows
  the finished bitmap (bitmaprenderer canvas, same look).
- Home's captures card and the gallery's screenshot previews were full-size
  PNGs (14 MB each here): ~20 ms decodes the frame waited on, again each time
  Home came back. Now worker-made canvases (object-fit as before).
- Files (pictures, sounds, captures) went through the app protocol, which
  wry hands over on the main thread (SHCreateMemStream copy): 48 + 82 ms stalls
  opening the gallery, and main-thread work for every picture. Those folders
  are now served by WebView2 itself (SetVirtualHostNameToFolderMapping,
  https://<root>.ps5launcher.example/, protocol::FOLDERS; the pages' CSP
  allows them; stored data keeps app:// URLs).
- Settings' first frame built its light model (130,000 pixels): 22.8 ms.
  Now built in idle slices after start-up (lightbg.js).
- The home intro (after the welcome screen): 44 / 83-104 / 44 ms frames while
  the GPU painted the whole home screen in its first frames. Now the home
  screen is drawn behind the (opaque) welcome stage 1.5 s in (boot.css
  .views-ready); the intro runs at 360 fps. The cost is one frame early in
  the welcome screen.
- Back from a game (stand-in, 40 s in game): 6-11 hitches of 22-98 ms.
  1. Minimized, the window's client area is 160 × 28 and the WebView
     followed it: the page was laid out at that size and, back, laid out and
     painted again at full size (a 57 ms layout, ~90 ms of GPU work).
     winapi::keep_size_when_minimized drops that one WM_SIZE (Electron never
     resized its page there).
  2. The sleep asked WebView2 for low memory: Chromium dropped its caches
     and decoded pictures and rebuilt them on return. Without it: in game
     ~110-130 MB private instead of ~46-48 MB (it gets there over ~30 s; the
     same ~440 MB of GPU memory either way), and 1-2 hitches instead of
     6-11. Off now (testing builds: PS5GL_SLEEP=low).
  3. The audio graph is made in the first idle moment once the launcher is
     awake and focused again (made right away it was a 14-35 ms task in the
     return; made by the first press, that press took 38 ms).
  Now: one ~31 ms frame (the return itself); the first press 2.9 ms.
- Whole tour, release build: 2 frames of 20-21 ms left (were a dozen of 25-104 ms).

After the user's first debug report (2026-11-29):

- Holding down in the Library froze ~1 s now and then (report: one 1186 ms
  frame; reproduced on a copy of the user's library: 1186.2 ms). Every tile
  was an <img> of the full-size art (3840 × 1240 heroes, logos), decoded at
  full size, and Chromium "parks" decoded pictures it hasn't drawn for a
  while (ParkableImage: written to disk under a lock the next decode waits
  on; no switch turns it off). Now tiles are canvases filled by a pool of
  pictureworker.js workers (ui/pictures.js: 1-3 workers, scaled to the
  tile's size, lazy with a margin, a job dropped once its tile is gone,
  <img> as the fallback). 0-1 hitches instead of 10-15 holding down through
  the library; pixel diff against the <img> tiles: mean 1.4 / 255.
- Menu music on into a game's loading screen: the WinEvent hook can miss the
  window's first activation, so a game taking the foreground was "no change"
  and the page never heard it lost focus. games::recheck_focus reads the
  focus again after the window shows and 2.5 s after start-up; the music
  now stops 70 ms after the game takes the foreground.
- Quick menu's closing sound cut off in game, and its end played with the
  next opening sound: the overlay page was frozen (TrySuspend) the moment it
  hid. Now frozen 1.5 s after hiding (overlay::awake_window, sleep_gen), not
  if it shows again meanwhile.
- The welcome screen uses the Settings light rays (BootStage { rays: true }).
- "Close Game" now and then left the game running (user's report: Horizon
  Forbidden West, close took 5.6 s, no game end, closed fine the second
  time). The game's folder also holds CRS\crs-handler.exe, a windowless
  crash reporter running beside it. monitor.rs kept a game's program names
  in a HashSet (random order per launcher start), so it sometimes followed
  the helper: WM_CLOSE found no window, taskkill ended the helper, and the
  next tick found the game again under its own pid. Now the names keep
  folder order like the JS Set (files before sub-folders), and close()
  checks afterwards (tick_fresh) and closes the game again if it still runs
  under another process. Reproduced and fixed with a stand-in game plus a
  stand-in crs-handler (scratchpad crstest.js): old build, the game stayed;
  new build, closed in 0.5 s (normal start) or 5.6 s (helper followed).
  Debug mode notes gameFound (pid, image) and every close step.
- Closing a game from the quick menu left the focus with the game: the menu
  took it back from the launcher (its 400 ms loop) and, hidden, handed it to
  the window under it. overlay::release_focus stops the loop and the home
  screen gets the focus once the menu is hidden. The menu's reply to the
  close can arrive late (the hidden menu is frozen); quickmenu.js only
  closes the menu that asked.

Seen and left as they are: Chromium paces BeginFrames at ~9 ms for a page
that has nothing to draw and takes ~30 ms after input to reach 360 Hz again
(Electron the same); the animated background draws at 30 fps by design; the
first move after start-up does a ~7 ms full layout (once); the launcher holds
~440 MB of GPU memory while a game runs (resources, not smoothness).

## Updates (updater.rs)

- Setup copies (an uninstaller next to the exe): as Electron did. The
  release's `*Setup*.exe`, checked against latest.yml's sha512, run with
  `/S --updated --force-run`.
- Portable copies (a writable folder without an uninstaller): the release's
  `*win*.zip`, checked against its own latest.yml entry (no fallback to the
  setup's hash), unpacked to %TEMP%\PS5GameLauncher-update\portable. The
  install writes install.ps1 (log: install.log next to it): waits for the
  launcher to close, robocopy over the folder, removes files the new layout
  moved (old root-level licenses and icon), starts the exe with the same
  arguments. Tested end to end against a local release server (scratchpad
  updserver.js, `PS5GL_UPDATE_URL`, honoured only with --remote-debug).
- The install script starts with CREATE_NO_WINDOW (+ breakaway from the
  launcher's job when allowed). DETACHED_PROCESS PowerShell exits at once
  without running anything on this PC (Windows 11 26200), tested from the
  tool's job and from Explorer.
- Electron 1.2.3 → Rust: latest.yml keeps the setup first and at the top
  level, the asset name matches 1.2.3's pattern and the setup takes over its
  install in place (install test below). But 1.2.3 starts its install script
  as a detached PowerShell, which on this PC closes the launcher without
  installing (the DETACHED_PROCESS issue above). Not tried on another PC;
  running the downloaded setup by hand takes over the install.

## Behaviour checks against Electron (same profile, scratchpad scripts)

- parity.js / pdiff.js: 40 read-only API calls (state, storage, captures,
  downloads, sound packs + store, Steam search, friends, Discord state,
  volume / outputs / brightness / HDR / Bluetooth, file browser, emulators,
  theme music state) give the same answers, apart from live values and the
  engine versions. Found and fixed: util::dirname / basename treated a drive
  root unlike Node ("D:\" -> "." / "D:"), so Storage gave three shortcut
  games a whole drive as their folder and size (not deletable: the root
  check held) and the file browser could go "up" from a drive to ".".
  Unit test: util::tests::paths_like_node.
- scan.js / ldiff.js: a full scan from an empty library (Steam incl. owned
  games, Epic, Xbox, Ubisoft, shortcut folder) gives the same 60 games with
  every field equal but timestamps, and the same 229 artwork files. Found and
  fixed: programs' icons were 32 px (shell icon) instead of Electron's 48 px;
  now visually identical.
- Code review against the JS: discord.rs (voice, members, messages,
  notifications, chats, commands, servers, direct chats) matches; empty
  avatar hashes no longer make a URL. soundpacks.rs matches; a local pack's
  id is cleaned exactly like the JS regex now.
- Overlay over a (stand-in) game: quick menu opens from the suspended page,
  takes keyboard focus, closes with Escape; notifications show over the game.
- "Controller connected" after coming back: bridge.js notes the pads there
  when the page goes out of sight and, for 2 s after it comes back, lets a
  re-announcement of those pass quietly (new pads still show). Checked with
  a simulated pad (scratchpad padtest.js): the old pad is quiet, a new one
  and a later one show.
- Installer: installer-test.nsi runs the setup's string helpers
  (strings.nsh: Electron install folder from its uninstall command,
  substring search, registers kept): all 15 checks pass.

## Status

- [x] main.js core: windows, focus/minimize via WinEvent hook (no polling), sleep
      (procQos + WebView2 MemoryUsageTargetLevel low), pause, launch watch/cover,
      guide/share/pad/stick, passthrough/emulation, hotkeys, quit with OBS
      shutdown, every IPC channel
- [x] system, overlay, gamemonitor, launcher, library, scanner (+ owned Steam
      games, Epic v2), metadata, steamowned, steamfriends, steamdownloads,
      storage, files, gpu (+ --use-adapter-luid for WebView2), sgdb,
      emulators, encoders, obs (obs-websocket 5 over tokio-tungstenite),
      ytdlp, thememusic, updater, discord (+ voice channels / guilds / DMs),
      soundpacks
- [x] setup `<webview>`
- [x] windowed title strip
- [x] yt-dlp JavaScript runtime: the launcher's exe poses as Node 22 and runs
      the script in a worker of its page (jsruntime.rs)
- [x] single instance per data folder (as Electron's lock), not per app id
- [x] packaging: `npm run dist:rust` (scripts/build-rust.js ->
      dist/rust: setup, portable zip, latest.yml; the stage folder is the
      portable layout: the programs at the top, licenses\ and icons\ below,
      zipped with Windows' tar for standard / paths). src-tauri/installer/installer.nsi:
      Extras page (build/deps.ps1, + WebView2 when missing), per-user install
      that takes over the Electron install in place (same folder, exe and
      uninstaller names), `/S --updated --force-run` for the updater. Compiled
      and its contents checked; not yet installed on a PC (writes the Apps
      entry and shortcuts)
- [x] visual check of the main screens against Electron (cmp.js)
- [x] memory / CPU tuning (above)
- [x] fidelity review: discord.rs, soundpacks.rs, scanner folder scan,
      metadata, storage (see "Behaviour checks")
- [x] install test (2026-11-29, with the user's OK): Electron 1.2.3 installed
      silently into a scratch folder, then the Rust setup `/S --updated` over
      it: same folder, Electron's files, Apps entry and Software\<GUID> key
      gone, shortcuts kept; the installed exe runs (helper next to it).
      Uninstall removes folder, Apps entry and shortcuts. Fresh install too.
- [x] live checks with the user's setup (test profile): OBS captures with the
      stand-in (OBS 32.2.1 started hidden, replay buffer, clip and recording
      saved, same answers as Electron, OBS off when captures are turned off);
      Brawlhalla through the launcher (tracked, launcher hidden and asleep
      behind it at ~64 MB / 0.04% CPU, quick menu over the game, closed through
      the launcher, launcher back in front); controller passthrough on/off
      (HidHide and VIIPER ok, same as Electron); the user's Xbox pad (GameSir,
      XInput) detected and navigating normally; first-time tile / screen
      frame times measured equal to or better than Electron, and the user
      found it smooth in a hand test.
- [ ] the user checks these themselves (their choice, 2026-11-29): live
      Discord (their login; the code matches the JS and the state parity
      test passed) and Steam downloads (would download or update games;
      the downloads state parity test passed)
- Dropped on purpose: main.js's 100 ms "main process busy" timer (a wake-up
  10x a second forever; the Rust side has no GC pauses to catch) and the
  trace-startup Chromium trace (no contentTracing in WebView2).

# PS5 Game Launcher

**PS5 Game Launcher** is the official, free, open-source, controller-first game launcher for Windows with an authentic PS5-style interface: the welcome screen, home carousel, game hub, quick menu, in-game overlay, trophy system, and settings pages all look and move like the console. It unifies your Steam, Epic Games, Xbox / Game Pass, Ubisoft Connect, GOG Galaxy, shortcut folders, and 11 emulators into one fullscreen console home.

Built with Rust ([Tauri 2](https://tauri.app) on Windows' WebView2) and plain HTML, CSS, and JavaScript (no framework, no build step), plus a lightweight native helper for Windows system controls, DualSense telemetry, and zero-injection controller passthrough.

> Official repository: [github.com/arisqz/PS5-GameLauncher](https://github.com/arisqz/PS5-GameLauncher) · Official website: [arisqz.github.io/PS5-GameLauncher](https://arisqz.github.io/PS5-GameLauncher/)
>
> Not affiliated with or endorsed by Sony Interactive Entertainment. "PlayStation" and "PS5" are trademarks of Sony Interactive Entertainment Inc. Game artwork belongs to its respective owners.

**[Interactive Website & 1440p60 Demo →](https://arisqz.github.io/PS5-GameLauncher/)** · **[Download Latest Release →](https://github.com/arisqz/PS5-GameLauncher/releases/latest)**



https://github.com/user-attachments/assets/9f98dc72-2b6c-49bd-bf85-228bae20e089





![Home screen](docs/screenshots/home.png)

| Welcome screen | Quick menu |
| --- | --- |
| ![Welcome screen](docs/screenshots/welcome.png) | ![Quick menu](docs/screenshots/quick-menu.png) |
| **Game Library** | **Settings** |
| ![Game Library](docs/screenshots/library.png) | ![Settings](docs/screenshots/settings.png) |

## Features

- **Welcome screen**: a spotlight with drifting particles, "Welcome Back", and a row of users to pick from. Choosing a user clears the scene and the home screen builds itself: the tiles grow out of the middle, the game art fades in, and the top bar drops into place.
- **Home carousel**: the selected game tile is enlarged, its art fills the screen, and the logo, description, **Play Game**, **…** (options) and activity cards sit below it.
- **Game Library**: the last tile on the carousel, with Your Collection, Favorites, Media and Hidden tabs, ultrawide-aware adaptive grid columns (**Settings › Library › Layout**), sorting and filtering.
- **Trophies & Achievements**: full PS5 Trophy UI (Bronze, Silver, Gold, Platinum grades, Trophy Level, Game Hub card, full trophy list, and live in-game trophy pop-ups) for **Steam**, **GOG Galaxy**, **Epic Games** (via Legendary), **Achievement Watcher** local Steam-emulator files, **RPCS3** (PS3), **shadPS4** (PS4), and **RetroAchievements** (DuckStation, PCSX2, Dolphin).
- **Media Hub (4K60 YouTube TV & Spotify)**: watch YouTube TV up to 4K 60fps with captions, playback speed, and Quick Menu volume control, or browse and play your Spotify playlists and Liked Songs through official Spotify Connect OAuth.
- **Built-in PS5 Web Browser**: controller-driven floating browser with pointer navigation, zoom, clipboard copy/paste, and on-screen keyboard for in-app sign-ins and external links.
- **Appearance & Custom Designs**: choose classic PlayStation themes or build your own custom background, light rays, and particle colors in **Settings › System › Appearance**.
- **Quick menu** on the controller's Guide / PS button (or Home / F1): the current game, now playing, notifications, and panels for Sound, Screen, Bluetooth, Accessories, Party, Music, Power and more. **Customize** chooses what it shows.
- **In-game overlay**: the same quick menu on top of a running game, with **Close Game**. While it's open, games without anti-cheat are paused.
- **Captures (OBS)**: press Create / Share on your controller (DualSense or Xbox) to save recent gameplay clips, take screenshots, or record via OBS Studio in the background.
- **Continue**: when a game is running, Play becomes Continue and brings it back to the front. Only one game runs at a time.
- **Settings**: a two-pane page per category, PS5 style, over the animated theme background. It starts with a **User Guide** that walks through connecting Discord, setting up SteamGridDB artwork, and what to do when a monitor doesn't show up in Brightness.
- **Languages**: English, Deutsch, Español, Português, Français, Русский, Tiếng Việt, and 中文 (**Settings › System › Language and Font**). By default it follows the Windows language.
- **Windows controls**:
  - media playing anywhere on the PC, with cover art;
  - system volume and mute;
  - the **output device** (Windows playback device);
  - monitor brightness over DDC/CI, listed by monitor name;
  - Night Light;
  - Bluetooth: pairing, connecting and removing devices.
- **Party and Messages (Discord)**: see who's in your voice call, mute, deafen, leave, and set volumes. New DMs and mentions pop up as notifications (also over games), and **Messages** in the quick menu shows recent conversations with their latest messages. Discord's local API can't send messages, so **Reply in Discord** opens the conversation in Discord.
- **Notifications**: Settings › Notifications turns pop-ups on or off, sets how long they stay and whether they show a preview, and chooses per type (Discord, party, controllers, games, library, system) whether they always show, hide during games, or never show. While a game runs, pop-ups appear on top of it without taking focus.
- **Sound themes**: browse and download Steam Deck audio packs (UI sounds and menu music) from [deckthemes.com](https://deckthemes.com/packs?type=AUDIO) right in the launcher, or install a pack from a .zip or folder (Settings › Sound › Sound Theme).
- **Controller passthrough** uses [HidHide](https://github.com/nefarius/HidHide) and [VIIPER](https://github.com/Alia5/VIIPER) to send games a virtual controller that goes quiet while menus are open. See User Guide › Controller in Games.
- **Controller Layout** in Settings › Accessories lets you remap Xbox/XInput and DualSense/Edge controls and tune each stick and trigger. With passthrough active, use the D-pad to navigate while the pinned preview compares physical and mapped inputs. Press Options or Menu to test buttons and press it again to resume navigation. Square mode expands circular stick travel to the corners. Pick All Games for defaults or choose a game to customize its layout. The first edit copies the defaults for that controller family. Games set to use the real controller bypass layouts. Some GameInput games can still read a physical Xbox controller.
- **Focus effects**: the selected item gets a ring with a light travelling around it, a glint sweeps across it after a moment, and moving through a list sends a soft wave of light across the new row, like on the PS5.
- Synthesized UI sounds, an optional ambient music track, and an on-screen keyboard.

## Download

Get the latest build from the **Releases** page:

- `PS5-Game-Launcher-Setup-x.y.z.exe`: an installer with Start menu and desktop shortcuts. Recommended.
- `PS5-Game-Launcher-x.y.z-win-x64.zip`: no installation. Unzip it anywhere and run `PS5 Game Launcher.exe`.

It runs on Windows 10 and 11 (64-bit) and uses the Microsoft Edge WebView2 Runtime, which Windows 11 already has (the installer adds it when it's missing). Both the installed and the zip copy update themselves from **Settings › System › Software Update**. The builds aren't code-signed, so Windows SmartScreen may say *"Windows protected your PC"* the first time. Choose **More info › Run anyway**.

## Support the project

Your support helps me test more games, improve controller support, and fix bugs.

[![Buy Me a Coffee](docs/support/buymeacoffee.svg)](https://buymeacoffee.com/arisqz) &nbsp; [![Support on Patreon](docs/support/patreon.svg)](https://www.patreon.com/cw/PS5GameLauncher)

You can also help by [testing a beta](https://github.com/arisqz/PS5-GameLauncher/releases) or [reporting a bug](https://github.com/arisqz/PS5-GameLauncher/issues). When reporting a bug, include your launcher version, the steps you took, and what happened.

### Collect a diagnostic report

1. In **Settings → System → Debug**, enable **Debug Mode**. For stutters or rendering problems, also enable **Advanced Debug · Chromium Trace** and restart the launcher.
2. Reproduce the problem. While the launcher or its overlay has focus, press **F8** or **L3 + R3** immediately. This saves up to 30 seconds of recent activity. **Export Diagnostic Report** in Settings also saves a ZIP.
3. If the launcher closed unexpectedly while recording, reopen it and choose **Recover Interrupted Session**. This exports the last available log entries. A trace cannot be recovered after a crash.
4. Choose **Open Debug Logs**. Review the latest `PS5GL-Diagnostics-*.zip` before attaching it to a public issue. Include a cropped screenshot for visual bugs if useful. Keep raw logs and settings private.
5. Turn off debugging when finished. If you enabled Advanced Debug, restart to close the local Chromium debugging port.

Reports stay on your PC. They include system and display details, recent launcher actions, controller settings, errors, and a filtered browser trace when available. They do not include screenshots. The launcher keeps the five most recent ZIPs. If your version saves JSON only, mention that in the issue.

## Building from source

You need [Node.js](https://nodejs.org) 20 or newer and [Rust](https://rustup.rs) (stable, MSVC) on Windows.

```bash
npm install
npm run rust
```

- `npm run rust` (or `npm start`) builds and starts a debug build (it reads `renderer/` from disk, so a page reload picks up changes; DevTools protocol on port 9334). Add `-- -- --windowed` to start in a window instead of full screen.
- `npm run dist:rust` (or `npm run dist`) builds the release into `dist/rust/`: the installer, the portable zip and `latest.yml` (upload all three to a release; the in-app updater needs `latest.yml` for the checksums). The installer needs [NSIS](https://nsis.sourceforge.io) (its usual install folder, on PATH, in Tauri's or electron-builder's cache, or set `MAKENSIS`); without it you still get the zip. The release carries the PS5 files this PC has made (`main/localassets.json`) in a `ps5assets` folder next to the exe; they are never in git. Its copy (`scripts/release-assets.js`) leaves out the Explore tab's animated backgrounds and has the large PS5 sounds (menu music, boot sounds) as Ogg Opus at 256 kbps, encoded with Electron's Chromium, so run `npm install` first.
- The earlier Electron build still runs from the same `renderer/` with `npm run electron` / `npm run dist:electron`, but it is missing newer features (Wi-Fi, the web browser, Spotify, Xbox and others) and shows errors where they're used. Releases are the Rust build. `src-tauri/PORTING.md` describes how the two fit together.

The native helper (`main/native/syshelper.exe`) is compiled automatically from `syshelper.cs` before every build. It uses the C# compiler that ships with Windows, so no Visual Studio or .NET SDK is needed. To rebuild it by hand, run `npm run build:native`.

## Adding games

Games are discovered automatically across stores, folders, and emulators. All of them are rescanned at startup, and you can toggle each source in **Settings › Library**.

| Source | How it is found |
| --- | --- |
| **Shortcut folders** | **Settings › Library › Add Folder…** (or drag a folder onto the window). Picks up `.lnk`, `.url` (including `steam://rungameid/…`), `.exe`, `.bat` and `.cmd` files. A sub-folder without shortcuts is treated as an install folder, and the most likely game `.exe` inside it is used. |
| **Steam** | Reads the install path from the registry, then `libraryfolders.vdf` and every `appmanifest_*.acf`. Play time and last played come from your Steam `localconfig.vdf` (including non-Steam shortcuts from `shortcuts.vdf`). |
| **Epic Games** | Reads Epic Games Launcher `.item` manifests and supports background installs/updates and owned-library browsing via [Legendary](https://github.com/legendary-gl/legendary). |
| **GOG Galaxy** | Reads installed GOG Galaxy games from the Windows registry and offline achievements from `galaxy-2.0.db`. |
| **Xbox / Microsoft Store** | Finds installed game packages (PC Game Pass and Store games, the ones with a `MicrosoftGame.config`) through Windows. |
| **Ubisoft Connect** | Reads Ubisoft Connect's install list from the registry. |
| **Emulators (11)** | Scans ROMs and installed titles for RPCS3, shadPS4, PCSX2, DuckStation, Dolphin, Cemu, Ryujinx, Eden, Azahar, Vita3K, and Switch 2 emulators configured in **Settings › Library › Emulators**. |

You can also drag and drop shortcuts or executables anywhere on the window.

### Artwork

For each game the launcher looks up the matching Steam app (directly for Steam games, otherwise by searching the Steam store by name). From it, it downloads:

- the hero (the full-screen background);
- the logo;
- the banner and box art;
- the description, developer, publisher, release date and screenshots.

These come from Steam's public store API and CDN, so no account or key is needed.

Optional: add a free [SteamGridDB](https://www.steamgriddb.com/profile/preferences/api) API key in **Settings › Library › Artwork**. It gives better art for games that aren't on Steam.

If a game matched the wrong title, use **… › Change Artwork › Find on Steam…** to pick the right one. You can also set a custom tile, background or logo from an image file.

## Controls

| Action | Controller (Xbox / PlayStation) | Keyboard |
| --- | --- | --- |
| Move | D-pad / left stick | Arrow keys |
| Select | A / ✕ | Enter |
| Back | B / ○ | Esc / Backspace |
| Options (…) | Menu / Options | O or right-click |
| Quick menu | Guide / PS button | Home or F1 |
| In-game overlay | Guide / PS button | Ctrl+Alt+Home |
| Switch Games / Media tab | LB / RB, L1 / R1 | Q / E |
| Search | — | S |
| Full screen | — | F11 |

The mouse works too: click to select, the wheel scrolls the carousel, and right-click opens options.

## Users

The welcome screen lists your users. **Add User** creates another one, and **Options** on a user lets you rename it, choose a picture, change its colour or delete it. Users only have their own name and picture; games and settings are shared. You can turn the welcome screen off in **Settings › System**.

## When a game starts

**How games are started.** The launcher starts games as directly as each store allows:

- **Xbox / Microsoft Store:** Windows starts the game package itself, so the Xbox app doesn't open. Windows still checks for game updates first, and shows its own update window when one is needed.
- **Steam:** `steam.exe -silent -applaunch` starts the game. Steam has to run for its games, but it stays hidden in the tray and its window never opens.
- **Epic Games:** Epic's silent launch. The Epic launcher runs in the background without showing a window, so games still get their Epic sign-in.
- **Ubisoft Connect:** through Ubisoft Connect, which Ubisoft games need.
- **Shortcuts and executables:** started directly.

Each Steam, Epic or Ubisoft game also has **… › Launch Method**: *Automatic*, *Directly* (the game's own executable, without its store) or *Through the store*. **Settings › System › Game Launch › Start Games Directly** makes *Automatic* start Epic games that run offline directly. Online games usually need their store for sign-in, and some games restart themselves through their store. Fully direct Epic starts with sign-in, like Heroic does, would need you to log in to Epic inside the launcher; that isn't supported.


**Settings › System › Game Launch** chooses what the launcher does: minimize, stay open, or close. It waits until the game's window is actually on screen, so you never drop to the desktop while a game is still loading. When the game closes, the launcher comes back to the front (this can be turned off).

Many multiplayer games first show a small anti-cheat window (Easy Anti-Cheat, EA Javelin, BattlEye). Those don't count as the game. The Starting… screen stays on top until the real game window is up, so the anti-cheat window opens behind it. If something else needs you meanwhile, such as a store sign-in, an update or an anti-cheat error, the Starting… screen steps aside after a few seconds. Press Back to close it at any time.

## The native helper

The things the web view can't do on its own are handled by `main/native/syshelper.exe`, a small C# program that talks to the app over stdin/stdout:

- **Media:** Windows media sessions, the same source as the volume flyout.
- **Volume and output device:** Core Audio. Choosing an output device makes it the Windows default playback device.
- **Brightness:** DDC/CI, with WMI for laptop panels.
- **Night Light:** the same setting Windows' own toggle writes.
- **Bluetooth:** the Windows radio, pairing and audio-connection APIs.
- **Controllers:** the Guide / PS button, read passively through XInput and HID.
- **Games:** finding the running game, pausing it while a menu is open, bringing it to the front, and closing it.

If brightness shows "Not supported", turn on **DDC/CI** in your monitor's on-screen menu. It also doesn't work through some docks and KVM switches.

## In-game overlay

The overlay is a separate, transparent, always-on-top window. It is **not injected into the game**, and it never reads game memory or opens a handle to the game's process:

- the Guide button is read the way any controller utility reads it;
- the running game is found from the Windows process list;
- **Close Game** asks the game's windows to close, the same as clicking ✕, and ends the game only if it is still running five seconds later.

It shows over borderless and windowed games, and over most "fullscreen" games on Windows 10/11. Games in true exclusive fullscreen may minimize while it's open.

**Pausing.** Windows has no safe way to stop a game from reading the controller. So while a menu is in front of a running game, the launcher suspends the game's process and resumes it when you return. Games are never paused when:

- the game folder contains **anti-cheat** files (Easy Anti-Cheat, BattlEye, …);
- the game is **connected to a server** at that moment;
- the game started **less than 15 seconds** ago.

You can change this per game (**… › Pause in Menus**) or turn it off in Settings. If the launcher ever crashes, the helper resumes the game before it exits.

**Games that keep reacting to the controller.** While the menu is open, the overlay holds keyboard and window focus, so games that only read input while they are in front stop reacting. Some games read the controller even in the background. If such a game isn't paused (anti-cheat, online, or Pause in Menus set to Never), it still receives button presses: Windows has no way to hide a controller from one program without a driver. For emulators, use their own option to pause when the window is in the background, if they have one.

If the Guide button does nothing in games, check that Steam Input or the Xbox Game Bar isn't capturing it.

If Rocket League ignores a virtual Xbox controller, choose **Options › Controller › Virtual Controller › DualShock 4** on its tile before starting the game. This keeps the physical Xbox layout, including square stick output, and sends it through a virtual DualShock 4. It works around a hidden physical pad occupying the first XInput player slot. Expect PlayStation button prompts in the game.

## Discord party setup

Discord only lets an application control your voice if you own that application, so you create your own once. It's free and takes about two minutes.

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**. Any name works.
2. Under **OAuth2**, copy the **Client ID**, reset and copy the **Client Secret**, and add the redirect `http://localhost`.
3. In the launcher, go to **Settings › Users and Accounts › Discord**, enter both values, and choose **Connect to Discord**.
4. Accept the **Authorize** prompt in Discord.

The secret and the sign-in token are stored encrypted for your Windows account.

## Your data

Settings, the library, cached artwork and profile pictures are kept in `%APPDATA%\PS5 Game Launcher`. **Settings › Storage** opens the folder.

If you used the launcher when it was still called *ClaudeLauncher*, its data folder is moved over automatically the first time you start this version.

## Troubleshooting

- **Nothing happens when I start it.** Check Task Manager for a running `PS5 Game Launcher.exe`. Only one copy runs at a time, and starting it again brings the running one to the front. If your antivirus quarantined `syshelper.exe`, restore it or add an exception. Media, volume, brightness, Bluetooth and the overlay need it.
- **"Windows protected your PC."** The builds aren't signed. Choose **More info › Run anyway**.
- **The window is off-screen or too big.** Press F11 to switch between full screen and a window.

## Project layout

```
src-tauri/            the launcher (Rust, Tauri 2)
  src/main.rs         windows, focus, sleep, launching and pausing games
  src/ipc.rs          every call the pages make (same channel names as main/)
  src/<name>.rs       one file per main/<name>.js (library, scanner, monitor, overlay, updater, …)
  installer/          the NSIS setup (takes over an Electron install in place)
main/                 Electron main process (the earlier build; native/ is shared)
  main.js             window, app:// protocol, IPC, launching and pausing games
  library.js          scanning → merge → metadata/artwork pipeline
  scanner.js          shortcut folders, Steam, Epic
  metadata.js         Steam store search, assets, SteamGridDB, downloads
  launcher.js         starting games
  gamemonitor.js      finds the running game, play time, closing games
  overlay.js          the in-game overlay window (and pop-ups over games)
  soundpacks.js       sound themes: deckthemes.com browsing, download, unzip
  system.js           bridge to native/syshelper.exe
  discord.js          Discord voice control over Discord's local RPC pipe
  vdf.js              Valve KeyValues parser
  native/             syshelper.cs + build.cmd
renderer/
  index.html          the launcher
  overlay.html        the in-game overlay (js/overlay.js)
  css/                base, home, library, settings, quickmenu, overlays, boot
  js/app.js           router, input routing, settings → UI
  js/views/           boot (welcome), home, library, hub, settings (+ guide), quickmenu, search, sound store
  js/ui/              dialogs, on-screen keyboard, tiles, hero art, boot stage, toasts, Discord chat
  js/input.js         keyboard / gamepad / mouse → actions
  js/i18n.js          translations (js/locales/: de, es, fr, pt)
  js/system.js        media, volume, output device, brightness, Bluetooth state
  js/profiles.js      users on the welcome screen
  js/sound.js         synthesized UI sounds and ambient music
scripts/
  build-native.js     compiles the native helper when needed
  build-rust.js       the release: setup, portable zip, latest.yml
```

## Translations

Interface text is written in English in the code and looked up by its English wording in `renderer/js/locales/<code>.js`. Anything without a translation falls back to English. To add a language, copy one of the locale files, translate the values, and add it to `TABLES` and `LANGUAGES` in `renderer/js/i18n.js`.

## Contributing

Pull requests are accepted for **bug fixes only** — no UI changes, visual tweaks, or new UI features. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR.

## License

The [3D controller models](renderer/assets/controllers/CREDITS.md) by Taohid Animation and Rusfort are licensed separately under CC BY 4.0.

[GNU AGPLv3](LICENSE) — Copyright © 2026 Aris. Any modified distribution or network/web-hosted derivative must retain copyright attribution and disclose its complete source code under AGPL-3.0.

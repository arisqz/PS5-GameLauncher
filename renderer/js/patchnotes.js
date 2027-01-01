// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// What changed in each version, for the full-screen What's New after an
// update (ui/whatsnew.js; app.js shows it once per version, after the cold
// boot, to someone who updated). Only versions with notes here get one.
// The text is English, translated like the rest of the interface (t()).

export const NOTES = {
  '2.0.7': {
    from: '2.0.5',
    summary: [
      ['Happy New Year, everyone!', 'Thank you for sharing your ideas, testing updates, and helping fix bugs. Wishing you a great year of games with friends and family!'],
      ['Back to your game', 'Hold Guide to go Home, then choose Continue. We fixed delayed controller input and launcher music that could keep playing over your game.'],
      ['More games and trophies', 'Launch your GOG Galaxy games, see playtime for non-Steam shortcuts, and earn trophies from more sources.'],
      ['Make Home your own', 'Choose monochrome or platform colors for the new badges, follow your Steam Store preferences, and open Downloads from notifications.'],
    ],
    sections: [
      {
        id: 'controls',
        icon: 'gamepad',
        title: 'Games and controllers',
        items: [
          ['Guide and Continue', 'Switching between Home and a game repeatedly could leave the controller unresponsive until you reopened the Quick Menu. Continue now restores input and silences launcher music.'],
          ['Close Game', 'Close Game goes straight to the closing screen from Home or the in-game Quick Menu. Save your progress first. The launcher no longer asks for confirmation.'],
          ['DualSense over Bluetooth', 'Choose 250 Hz, 500 Hz, or Unlimited for stick, trigger, and motion updates during controller passthrough. The measured polling rate is shown separately.'],
          ['Guide button and Windows 10', 'You can choose whether pressing Guide brings the launcher to the front. We also fixed Continue on older Windows 10 builds where the game window could stay minimized.'],
        ],
      },
      {
        id: 'stores',
        icon: 'download',
        title: 'Library, stores, and trophies',
        items: [
          ['GOG Galaxy', 'Find and launch installed GOG Galaxy games from your library and manage them in Storage.'],
          ['More trophy sources', 'Get trophy pop-ups for supported GOG Galaxy and Epic Games titles and games tracked by Achievement Watcher.'],
          ['Steam shortcuts', 'The launcher now reads playtime and last played dates for non-Steam games added to Steam.'],
          ['Steam Store preferences', 'Open Settings › Users and Accounts › Linked Platforms › Steam to follow your content filters, excluded tags, and ignored games. Sign-ins and preferences stay separate for each profile and Steam account.'],
        ],
      },
      {
        id: 'home',
        icon: 'check',
        title: 'Home and Quick Menu',
        items: [
          ['Platform badges', 'Badges now appear before game titles. Choose Monochrome or Platform Colors in Settings › Home Screen › Layout › Platform Badge Style.'],
          ['Downloads', 'Open a download from its notification to check progress. The full-screen Downloads view now uses the Settings layout, and the Quick Menu highlights the full width of the selected tab.'],
          ['Search and artwork', 'Go back from a search result to pick up where you left off. We also fixed game logos disappearing from the game hub.'],
          ['Languages', 'Thai is now available, and more of the interface is translated into Russian.'],
        ],
      },
    ],
  },
  '2.0.5': {
    from: '2.0.2',
    summary: [
      ['YouTube TV in 4K60 & Spotify Playlists', 'Watch YouTube TV at up to 4K 60fps with captions, playback speed and Quick Menu volume, and browse/play Spotify playlists from Quick Menu › Music.'],
      ['PS5 Trophies & Profiles Overhaul', 'Full PS5 trophy cards, Bronze–Platinum grades, Trophy Level & rank badges, plus profile login passcodes and personal collections.'],
      ['Ultrawide Grid Columns & Home Pinning', 'Game Library and Steam Store automatically expand for 21:9/32:9 monitors (or pick 5–12 columns), plus pin games on Home and hide titles.'],
      ['Xbox Mode, Wi-Fi, Epic & Emulators', 'Auto-open in Windows Xbox Mode, manage Wi-Fi, get Epic descriptions & Legendary uninstall, plus Vita3K, Azahar and virtual DS4 audio fixes.'],
    ],
    sections: [
      {
        id: 'media',
        icon: 'music',
        title: 'YouTube TV & Spotify',
        items: [
          ['YouTube TV App (4K60, Captions & Speed)', 'Launch YouTube TV directly from the Media tab in an isolated session with verified uBlock Origin Lite and ad-slot filtering. Full 1440p60 and 4K (2160p60) playback, captions, playback speed, shoulder/trigger media keys and Quick Menu volume control are all supported.'],
          ['Smooth Quick Menu Over YouTube', 'Opening the Quick Menu over YouTube now pre-freezes the frame via fast JPEG capture so the full PS5 slide-up animation plays smoothly without stutter, and YouTube appears in the Quick Menu bar to Resume, adjust volume or Close App.'],
          ['Spotify Web API & Connect', 'Sign in with OAuth 2.0 PKCE under Settings › Users and Accounts › Spotify to browse Liked Songs and your playlists right inside Quick Menu › Music and start playback via Spotify Connect (playback control requires Spotify Premium).'],
          ['Built-in PS5 Web Browser', 'Web links in Settings (RetroAchievements, Steam API Key, Spotify/Discord Developer Portals, SteamGridDB, GitHub, etc.) now open in a PS5-style built-in browser over the launcher with full controller pointer, on-screen keyboard, zoom (L3/R3), reload (△) and clipboard copy/paste support.'],
        ],
      },
      {
        id: 'trophies',
        icon: 'sparkle',
        title: 'Trophies, Profiles & Customization',
        items: [
          ['PS5 Trophy System Overhaul', 'Bronze, Silver, Gold and Platinum grades, PS5 Trophy Level (1–999) and rank badges, rarity pyramids, redesigned Game Hub trophy cards, horizontal Game Trophy pages with sort/grade filters & hidden-trophy reveal, and a library-wide Profile › Trophies overview.'],
          ['Ultrawide & Custom Grid Columns (#56)', 'Set Settings › Library › Layout › Grid Columns to Automatic (expands cleanly on 21:9 and 32:9 monitors while keeping the standard 16:9 layout) or pick 5–12 columns manually for both Game Library and Steam Store.'],
          ['Profiles, Passcodes & Collections', 'Protect profiles with a PS5-style 4-digit login passcode (with a static non-revealing keypad), link Steam accounts, organize games into personal collections, pin games on Home, pick custom theme colors and optionally hide Home game titles (#42).'],
        ],
      },
      {
        id: 'stores',
        icon: 'download',
        title: 'Stores, Emulators & Capture',
        items: [
          ['Epic Games Descriptions & Uninstall', 'Epic Games titles now fetch official store descriptions and metadata automatically and can be uninstalled directly from Options › Delete or Settings › Storage via Legendary.'],
          ['Store Trailers & Batch Move', 'Watch Steam trailers on Store pages and move multiple standalone PC games between drives in Settings › Storage.'],
          ['Vita3K, Azahar & PlayStation Scanning', 'Added Vita3K (PS Vita) and Azahar (3DS) emulator support alongside improved PlayStation scan filtering and launch diagnostics (#53).'],
          ['OBS Capture Modes & Recovery', 'Added OBS capture mode controls and automatic replay buffer recovery.'],
        ],
      },
      {
        id: 'system',
        icon: 'check',
        title: 'System, Controllers & Fixes',
        items: [
          ['Windows Xbox Mode & Wi-Fi', 'Opt-in listener to open full screen when Windows enters Xbox Mode, plus built-in Wi-Fi management and Guide button conflict checks in Settings.'],
          ['Virtual DualShock 4 Audio Fix', 'Disabled unused virtual DualShock 4 audio endpoints and restored Windows default Playback/Recording devices so switching to virtual DS4 never steals system audio.'],
          ['Controller & Overlay Reliability', 'Added DualSense native fallback (#54), waited for virtual controller mute confirmation before opening the in-game Quick Menu (#55), fixed white-square artwork glitches, retried late album art (#50) and fixed Simplified Chinese Xbox/Game Pass fallback (#49).'],
        ],
      },
    ],
  },
  '2.0.2': {
    from: '2.0.1',
    summary: [
      ['Full Controller Layout Editor', 'Remap buttons, sticks, square/cross dead zones, response curves and triggers per game for DualSense & Xbox.'],
      ['PC Game Pass in the Store', 'Browse & download PC Game Pass games directly through the Microsoft Store with zero sign-in required.'],
      ['Social & Quick Menu Overhaul', 'Unified light-mat Social tab, smoother Steam Friends scrolling and inline PS5 sliders for Discord volumes.'],
      ['Xbox & Store Reliability', 'Bundle downloads, stuck-queue dependency detection, QR Device Code sign-in and Player 1 slot reclaim.'],
    ],
    sections: [
      {
        id: 'highlights',
        icon: 'sparkle',
        title: 'Highlights',
        items: [
          ['Profiles and Collections', 'Set a local login passcode, link Steam accounts and organise games in personal collections.'],
          ['YouTube', 'Launch YouTube directly from its app tile on the Media tab.'],
          ['Store, Storage and Capture', 'Watch Steam trailers, move multiple standalone PC games and retry OBS replay startup. Includes work adapted from ByTiku’s fork in issue #52.'],
          ['Controller Layout Editor', 'Full button remapping, stick dead zones (Circle, Cross, Square), anti-dead zone, custom response curves, outer-ring commands and trigger thresholds — configurable globally or per game for both DualSense and Xbox controllers, with a live visual tester.'],
          ['Zero-Login PC Game Pass Store', 'Browse Most Popular, Recently Added, Leaving Soon, Coming Soon and All PC Game Pass titles directly in the Store tab (and Store Search) and download them straight through Windows’ Microsoft Store service without signing in.'],
          ['Social & Discord Quick Menu Overhaul', 'Unified the Social tab with the Quick Menu’s PS5 light-mat panel, smoothed Steam Friends scrolling, aligned focus rings, animated Search Friends transitions and replaced Discord volume pop-ups with inline PS5 sliders.'],
          ['What’s New in Explore', 'The Explore What’s New card now summarizes the latest release and opens the full interactive patch notes viewer.'],
        ],
      },
      {
        id: 'controllers',
        icon: 'fAccessories',
        title: 'Controllers & Passthrough',
        items: [
          ['Xbox Virtual DualShock 4 & Slot 1 Reclaim', 'Xbox / XInput controllers can now output as virtual DualShock 4 (great for games that need HID or ignore secondary XInput slots) or reclaim Player 1 (Slot 1) cleanly on reconnect, with newly enumerated HID children automatically hidden by HidHide.'],
          ['Live Layout Preview', 'Preview physical vs. remapped stick travel, dead zone shapes and trigger pulls in real time under Settings › Accessories › Controller Layout.'],
          ['Clean Menu Unmute', 'Sticks mapped to commands and customized trigger thresholds now suppress held inputs cleanly when closing the Quick Menu.'],
        ],
      },
      {
        id: 'xbox',
        icon: 'download',
        title: 'Xbox & PC Game Pass',
        items: [
          ['Direct Store Bundle Expansion', 'Microsoft Store bundles (like Minecraft: Java & Bedrock Edition) are now expanded into their installable PC packages automatically instead of failing.'],
          ['Stuck-Queue & License Detection', 'Pre-checks Store install eligibility and detects installs stuck behind failed Windows dependencies so you get clear feedback instead of waiting forever.'],
          ['Controller-Friendly QR Sign-In', 'Optional Xbox Live sign-in now supports OAuth Device Code flow with an offline QR code and short code for phone approval.'],
        ],
      },
      {
        id: 'fixes',
        icon: 'check',
        title: 'UI, Artwork & Fixes',
        items: [
          ['Refreshed Store & Explore Tiles', 'Matched Home’s Store and Explore tiles to Game Library’s translucent PS5 tile style with a redesigned Store bag emblem.'],
          ['No Cold-Boot Audio Overlap', 'Equipping built-in PS5 or 30th Anniversary sound packs no longer overlaps cold-boot audio during manual launches.'],
          ['Screen Quick Menu Alignment', 'Aligned the Night Light toggle’s height and focus bar with Full Screen and the other Screen controls.'],
          ['Smarter SteamGridDB Caching', 'Cached SteamGridDB proxy metadata locally (7-day TTL) so bulk artwork refreshes are faster and lighter on requests.'],
          ['License & Attribution', 'Updated to AGPL-3.0-only with SPDX headers across the codebase and added Community links in Settings › About.'],
        ],
      },
    ],
  },
  '2.0.1': {
    from: '2.0.0',
    summary: [
      ['Performance & Lower RAM', 'Reduced idle memory, smoother scrolling and faster wake-up.'],
      ['Emulator Trophies & Logos', 'RetroAchievements & emulator trophies plus crisp logos.'],
      ['DualSense & Xbox Controls', 'Mic mute controls Discord, instant battery toast, Xbox Share button.'],
      ['New Languages', 'Added Vietnamese, Chinese and Russian localizations.'],
    ],
    sections: [
      {
        id: 'highlights',
        icon: 'sparkle',
        title: 'Highlights',
        items: [
          ['Performance & Lower RAM', 'Trimmed background memory usage, reduced idle polling and tightened animations across Home, Library and overlays.'],
          ['Emulator Achievements', 'Added achievement tracking and trophy pop-ups for supported emulators, plus high-quality emulator logos in Settings.'],
          ['New Languages', 'Added full Vietnamese, Simplified Chinese and Russian translations alongside existing languages.'],
          ['Controller Polish', 'DualSense mic mute toggles Discord mute when in a call, battery status pops up right after Home loads, and Xbox Share opens Captures.'],
        ],
      },
      {
        id: 'controllers',
        icon: 'fAccessories',
        title: 'Controllers & Audio',
        items: [
          ['DualSense Mute for Discord', 'Pressing the DualSense mute button mutes and unmutes your mic in an active Discord voice call.'],
          ['Instant Battery Notification', 'Controller battery level pops up right after the Home build-in finishes, with its notification sound.'],
          ['Xbox & GameSir Share Button', 'Dedicated Share buttons on licensed Xbox controllers now open the Capture menu just like DualSense Create.'],
          ['Default Light Haptics', 'Menu haptics now default to Light for a subtler feel out of the box, and manual launches no longer play the cold-boot sound.'],
        ],
      },
      {
        id: 'emulators',
        icon: 'trophy',
        title: 'Emulators & Library',
        items: [
          ['Emulator Achievements', 'Track unlocked trophies for supported emulators directly alongside your Steam achievements.'],
          ['High-Quality Emulator Logos', 'Every emulator in Settings now displays its crisp official logo, and Kyty is correctly labelled PS5.'],
          ['Refreshed Home Tiles', 'Explore and Steam Store tiles now match Game Library’s translucent PS5 tile style.'],
          ['Explore Patch Notes', 'The What’s New card in Explore now shows a summary of the latest changes and opens the full patch notes.'],
        ],
      },
      {
        id: 'fixes',
        icon: 'check',
        title: 'Fixes & Polish',
        items: [
          ['Social & Discord Call UI', 'Unified Social with the quick menu’s light-mat panel, smoothed Steam Friends scrolling, aligned focus rings and upgraded Discord volumes to inline PS5 sliders.'],
          ['Screen Quick Menu', 'Aligned the Night Light row height and focus bar with the other Screen toggles.'],
          ['Bug Hunting & Stability', 'Fixed dozens of UI edge cases, focus leaks, launch hiccups and audio overlap issues.'],
        ],
      },
    ],
  },
  '2.0.0': {
    from: '1.3.0',
    sections: [
      {
        id: 'highlights',
        icon: 'sparkle',
        title: 'Highlights',
        items: [
          ['The PS5, from Its Own Code', 'Particles, light, focus, sounds and animations are rebuilt from the PS5’s own shaders, layouts and timings.'],
          ['PS5 Files in the Download', 'The SST font and the PS5’s icons, sounds, music and backgrounds now come with the launcher.'],
          ['Steam Store', 'Browse Steam the way you browse PlayStation Store: Latest, Collections, Deals, Browse and Search.'],
          ['Trophies', 'Your Steam achievements as PS5 trophies: on Home, in the game hub, in a full list and as pop-ups.'],
          ['Epic Games, Complete', 'Epic games you own show in your library even when they aren’t installed, and their downloads show live.'],
          ['A PS5 Start-Up', 'The PS5’s cold boot when Windows starts the launcher, and Home building itself in after you pick a user.'],
        ],
      },
      {
        id: 'startup',
        icon: 'power',
        title: 'Start-Up',
        items: [
          ['Cold Boot', 'When Windows starts the launcher, the PS5’s start-up plays: the particles gather, the light comes up and you’re asked to press the PS button, with the PS5’s chime and music. Settings › System › Startup turns it off.'],
          ['Home Builds In', 'After you pick a user, Home puts itself together as on the PS5: the row, the top bar and the game’s art come in one after another.'],
          ['Controller Battery', 'Once Home is up, your controllers’ battery levels pop up under the clock.'],
          ['Waking and Leaving', 'Waking your PC with the launcher open plays the PS5’s rest mode sound, and Exit Launcher plays its log-out sound.'],
        ],
      },
      {
        id: 'look',
        icon: 'palette',
        title: 'Look and Feel',
        items: [
          ['Particles and Light', 'The background light and particles follow the PS5’s own presets in every design: on Home, in Settings, on the welcome screen and in the setup.'],
          ['Focus', 'The focus has the PS5’s colours and drifting light, and pressing ✕ presses it in the way the PS5 does.'],
          ['The Launch Ripple', 'Starting a game sends out the PS5’s own ripple. Continue on a running game ripples out of the button with the game’s picture.'],
          ['30th Anniversary Designs', 'Pick a PlayStation, PS2, PS3 or PS4 design in Settings › System › Appearance. Each changes the light, colours, particles, art and cursor sounds.'],
          ['Text and Panels', 'Text uses the PS5’s sizes and weights, and menus, pop-ups and the quick menu sit on the PS5’s panels.'],
        ],
      },
      {
        id: 'home',
        icon: 'fHome',
        title: 'Home and Trophies',
        items: [
          ['Game Row', 'Tiles have the PS5’s sizes, spacing and corners, and the background art changes over with the PS5’s own swap.'],
          ['Game Page', 'Pressing down from Play raises the game’s page as on the PS5. After a move, the logo and Play come back in on the PS5’s timing.'],
          ['Explore', 'Explore’s widgets follow the PS5’s Welcome Hub, with its backgrounds to choose from.'],
          ['Trophies', 'A game’s achievements show in a trophy box on Home and in the game hub, with the progress you’ve made.'],
          ['Trophy List', 'Sort by Recently Unlocked or Rarest First. Hidden trophies stay hidden until you unlock them, and each shows how many Steam players have it.'],
          ['Trophy Pop-Ups', 'Unlocking an achievement shows the PS5’s trophy pop-up, with its sound.'],
        ],
      },
      {
        id: 'store',
        icon: 'bag',
        title: 'Steam Store',
        items: [
          ['Laid Out Like PlayStation Store', 'Latest, Collections, Deals and Browse along the top, with Search beside them. Settings › Home Screen › Show Steam Store puts its tile next to Explore.'],
          ['Game Pages', 'Art, price, pictures, editions, add-ons and details. Games you own say In Your Library.'],
          ['Deals and Release Dates', 'Deals show everything that’s on sale, and upcoming games show their date the way the developer set it.'],
          ['Buying Stays in Steam', 'Buying opens the game’s page in the Steam app. Free games and games you own download like the rest of your library.'],
        ],
      },
      {
        id: 'library',
        icon: 'download',
        title: 'Library and Downloads',
        items: [
          ['Game Library', 'The library has been reworked: its section shows as you move to it, with clearer grid icons.'],
          ['Options Menu', 'A game’s Options menu follows the PS5’s: Close Game first while it’s running, then Rename and Delete, then the launcher’s own options.'],
          ['Your Epic Games', 'Epic games you own but haven’t installed are in your Game Library, read from the Epic Games Launcher without signing in. Download opens Epic’s install window.'],
          ['Live Epic Downloads', 'Epic installs and updates show in Downloads, on the game’s tile and in the quick menu, with progress, speed and time left, like Steam’s.'],
          ['File Browser', 'The file browser opens as a window over the dimmed screen, with new animations.'],
        ],
      },
      {
        id: 'menus',
        icon: 'qmBell',
        title: 'Menus and Notifications',
        items: [
          ['Notifications', 'Rebuilt on the PS5’s templates: its sizes and layouts, round pictures for people, and the PS button on notifications you can open.'],
          ['When They Show', 'Notifications wait for Home and sit under the clock while Home’s top row is showing. Display Time goes from Short (3 s) to Extra Long (20 s).'],
          ['Quick Menu', 'Looks and moves like the PS5’s control center, with its cards and a music card with a seek bar and playback buttons.'],
          ['Profile and Power', 'The profile menu opens as on the PS5, and Switch User goes back to the welcome screen. Power options come in the PS5’s order, each with a description.'],
          ['On-Screen Keyboard', 'The PS5 keyboard’s sizes and focus, Shift and Caps Lock as on the PS5, and its error sound.'],
          ['Settings', 'Settings follow the PS5’s order and names, with a description on every option, and messages use the PS5’s wording.'],
        ],
      },
      {
        id: 'sound',
        icon: 'fSound',
        title: 'Sounds and Haptics',
        items: [
          ['The PS5’s Sounds', 'Menus, dialogs, notifications, the keyboard and trophies play the PS5’s own sounds, at the moments the PS5 plays them.'],
          ['Music', 'The start-up screens play the PS5’s own start-up music, and Home can play the PS5’s home screen music (Settings › Sound › Home Screen Music).'],
          ['30th Anniversary Sounds', 'The PS1 to PS4 cursor, accept and back sounds, as sound themes of their own.'],
          ['Menu Haptics', 'DualSense controllers feel moves and presses in the menus, as on the PS5.'],
        ],
      },
      {
        id: 'fixes',
        icon: 'check',
        title: 'Fixes',
        items: [
          ['Profile Pictures', 'Custom profile pictures show again instead of the default one.'],
          ['Quick Menu Icons', 'The quick menu’s icons no longer shift by a pixel when the focus leaves them.'],
          ['Notifications at Start-Up', 'Notifications no longer cover the start-up screens or the user select. "Updating library" waits until Home is up.'],
        ],
      },
    ],
  },
};

/** This version's notes, or null. */
export function notesFor(version) {
  return NOTES[version] || null;
}

/** Notes for this version, or the newest entry in NOTES when none matches. */
export function latestNotes(version) {
  if (version && NOTES[version]) return { version, notes: NOTES[version] };
  const keys = Object.keys(NOTES);
  if (!keys.length) return null;
  return { version: keys[0], notes: NOTES[keys[0]] };
}

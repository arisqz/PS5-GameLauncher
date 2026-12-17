// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// What changed in each version, for the full-screen What's New after an
// update (ui/whatsnew.js; app.js shows it once per version, after the cold
// boot, to someone who updated). Only versions with notes here get one.
// The text is English, translated like the rest of the interface (t()).

export const NOTES = {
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

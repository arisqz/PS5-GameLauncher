// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Settings › User Guide: step-by-step help for the setups that need a few
// clicks outside the launcher. Rendered by the settings view ('step' items).

import { api, state } from '../state.js';
import { addGameFolder } from '../ui/filebrowser.js';
import { openBrowser } from '../ui/browser.js';

const step = (n, label) => ({ type: 'step', n, label });

export function guideCategory(router) {
  const linux = state.info.platform === 'linux';
  const go = (category, section) => () => router.open('settings', { category, section });
  const external = (url, title) => linux ? api.openExternal(url) : openBrowser(url, { title });
  return {
    id: 'guide',
    readable: true,
    label: 'User Guide',
    icon: 'fGuide',
    desc: linux ? 'Games, controllers, sound and desktop settings' : 'How to set up Discord, artwork, brightness and more',
    sections: [
      {
        label: 'Adding Games',
        items: () => [
          { type: 'header', label: 'Get your games into the launcher' },
          step(1, linux ? 'Choose which libraries to scan in Settings › Library. The launcher can find Steam games, Epic and GOG games installed with Heroic, and Lutris games.' : 'Steam and Epic Games are found automatically. Make sure the Steam and Epic switches are on in Settings › Library.'),
          step(2, linux ? 'For other games, put .desktop shortcuts or native executable games in a folder you can access.' : 'For any other game, make a folder (for example "D:\\Game Shortcuts") and put shortcuts to your games in it: .lnk, .url or .exe files.'),
          step(3, linux ? 'Choose Add a Game Folder below and select that folder. To scan it again, open Game Folders in Library settings.' : 'Open Settings › Library and choose Add Folder…, then pick that folder. You can also drag a shortcut or a folder onto the window.'),
          step(4, 'Artwork, logos and descriptions are downloaded automatically. If a game shows the wrong art, open its … menu and choose Change Artwork › Find on Steam…'),
          { type: 'action', icon: 'folderPlus', label: 'Add a Game Folder…', run: () => addGameFolder() },
          { type: 'action', icon: 'settings', label: 'Open Library Settings', run: go('library') },
        ],
      },
      {
        label: 'Profiles and Collections',
        items: () => [
          step(1, 'Open Users and Accounts to set a four-digit login passcode. Enter it with the buttons shown or use the number keys. Keep a copy somewhere safe. The passcode only locks this launcher profile.'),
          step(2, 'Choose Steam Account to link a local Steam user. The launcher checks local game history. For a more complete list, set a Steam Web API key in Steam Friends and choose Refresh Owned Steam Games.'),
          step(3, 'Family sharing and subscription access are managed by Steam. If the wrong account is active, use Change Account in Steam.'),
          step(4, 'Open Options on a game and choose Add to Collection. Use Options on the collection tab to rename or delete it. Deleting a collection keeps your games.'),
          ...(!linux ? [step(5, 'To move standalone PC games, select them in Storage, choose Move to Another Drive and confirm. Leave the launcher open until it finishes.')] : []),
          { type: 'action', icon: 'settings', label: 'Open Profile Settings', run: go('users', 'Profile') },
        ],
      },
      !linux && {
        label: 'YouTube and Store Videos',
        items: () => [
          step(1, 'Select the YouTube tile on the Media tab or choose Start. Use the D-pad to browse, Confirm to play and Options or Escape to exit.'),
          step(2, 'The first launch downloads uBlock Origin Lite from its official GitHub release. Filtering is limited to this TV window. Some ads may still play.'),
          step(3, 'In the Steam Store, open a game and choose a trailer under Media. Background previews start muted. Reduce Motion turns off automatic previews.'),
        ],
      },
      {
        label: 'Connect Discord',
        items: () => [
          { type: 'header', label: 'Control your voice call from the quick menu' },
          { type: 'note', label: 'Discord only lets apps control your voice if you own the app, so you create your own once. It is free and takes about two minutes.' },
          step(1, 'Open the Discord Developer Portal (button below) in your browser and sign in with your Discord account.'),
          step(2, 'Click New Application, give it any name (for example "PS5 Launcher") and accept the terms.'),
          step(3, 'Open OAuth2 in the menu on the left. Copy the Client ID.'),
          step(4, 'Click Reset Secret, confirm, and copy the Client Secret. It is only shown once.'),
          step(5, 'Under Redirects, click Add Redirect, enter http://localhost and click Save Changes.'),
          step(6, 'In the launcher, open Settings › Users and Accounts › Discord. Enter the Client ID and the Client Secret, then choose Connect to Discord.'),
          step(7, 'Discord shows an Authorize window. Click Authorize. From now on the launcher connects by itself whenever Discord is running.'),
          { type: 'action', icon: 'external', label: 'Open the Discord Developer Portal', run: () => external('https://discord.com/developers/applications', 'Discord Developer Portal') },
          { type: 'action', icon: 'party', label: 'Go to Discord Settings', run: go('users', 'Discord') },
        ],
      },
      {
        label: 'Better Artwork',
        items: () => [
          { type: 'header', label: 'SteamGridDB for games that are not on Steam' },
          state.info?.sgdbBuiltin
            ? { type: 'note', label: 'SteamGridDB artwork works without a key. Add your own key only if you’d rather use your own SteamGridDB account.' }
            : { type: 'note', label: 'Most artwork comes from Steam and needs no setup. For Epic exclusives, emulated games and other games that are not on Steam, a free SteamGridDB key gives much better covers, backgrounds and logos.' },
          step(1, 'Open SteamGridDB (button below) and sign in. You can sign in with your Steam account.'),
          step(2, 'Go to your profile Preferences › API and click Generate API Key. Copy the key.'),
          step(3, 'In the launcher, open Settings › Library › Artwork, choose SteamGridDB API Key and paste the key.'),
          step(4, 'Choose Refresh All Artwork on the same page to download the new art for your whole library.'),
          { type: 'action', icon: 'external', label: 'Open SteamGridDB', run: () => external('https://www.steamgriddb.com/profile/preferences/api', 'SteamGridDB API Key') },
          { type: 'action', icon: 'image', label: 'Go to Artwork Settings', run: go('library', 'Artwork') },
        ],
      },
      linux && {
        label: 'Controller',
        items: () => [
          step(1, 'Connect your controller over USB or pair it in Bluetooth. Press a button with the launcher in focus, then check Controllers under Accessories.'),
          step(2, 'If Guide or PS opens another app, check the shortcuts in Steam and your desktop. With the launcher focused, Home or F1 also opens the quick menu.'),
          step(3, 'Games can still receive input while a menu is open. Pause your game before using the menu and configure game controls in Steam Input or the game itself.'),
          { type: 'action', icon: 'gamepad', label: 'Controllers', run: go('accessories', 'Controllers') },
          { type: 'action', icon: 'bluetooth', label: 'Bluetooth', run: go('bluetooth') },
        ],
      },
      linux && {
        label: 'Sound',
        items: () => [
          step(1, 'Check the output device in your desktop sound settings. A connected controller can appear as an audio device.'),
          step(2, 'Check Sound Effects and Home Screen Music separately. If both are silent, check the launcher volume in your desktop mixer.'),
          step(3, 'Device selection needs pactl. On Arch and CachyOS, check that the GStreamer base and good plugins are installed for audio playback.'),
          { type: 'action', icon: 'settings', label: 'Sound', run: go('sound', state.info.features?.devices ? 'Audio Output' : 'Sound Effects') },
        ],
      },
      linux && {
        label: 'Captures',
        items: () => [
          step(1, 'Open OBS Studio and enable the WebSocket server under Tools.'),
          step(2, 'Add a PipeWire screen or window capture to the active scene. Choose what to share and check the audio mixer.'),
          step(3, 'Open Captures, turn on Control OBS Studio and choose Check Connection. For recent gameplay clips, also enable the replay buffer in OBS.'),
          { type: 'action', icon: 'settings', label: 'OBS Studio', run: go('captures', 'OBS Studio') },
        ],
      },
      (!linux || state.info.features?.brightness) && {
        label: 'Brightness',
        items: () => [
          { type: 'header', label: 'If a monitor is missing in Brightness' },
          { type: 'note', label: 'The launcher changes the brightness on the monitor itself, the same as its own buttons. This uses a standard called DDC/CI, which most monitors support but some ship with turned off.' },
          step(1, 'Open your monitor’s on-screen menu with the buttons on the monitor (often under System, Setup or Other) and turn on DDC/CI.'),
          step(2, 'Connect the monitor directly to your graphics card with DisplayPort or HDMI. Docks, KVM switches and some adapters do not pass DDC/CI through.'),
          step(3, 'Come back to Settings › Screen and Video › Brightness. The monitor is looked for again every time you open the page.'),
          step(4, linux ? 'Check that your user can access the backlight or run ddcutil for external displays. If the display has no DDC/CI support, use its own buttons.' : 'Still missing? Some monitors and most TVs do not support DDC/CI at all. Use the monitor’s own buttons for those. Laptop screens use the Windows brightness instead and always work.'),
          { type: 'action', icon: 'sun', label: 'Go to Brightness', run: go('screen', 'Brightness') },
        ],
      },
      !linux && {
        label: 'Controller in Games',
        items: () => [
          { type: 'header', label: 'Stop games reacting to the controller while a menu is open' },
          { type: 'note', label: 'Many games keep reading the controller while the quick menu is open. The launcher can give games a virtual controller instead of the real one and silence it while a menu is in front. This needs two free, signed drivers. It works with PlayStation 5 and Xbox controllers.' },
          step(1, 'Install HidHide (button below, take the newest HidHide_x64.exe) and restart the PC if it asks. HidHide hides your real controller from games.'),
          step(2, 'Install VIIPER (button below, take viiper-windows-amd64.exe and choose Install). It brings usbip-win2, the driver the virtual controller needs. The launcher makes the virtual controller itself.'),
          step(3, 'In the launcher, open Settings › System › In-Game Overlay and turn on Block Controller in Games While Menus Are Open. The status line should say 1 controller.'),
          step(4, 'Your DualSense briefly disconnects and reconnects by itself, so programs like Steam that already had it open switch to the virtual one. If a game still reacts to it while a menu is open, turn the controller off and on once.'),
          step(5, 'In games, the controller now works as usual, and the quick menu no longer moves you around in the game. Rumble, adaptive triggers, the lightbar, the player lights, HD haptics and the sound for the controller speaker reach your controller.'),
          { type: 'action', icon: 'external', label: 'Open the HidHide Download Page', run: () => openBrowser('https://github.com/nefarius/HidHide/releases', { title: 'HidHide Releases' }) },
          { type: 'action', icon: 'external', label: 'Open the VIIPER Download Page', run: () => openBrowser('https://github.com/Alia5/VIIPER/releases', { title: 'VIIPER Releases' }) },
          { type: 'action', icon: 'settings', label: 'Go to Overlay Settings', run: go('system', 'In-Game Overlay') },
        ],
      },
      !linux && {
        label: 'Controller',
        items: () => [
          { type: 'header', label: 'If the Guide / PS button does nothing' },
          step(1, 'Check the Steam and Xbox Game Bar shortcuts in Accessories. Turn off any that use the Guide button.'),
          { type: 'action', icon: 'gamepad', label: 'Guide Button', run: go('accessories', 'Guide Button') },
          step(2, 'If a controller remapper is running, check its Guide button binding too.'),
          step(3, 'In games, the quick menu also opens with Ctrl+Alt+Home on the keyboard. You can turn the overlay and the shortcut on or off in Settings › System › In-Game Overlay.'),
          { type: 'action', icon: 'settings', label: 'Go to Overlay Settings', run: go('system', 'In-Game Overlay') },
        ],
      },
    ].filter(Boolean),
  };
}

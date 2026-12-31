// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// First-time setup, like a new PS5's: a full-screen flow over the Settings
// light rays and the welcome screen's particles, the first thing a new user
// sees. Choosing the language comes first and can't be skipped; the rest
// (the design, Discord, Epic Games, Xbox, game folders, sounds, game theme
// music) can.
// (Artwork needs no step: SteamGridDB comes built in, see src-tauri/src/sgdb.rs.)
// Progress shows bottom left, one bar per part, as on the PS5.
//
// Shown by app.js at start-up while setupDone isn't set (over the boot stage,
// which then carries on into the home screen), or from Settings › System ›
// Startup › Run Setup Again (with a stage of its own).

import { h, sleep, clamp, escapeHtml } from '../util.js';
import { icon } from '../icons.js';
import { api, state, on, emit, setSetting, pushNotification } from '../state.js';
import { sfx, unlockAudio } from '../sound.js';
import { mouseActive, getPromptStyle } from '../input.js';
import { mountOverlay, FocusList } from '../ui/overlay.js';
import { BootStage } from '../ui/bootstage.js';
import { rowHtml, activateRow } from '../ui/rows.js';
import { glyph } from '../ui/glyphs.js';
import { optionsMenu, confirmDialog } from '../ui/dialogs.js';
import { addGameFolder, addGameFiles } from '../ui/filebrowser.js';
import { LANGUAGES, t } from '../i18n.js';
import { party, loadDiscord, discordSetup } from '../discord.js';
import { loadYtdlp } from '../thememusic.js';
import { desktopToolRows, discordItems, themeMusicItems, packChoiceItems, loadPacks } from './settingsSchema.js';
import { WebPointer } from '../ui/webpointer.js';
import { EPIC_LOGIN, epicCodeOn, xboxResultOn } from '../ui/weblogin.js';
import { epic, loadEpic, epicItems, epicLoginWithCode } from '../epic.js';
import { xbox, loadXbox, xboxItems, xboxLoginWith, xboxDeviceSignIn, xboxAppIdRow } from '../xbox.js';
import { profileRows } from './profileSettings.js';
import { checkGuide, guideRows } from './guideButton.js';
import { APPEARANCES, appearance, designPreview } from '../appearance.js';

const DISCORD_APPS = 'https://discord.com/developers/applications';
// Azure's app registrations (Microsoft Entra), where the Xbox app ID is made.
const AZURE_APPS = 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade';
const AZURE_NEW_APP = 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/CreateApplicationBlade/quickStartType~/null/isMSAApp~/false';

// The web pages a step can show on the right: where each starts, the session
// it keeps (src-tauri/src/webview.rs lets each stay on its own sites only),
// and the Setup method that watches it.
const WEB = {
  discord: { home: DISCORD_APPS, partition: 'persist:discord', watch: 'watchDiscord' },
  // Epic's own sign-in: the code it ends on signs Legendary in.
  epic: { home: EPIC_LOGIN, partition: 'persist:epic', watch: 'watchEpic' },
  // The app registrations, then Microsoft's sign-in with the app ID made
  // there. One session for both: signed in to Azure, the sign-in after it
  // only asks which account.
  azure: { home: AZURE_APPS, partition: 'persist:xbox', watch: 'watchAzure' },
  // (A new address each time: it carries the sign-in's PKCE state.)
  xbox: {
    home: (su) =>
      api.xboxLoginUrl().then((r) => {
        su.xboxRedirect = r.redirect;
        return r.url;
      }),
    partition: 'persist:xbox',
    watch: 'watchXbox',
  },
};

/** SHA-256 of a string, in hex. */
async function digest(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** The setup's rows from Settings › Network › Discord, less the ones the page beside them does. */
function discordSetupRows() {
  const st = party.state || {};
  const got = !!st.configured;
  const items = discordItems().filter((d) => d.label !== 'Open Discord Developer Portal');
  // Once it's all in, the status and connecting come first.
  const top = got ? items.filter((d) => d.label === 'Status' || (d.type === 'action' && /Connect/i.test(d.label))) : [];
  const rest = items.filter((d) => !top.includes(d));
  return [
    ...top,
    { type: 'step', n: 1, label: 'Sign in to Discord on the right. Scanning the QR code with the Discord app on your phone is quickest.' },
    { type: 'step', n: 2, label: 'Select New Application, give it any name and create it.', run: () => current && current.discordNewApp() },
    { type: 'step', n: 3, label: 'Open OAuth2 on the left of the page, add http://localhost under Redirects and save.', run: () => current && current.discordOAuth() },
    { type: 'step', n: 4, label: got ? 'The Client ID and Secret have been added to the launcher.' : 'Select Reset Secret there. The Client ID and Secret are added to the launcher by themselves.' },
    ...rest,
    { type: 'action', icon: 'refresh', label: 'Back to Your Applications', run: () => current && current.reloadWeb() },
  ];
}

const notSignOut = (d) => d && !/^Sign Out\b/.test(d.label || '');

/**
 * The setup's Epic rows: how it goes while not signed in (Epic's page is on
 * the right), then Settings' rows (less signing out: that's for Settings).
 */
function epicSetupRows() {
  const s = epic.state;
  if (!s) return [];
  if (s.account || s.installing || s.signingIn) return epicItems().filter(notSignOut);
  const held = !!(current && current.epicHold);
  return [
    held ? { type: 'action', icon: 'user', label: 'Sign In to Epic Games', value: s.error || undefined, run: () => current && current.epicRetry() } : null,
    { type: 'step', n: 1, label: 'Sign in on Epic’s page on the right.' },
    {
      type: 'step',
      n: 2,
      label: s.installed
        ? 'Legendary, a free open-source Epic Games client, is signed in with your account.'
        : 'The launcher then downloads Legendary, a free open-source Epic Games client (about 18 MB), and signs it in with your account.',
    },
    { type: 'step', n: 3, label: 'Every game on your Epic account comes to the Game Library.' },
    held ? null : { type: 'action', icon: 'refresh', label: 'Back to the Sign-In Page', run: () => current && current.reloadWeb() },
  ];
}

/**
 * The setup's Xbox rows: making the app ID on the Azure portal (on the
 * right), signing in with it, then Settings' rows (less signing out).
 */
function xboxSetupRows() {
  const s = xbox.state;
  if (!s) return [];
  if (s.account || s.signingIn) return xboxItems().filter(notSignOut);
  if (!s.configured || (current && current.xboxAzure)) {
    return [
      { type: 'step', n: 1, label: 'Sign in to the Azure portal on the right with your Microsoft account. If it says apps can’t be made outside a directory, sign up there for a free Azure account first.' },
      { type: 'step', n: 2, label: 'Select New registration. Give it any name and choose Personal Microsoft accounts only.', run: () => current && current.azureNewApp() },
      { type: 'step', n: 3, label: t('Under Redirect URI, choose Public client/native and enter {uri}. Then select Register.', { uri: s.redirect }) },
      { type: 'step', n: 4, label: s.configured ? 'A new app’s Application (client) ID takes the place of the one the launcher has.' : 'Its Application (client) ID is added to the launcher by itself.' },
      xboxAppIdRow(),
      { type: 'action', icon: 'refresh', label: 'Back to App Registrations', run: () => current && current.reloadWeb() },
      s.configured ? { type: 'action', icon: 'user', label: 'Sign In to Xbox', run: () => current && current.xboxSignInPage() } : null,
    ];
  }
  const held = !!(current && current.xboxHold);
  return [
    { type: 'action', icon: 'user', label: 'Sign In with Phone / QR Code', run: () => xboxDeviceSignIn() },
    held ? { type: 'action', icon: 'user', label: 'Sign In in Browser', run: () => current && current.xboxSignInPage() } : null,
    { type: 'step', n: 1, label: 'Sign in with your phone QR code above, or on the right with the Microsoft account of your Xbox profile.' },
    { type: 'step', n: 2, label: 'The Xbox PC games you’ve played come to the Game Library.' },
    xboxAppIdRow(),
    { type: 'action', icon: 'external', label: 'Open Azure App Registrations', run: () => current && current.showAzure() },
  ];
}

// The parts of the progress bar, and the steps in each.
const SECTIONS = ['Language', 'Appearance', 'Games and Friends', 'Sound'];

// Rows the setup leaves to Settings (removing things, long explanations go to the side).
const keepRow = (d) => d && d.type !== 'note' && !d.danger && !/^(Remove|Delete|Install)\b/.test(d.label || '');

const STEPS = [
  {
    id: 'language',
    section: 0,
    title: 'Select Your Language',
    required: true,
  },
  {
    id: 'appearance',
    section: 1,
    title: 'Choose a Design',
    sub: 'Pick a design from your favourite generation of PlayStation, as in the PS5’s 30th Anniversary update.',
    art: 'appearance',
    // The PS5's own preview of the focused design beside the rows (scripts/ps5-themes.js).
    preview: true,
    done: () => true,
    desc: () => 'It changes the background light and the colours, and the art on Home and in the quick menu. You can change it at any time in Settings › System › Appearance.',
    rows: () =>
      APPEARANCES.filter(a => a.value !== 'custom').map((a) => ({
        type: 'radio',
        label: a.label,
        design: a.value,
        get: () => appearance() === a.value,
        set: () => setSetting('appearance', a.value),
      })),
  },
  {
    id: 'guideButton',
    section: 2,
    title: 'Guide Button',
    sub: 'The Guide or PS button opens the Quick Menu. Other apps can take over this button.',
    art: 'guideButton',
    rows: guideRows,
    onEnter: checkGuide,
    done: () => true,
  },
  {
    id: 'localProfile',
    section: 2,
    title: 'Your Profile',
    sub: 'Choose a name. You can also set a local login passcode and link a Steam account on this PC.',
    art: 'accounts',
    rows: () => profileRows(true),
    done: () => true,
  },
  {
    id: 'discord',
    section: 2,
    title: 'Connect Discord',
    sub: 'See your voice channel and party in the quick menu, mute and leave calls with the controller, and read your messages.',
    // The Discord Developer Portal on the right, where the application the
    // launcher signs in with is made; its Client ID and a new Client Secret
    // are picked up by themselves (Setup.watchDiscord).
    web: 'discord',
    onEnter: () => loadDiscord(),
    done: () => !!(party.state && party.state.configured),
    desc: () =>
      party.state && party.state.status === 'ready'
        ? 'Discord is connected. Your voice channel and party are in the quick menu.'
        : party.state && party.state.configured
          ? 'Choose Connect to Discord, then Authorize in the Discord app on this PC.'
          : 'The application is yours alone: it’s what lets the launcher see and control your voice. The secret is stored on this PC only.',
    rows: () => discordSetupRows(),
  },
  {
    id: 'epic',
    section: 2,
    title: 'Sign In to Epic Games',
    sub: 'Every game on your Epic account in the Game Library, downloading in the background without the Epic Games Launcher.',
    art: 'accounts',
    // Epic's own sign-in page on the right (Setup.watchEpic); the drawing
    // once signed in.
    web: (su) => su.epicSide(),
    onEnter: () => loadEpic(),
    done: () => !!(epic.state && epic.state.account),
    desc: () =>
      epic.state && epic.state.account
        ? 'Games the Epic Games Launcher installed keep starting and updating through it.'
        : 'You sign in on Epic’s own page: your password goes to Epic only. Games the Epic Games Launcher installed keep starting through it.',
    rows: () => epicSetupRows(),
  },
  {
    id: 'xbox',
    section: 2,
    title: 'Sign In to Xbox',
    sub: 'Your Xbox PC games in the Game Library, downloading in the background through the Microsoft Store.',
    art: 'accounts',
    // The Azure portal on the right, where the app ID signing in needs is
    // made (Setup.watchAzure), then Microsoft's sign-in (Setup.watchXbox).
    web: (su) => su.xboxSide(),
    onEnter: () => loadXbox(),
    done: () => !!(xbox.state && xbox.state.account),
    desc: () => {
      const s = xbox.state || {};
      if (s.account) return 'Xbox Live lists the PC games you’ve played, not every game you own: a game appears once you’ve started it.';
      if (!s.configured || (current && current.xboxAzure)) return 'Signing in needs an app ID of your own, free from Microsoft: it lets the launcher read your Xbox games. You make it once, on the Azure portal on the right.';
      return 'Sign in with the Microsoft account of your Xbox profile. The launcher takes it from there.';
    },
    rows: () => xboxSetupRows(),
  },
  {
    id: 'folders',
    section: 2,
    title: 'Add Your Games',
    sub: 'Steam, Epic Games, Xbox, Ubisoft Connect and GOG Galaxy games are found by themselves. Add folders with your other games.',
    art: 'folders',
    onEnter: () => api.scan().catch(() => {}),
    done: () => (state.settings.folders || []).length > 0,
    desc: () => 'A folder with shortcuts to your games (.lnk, .url or .exe), or with games installed in it. Artwork is downloaded automatically.',
    rows: () => {
      const found = state.games.filter((g) => g.category !== 'media').length;
      return [
        { type: 'info', label: 'Games Found', icon: 'gamepad', value: found ? String(found) : 'Looking…' },
        ...(state.settings.folders || []).map((f) => ({
          type: 'action',
          icon: 'folder',
          label: f.split(/[\\/]/).filter(Boolean).pop() || f,
          value: f,
          valueClass: 'path',
          run: async (el) => {
            await optionsMenu({
              title: f,
              anchor: el,
              items: [
                {
                  label: 'Remove Folder',
                  icon: 'trash',
                  danger: true,
                  run: async () => {
                    if (await confirmDialog({ title: 'Remove this folder?', message: t('Games found in\n{folder}\nwill be removed from the library.', { folder: f }), confirmLabel: 'Remove', danger: true })) await api.removeFolder(f);
                  },
                },
              ],
            });
          },
        })),
        { type: 'action', icon: 'folderPlus', label: 'Add Folder…', run: () => addGameFolder() },
        { type: 'action', icon: 'file', label: 'Add Games from Files…', run: () => addGameFiles() },
      ];
    },
  },
  {
    id: 'sounds',
    section: 3,
    title: 'Choose Your Sounds',
    sub: 'Music for the menus and the sounds of moving around them. More themes can be downloaded right here.',
    art: 'sounds',
    onEnter: () => loadPacks(),
    done: () => true,
    // (Their own switches head each half: no headings over them.)
    rows: () => [...packChoiceItems('music'), ...packChoiceItems('ui')].filter((d) => keepRow(d) && !(d.type === 'header' && !d.busy)),
  },
  {
    id: 'themes',
    section: 3,
    title: 'Game Theme Music',
    sub: 'Play each game’s own theme music while it’s selected, like on the PS5.',
    art: 'themes',
    onEnter: () => loadYtdlp(),
    done: () => state.settings.themeMusic === true,
    rows: () => themeMusicItems(),
  },
];

// Line drawings beside the rows, in the spirit of the PS5's setup pictures.
const ART = {
  guideButton: '<g fill="none" stroke="currentColor" stroke-width="2.4"><path d="M37 33C20 29 15 53 11 77C8 95 18 98 32 78L40 70H80L88 78C102 98 112 95 109 77C105 53 100 29 83 33Q60 37 37 33Z"/><circle cx="60" cy="51" r="8"/><path d="M26 50H42M34 42V58"/><circle cx="85" cy="45" r="2"/><circle cx="92" cy="52" r="2"/></g>',
  appearance:
    '<rect x="10" y="22" width="84" height="56" rx="5"/><path class="open thin" d="M10 64c22-10 46-12 84-4"/><rect x="26" y="40" width="22" height="16" rx="2.5"/><rect x="52" y="40" width="22" height="16" rx="2.5"/><path class="thin" d="M30 72h44"/><circle cx="96" cy="86" r="16"/><path class="open thin" d="M88 86a8 8 0 0 1 16 0M96 78v-3M86 80l-2-2M106 80l2-2"/>',
  artwork:
    '<g transform="rotate(8 64 62)"><rect x="34" y="20" width="58" height="76" rx="5"/></g><g transform="rotate(-6 52 68)"><rect x="22" y="28" width="58" height="76" rx="5"/><circle cx="38" cy="48" r="6"/><path d="M28 94 44 70l11 13 8-9 12 20z"/></g><path class="thin" d="M100 14v12M94 20h12M108 40v7M104.5 43.5h7"/>',
  accounts:
    '<path d="M30 70h58a17 17 0 0 0 3-33.7A25 25 0 0 0 43 30a21 21 0 0 0-13 40z"/><path class="open" d="M60 40v26M50 56l10 10 10-10"/><g transform="translate(64 78) scale(1.8)"><path class="pad" d="M17.32 5H6.68a4 4 0 0 0-3.98 3.59l-.9 7.2A2.7 2.7 0 0 0 4.5 19c.9 0 1.7-.5 2.1-1.3L8 15h8l1.4 2.7c.4.8 1.2 1.3 2.1 1.3a2.7 2.7 0 0 0 2.7-3.2l-.9-7.2A4 4 0 0 0 17.32 5z"/><path class="thin" d="M6 11h4M8 9v4M15 12h.01M18 10h.01"/></g>',
  discord:
    '<path class="open" d="M28 74V60a32 32 0 0 1 64 0v14"/><rect x="20" y="66" width="15" height="28" rx="6"/><rect x="85" y="66" width="15" height="28" rx="6"/><path class="open" d="M92 94c0 10-8 15-20 15h-6"/><rect x="54" y="104" width="12" height="9" rx="4.5"/><path d="M78 8h30a6 6 0 0 1 6 6v16a6 6 0 0 1-6 6H92l-8 7v-7h-6a6 6 0 0 1-6-6V14a6 6 0 0 1 6-6z"/><path class="thin" d="M85 22h.01M93 22h.01M101 22h.01"/>',
  folders:
    '<path d="M12 34a5 5 0 0 1 5-5h25l8 9h53a5 5 0 0 1 5 5v54a5 5 0 0 1-5 5H17a5 5 0 0 1-5-5z"/><path d="M12 50h96v47a5 5 0 0 1-5 5H17a5 5 0 0 1-5-5z"/><g class="thin" transform="translate(36 54) scale(2)"><path d="M6 11h4M8 9v4M15 12h.01M18 10h.01"/><path d="M17.32 5H6.68a4 4 0 0 0-3.98 3.59l-.9 7.2A2.7 2.7 0 0 0 4.5 19c.9 0 1.7-.5 2.1-1.3L8 15h8l1.4 2.7c.4.8 1.2 1.3 2.1 1.3a2.7 2.7 0 0 0 2.7-3.2l-.9-7.2A4 4 0 0 0 17.32 5z"/></g>',
  sounds:
    '<path d="M16 48h16l22-18v60L32 72H16a4 4 0 0 1-4-4V52a4 4 0 0 1 4-4z"/><path class="open" d="M66 46a17 17 0 0 1 0 28M76 36a31 31 0 0 1 0 48M86 26a45 45 0 0 1 0 68"/><path class="open thin" d="M24 8v20M24 8l12-4v20"/><circle cx="20" cy="28" r="4"/><circle cx="32" cy="24" r="4"/>',
  themes:
    '<circle cx="54" cy="56" r="38"/><circle class="open thin" cx="54" cy="56" r="28"/><circle class="open thin" cx="54" cy="56" r="19"/><circle cx="54" cy="56" r="7"/><g transform="translate(64 66) scale(2.1)"><path class="pad" d="M17.32 5H6.68a4 4 0 0 0-3.98 3.59l-.9 7.2A2.7 2.7 0 0 0 4.5 19c.9 0 1.7-.5 2.1-1.3L8 15h8l1.4 2.7c.4.8 1.2 1.3 2.1 1.3a2.7 2.7 0 0 0 2.7-3.2l-.9-7.2A4 4 0 0 0 17.32 5z"/><path class="thin" d="M6 11h4M8 9v4M15 12h.01M18 10h.01"/></g><path class="open thin" d="M96 12v18M96 12l10-3v16"/><circle cx="93" cy="30" r="3.2"/><circle cx="103" cy="25" r="3.2"/>',
};

// A DualSense from above, as the PS5 draws it on its first setup screen (in the
// coordinates of a 2000 × 1125 screen; bottom right, cut off by the screen's edge).
const PAD_SVG = `<svg class="su-pad-art" viewBox="1100 800 700 325" aria-hidden="true">
  <g class="pad-line">
    <path d="M1112 1130C1118 1040 1135 960 1160 895c12-33 32-55 65-61l65-4c20-1 28-8 36-14h212c8 6 16 13 36 14l65 4c33 6 53 28 65 61 25 65 42 145 48 235"/>
    <path d="M1196 838c10-26 45-32 95-30 15 1 22 6 26 12M1668 838c-10-26-45-32-95-30-15 1-22 6-26 12"/>
    <path d="M1332 824h200l12 104c2 20-10 32-30 32h-164c-20 0-32-12-30-32z"/>
    <path d="M1292 850l3 18M1572 850l-3 18"/>
    <path d="M1228 920v-18q0-6 6-6h6q6 0 6 6v18l-9 8zM1228 952v18q0 6 6 6h6q6 0 6-6v-18l-9-8zM1221 927h-14q-6 0-6 6v6q0 6 6 6h14l8-9zM1253 927h14q6 0 6 6v6q0 6-6 6h-14l-8-9z"/>
    <circle cx="1628" cy="888" r="21"/><path d="M1628 878l9 15h-18z"/>
    <circle cx="1582" cy="934" r="21"/><rect x="1573" y="925" width="18" height="18" rx="1.5"/>
    <circle cx="1674" cy="934" r="21"/><circle cx="1674" cy="934" r="9"/>
    <circle cx="1330" cy="1022" r="46"/><circle cx="1330" cy="1022" r="34"/>
    <circle cx="1534" cy="1022" r="46"/><circle cx="1534" cy="1022" r="34"/>
    <path d="M1422 1014h20q6 0 6 6v0q0 6-6 6h-20q-6 0-6-6v0q0-6 6-6zM1424 1052h16"/>
  </g>
  <g class="pad-dots">${[0, 1, 2, 3, 4].map((i) => `<circle cx="${1412 + i * 10}" cy="976" r="2.6"/><circle cx="${1417 + i * 10}" cy="986" r="2.6"/>`).join('')}</g>
  <circle class="pad-x" cx="1628" cy="980" r="22"/>
  <path class="pad-x-mark" d="M1620 972l16 16M1636 972l-16 16"/>
</svg>`;

/** The setup on screen (null when it isn't). */
let current = null;

/**
 * Where the setup should carry on after the window reloads (choosing a
 * language rebuilds the interface), or -1 when it isn't running.
 */
export function setupResume() {
  return current ? current.resumeAt ?? current.index : -1;
}

/**
 * Run the setup. stage: the boot stage to draw over (at start-up); without one
 * the setup brings its own. start: the step to begin with. Resolves when done.
 */
export function runSetup({ stage = null, start = 0 } = {}) {
  if (current) return current.done;
  current = new Setup({ stage, start });
  return current.done;
}

export function setupSteps() {
  if (state.info.platform !== 'linux') return STEPS;
  const steps = STEPS.filter(step => ['language', 'appearance', 'localProfile', 'folders', 'sounds', 'themes'].includes(step.id))
    .map(step => step.id === 'folders' ? { ...step,
      sub: 'Steam, Heroic, Legendary and Lutris games are found automatically.',
      desc: () => 'Add folders containing .desktop shortcuts, AppImages or other executable games.',
    } : step);
  steps.splice(steps.findIndex(step => step.id === 'localProfile'), 0, {
    id: 'desktopSupport', section: 2, title: 'Desktop Support', art: 'guideButton',
    sub: 'Check audio playback and optional desktop tools. Select a row for details. You can check again in Settings › System › Desktop Support.',
    desc: () => 'A detected tool may still need a service, device or permission. Restart the launcher after installing tools.',
    rows: desktopToolRows, done: () => true,
  });
  return steps;
}

class Setup {
  constructor({ stage, start }) {
    this.steps = setupSteps();
    this.index = clamp(start, 0, this.steps.length - 1);
    this.resumeAt = null;
    this.zone = 'list';
    this.busy = false;
    this.offs = [];
    this.done = new Promise((resolve) => (this.resolve = resolve));

    this.ownStage = !stage;
    this.stage = stage;
    this.page = h('div', { class: 'su-page' });
    this.progress = h('div', { class: 'su-progress' });
    this.hints = h('div', { class: 'su-hints' });
    this.padEl = h('div', { class: 'su-pad', html: `${PAD_SVG}<span class="su-pad-label">${escapeHtml(t('Select'))}</span>` });
    this.el = h('div', { class: `overlay setup${this.ownStage ? ' own-stage' : ''}` }, this.page, this.progress, this.hints, this.padEl);
    this.ctl = mountOverlay(this.el, (a) => this.handle(a), { closeDelay: 700, onClose: () => this.cleanup() });
    // Pop-ups (library updates and the like) wait: the setup has the screen to itself, as on the PS5.
    document.body.classList.add('in-setup');
    if (this.ownStage) {
      // Its own backdrop (on screen first, so the particles know its size).
      this.stage = new BootStage({ rays: true, particles: 'spread' });
      this.stage.mount(this.el);
      this.el.prepend(this.stage.el);
    }

    const rerender = () => {
      this.updateSide();
      this.renderRows(true);
    };
    for (const evt of ['settings', 'games', 'discord', 'epic', 'xbox', 'soundpacks', 'ytdlp', 'info', 'guide-button']) this.offs.push(on(evt, rerender));
    this.offs.push(on('appearance-art', () => this.onRowFocus()));
    this.offs.push(on('device', () => this.renderHints()));
    this.show(0);
  }

  get step() {
    return this.steps[this.index];
  }

  /* ---------------------------------------------------------------- */
  /* Pages                                                             */
  /* ---------------------------------------------------------------- */

  /** Show the current step; dir: 1 forward, -1 back, 0 the first one. */
  async show(dir) {
    const st = this.step;
    this.busy = true;
    // (app.js: the intro's music plays through the language step only.)
    emit('setup-step', st.id);
    // The step's web page (if it was up) goes with it, and its pointer.
    clearInterval(this.webTimer);
    this.web = null;
    if (this.pointer) this.pointer.destroy();
    this.pointer = null;
    if (dir) {
      this.page.classList.remove('in');
      this.page.classList.add('out');
      await sleep(180);
      if (this.ctl.closed) return;
    }
    this.page.className = `su-page su-${st.id}${dir < 0 ? ' back' : ''}`;
    this.page.innerHTML = '';
    this.sig = null;
    this.zone = st.id === 'language' ? 'langs' : 'list';
    this.el.classList.toggle('on-language', st.id === 'language');
    this.page.append(h('h1', { class: 'su-title', text: t(st.title) }));
    if (st.sub) this.page.append(h('div', { class: 'su-sub', text: t(st.sub) }));
    if (st.id === 'language') this.buildLanguages();
    else this.buildStep(st);
    this.renderProgress();
    this.renderHints();
    if (st.onEnter) st.onEnter();
    void this.page.offsetWidth;
    this.page.classList.add('in');
    this.busy = false;
  }

  buildLanguages() {
    const cur = state.settings.language || 'auto';
    this.langList = h('div', { class: 'su-lang-list' });
    const els = LANGUAGES.map((l, i) => {
      const el = h('button', {
        class: `su-lang fx fx-in${l.value === cur ? ' current' : ''}`,
        html: `<span class="su-check">${l.value === cur ? icon('check') : ''}</span><span>${escapeHtml(l.value === 'auto' ? t(l.label) : l.label)}</span>`,
        onmouseenter: () => mouseActive() && this.langNav.set(i),
        onclick: () => {
          this.langNav.set(i);
          this.chooseLanguage();
        },
      });
      return el;
    });
    this.langList.append(...els);
    this.langWrap = h('div', { class: 'su-lang-wrap' }, this.langList);
    this.page.append(this.langWrap);
    this.langNav = new FocusList(els, { index: Math.max(0, LANGUAGES.findIndex((l) => l.value === cur)), onChange: () => this.scrollLanguages() });
    requestAnimationFrame(() => this.scrollLanguages(true));
  }

  /** The chosen language row sits in the middle of the screen, as on the PS5. */
  scrollLanguages(instant = false) {
    const el = this.langNav.current;
    if (!el) return;
    const wrapH = this.langWrap.clientHeight;
    const y = el.offsetTop + el.offsetHeight / 2 - wrapH / 2;
    if (instant) this.langList.style.transition = 'none';
    this.langList.style.transform = `translateY(${-y}px)`;
    if (instant) {
      void this.langList.offsetWidth;
      this.langList.style.transition = '';
    }
  }

  async chooseLanguage() {
    const l = LANGUAGES[this.langNav.index];
    if (!l || this.busy) return;
    sfx.select();
    if ((state.settings.language || 'auto') === l.value) return this.go(1);
    // The interface is built again in the new language (app.js reloads the
    // window), and the setup carries on with its next step.
    this.busy = true;
    this.resumeAt = this.index + 1;
    await setSetting('language', l.value);
  }

  buildStep(st) {
    this.list = h('div', { class: 'set-list su-list' });
    this.listWrap = h('div', { class: 'su-list-wrap' }, this.list);
    this.listWrap.addEventListener(
      'wheel',
      (e) => {
        const now = performance.now();
        if (now - (this.lastWheel || 0) < 70 || !this.listNav) return;
        this.lastWheel = now;
        this.setZone('list');
        if (this.listNav.move(e.deltaY > 0 ? 1 : -1)) sfx.move();
      },
      { passive: true }
    );
    this.descEl = h('div', { class: 'su-desc' });
    this.btnRow = h('div', { class: 'su-btns' });
    const side = this.buildSide(st);
    this.side = side;
    this.page.append(this.listWrap, side, this.descEl, this.btnRow);
    // Pictures of the choices (where there are some), in place of the drawing.
    this.previewEl = st.preview ? h('div', { class: 'su-preview' }) : null;
    if (this.previewEl) this.page.append(this.previewEl);
    this.renderRows(false);
  }

  /* ---------------------------------------------------------------- */
  /* Web pages in the setup (Discord, Epic Games, Azure, Microsoft)    */
  /* ---------------------------------------------------------------- */

  /** Beside the rows: the step's web page (when it has one now), or its drawing. */
  buildSide(st) {
    const kind = (typeof st.web === 'function' ? st.web(this) : st.web) || null;
    this.sideKind = kind;
    return kind ? this.buildWeb(kind) : h('div', { class: 'su-art', html: `<svg viewBox="0 0 120 120" aria-hidden="true">${ART[st.art] || ''}</svg>` });
  }

  /**
   * The side again when what it should show has changed: signed in (the
   * drawing), or the Xbox app ID made (Microsoft's sign-in after Azure).
   */
  updateSide() {
    const st = this.step;
    if (!st || typeof st.web !== 'function' || !this.side || !this.side.isConnected) return;
    if ((st.web(this) || null) === this.sideKind) return;
    this.dropWeb();
    const side = this.buildSide(st);
    this.side.replaceWith(side);
    this.side = side;
    if (this.zone === 'web') this.zone = 'list';
    this.applyZone();
  }

  /** The step's page goes (if one is up), with its pointer. */
  dropWeb() {
    clearInterval(this.webTimer);
    clearTimeout(this.webBusyTimer);
    if (this.web) this.web.remove();
    this.web = null;
    this.webKind = null;
    if (this.pointer) this.pointer.destroy();
    this.pointer = null;
  }

  /**
   * A site's own pages where the picture would be: Discord's applications,
   * Epic's sign-in, the Azure portal or Microsoft's sign-in.
   * src-tauri/src/webview.rs keeps each view on its own sites, in a session of its own.
   */
  buildWeb(kind) {
    this.webKind = kind;
    this.webBox = h('div', { class: 'su-web loading' }, h('div', { class: 'su-web-load', html: '<span class="spinner"></span>' }));
    this.mountWeb();
    this[WEB[kind].watch]();
    // The right stick moves a pointer over the page (cross clicks, a text field gets the keyboard).
    this.pointer = new WebPointer(this.webBox, { getWeb: () => this.web, onWake: () => this.setZone('web', true) });
    return this.webBox;
  }

  /** Where the step's page starts. */
  async webHome() {
    const { home } = WEB[this.webKind];
    return typeof home === 'function' ? home(this) : home;
  }

  /** The page the step's view starts on, again. */
  async reloadWeb() {
    const web = this.web;
    if (!web || !this.webKind) return;
    let url;
    try {
      url = await this.webHome();
    } catch {
      return;
    }
    if (this.web === web) web.loadURL(url).catch(() => {});
  }

  /**
   * A (new) view of the page. Also after a page closes itself (a sign-in page
   * that expects to be a pop-up): the next view opens on the step's page.
   */
  async mountWeb(url) {
    const box = this.webBox;
    const kind = this.webKind;
    if (!url && typeof WEB[kind].home === 'string') url = WEB[kind].home;
    if (!url) {
      try {
        url = await this.webHome();
      } catch (err) {
        box.classList.remove('loading');
        pushNotification({ error: true, title: 'Can’t sign in to Xbox', body: String((err && err.message) || err), icon: 'info', kind: 'system', template: 'A', duringSetup: true });
        return;
      }
      if (this.webBox !== box || this.webKind !== kind) return;
    }
    if (this.web) this.web.remove();
    const { partition } = WEB[kind];
    const web = document.createElement('webview');
    web.className = 'su-webview';
    web.setAttribute('partition', partition);
    // "Login via Steam" opens a pop-up: main/main.js shows it in this same view instead (no window ever opens).
    web.setAttribute('allowpopups', '');
    // As a plain Chrome (sites can turn away a browser they don't know).
    web.setAttribute('useragent', navigator.userAgent.replace(/ (?:Electron|ps5[\w-]*)\/\S+/gi, ''));
    web.setAttribute('src', url);
    this.web = web;
    this.webBox.prepend(web);
    web.addEventListener('close', () => {
      if (this.web === web) setTimeout(() => this.web === web && this.mountWeb(), 300);
    });
    // The spinner follows the page itself, not what it keeps loading in frames
    // (some sites' pages never stop: the spinner stayed up for good).
    const busy = (on) => {
      clearTimeout(this.webBusyTimer);
      this.webBox.classList.toggle('loading', on);
      if (on) this.webBusyTimer = setTimeout(() => this.webBox.classList.remove('loading'), 6000);
    };
    web.addEventListener('did-start-navigation', (e) => e.isMainFrame && !e.isInPlace && busy(true));
    web.addEventListener('dom-ready', () => {
      web._ready = true;
      busy(false);
    });
    web.addEventListener('did-fail-load', (e) => e.isMainFrame && busy(false));
    web.addEventListener('dom-ready', () => {
      // About 900 CSS pixels across, whatever the screen: the page's layout, readable from the couch.
      const w = this.webBox.clientWidth || 900;
      try {
        web.setZoomFactor(Math.max(0.6, Math.min(1.6, w / 900)));
      } catch {}
    });
  }

  /**
   * Once a second while the Discord Developer Portal is up: on one of the
   * user's applications, its ID is the Client ID (taken while none is set
   * up); on its OAuth2 page after Reset Secret, the new secret the page shows
   * goes into the launcher with it.
   */
  watchDiscord() {
    clearInterval(this.webTimer);
    this.webTimer = setInterval(async () => {
      if (!this.web || !this.web.isConnected) return clearInterval(this.webTimer);
      let url = '';
      try {
        url = this.web.getURL();
      } catch {
        return;
      }
      this.webUrl = url;
      const m = /^https:\/\/(?:www\.)?discord\.com\/developers\/applications\/(\d{15,22})(?:[/?#]|$)/i.exec(url);
      if (!m) return;
      const id = m[1];
      this.discordApp = id;
      const st = party.state || {};
      if (!st.configured && st.clientId !== id && !this.discordBusy) {
        this.discordBusy = true;
        await discordSetup({ clientId: id });
        this.discordBusy = false;
      }
      if (!/\/oauth2(?:[/?#]|$)/i.test(url)) return;
      let secret = null;
      try {
        // The secret as the page shows it once, after Reset Secret: a line of
        // 32 letters, digits, - and _ on its own (never the ID, all digits).
        secret = await this.web.executeJavaScript(`(() => {
          const re = /^[A-Za-z0-9_-]{32}$/;
          const ok = (v) => re.test(v) && !/^[0-9]+$/.test(v);
          const shown = (el) => el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
          for (const el of document.querySelectorAll('input:not([type=hidden]), textarea')) if (ok((el.value || '').trim()) && shown(el)) return el.value.trim();
          for (const el of document.querySelectorAll('code, pre, kbd, span, div, p, strong, b')) {
            if (el.children.length) continue;
            const v = (el.textContent || '').trim();
            if (ok(v) && shown(el)) return v;
          }
          return null;
        })()`);
      } catch {}
      // (Only a hash of it is kept, to know it's been taken.)
      const seen = secret && (await digest(`${id}:${secret}`));
      if (!secret || seen === this.discordSeen || this.discordBusy) return;
      this.discordSeen = seen;
      this.discordBusy = true;
      const ok = await discordSetup({ clientId: id, secret });
      this.discordBusy = false;
      if (ok) {
        pushNotification({
          title: 'Discord Application Added',
          body: 'Choose Connect to Discord to finish.',
          icon: 'party',
          kind: 'system',
          duringSetup: true,
        });
      }
      this.renderRows(true);
    }, 1000);
  }

  /** Every 0.7 s while the step's page is up: fn(url, view), one call at a time. */
  watchWeb(fn) {
    clearInterval(this.webTimer);
    let checking = false;
    const timer = setInterval(async () => {
      if (this.webTimer !== timer) return clearInterval(timer);
      const web = this.web;
      if (checking || !web || !web.isConnected) return;
      let url = '';
      try {
        url = web.getURL();
      } catch {
        return;
      }
      checking = true;
      try {
        await fn(url, web);
      } catch {}
      checking = false;
    }, 700);
    this.webTimer = timer;
  }

  /** After a sign-in that didn't work: the row to try again (first) gets the focus, when the rows have it. */
  focusFirstRow() {
    if (this.zone !== 'list' || !this.listNav || !this.listNav.els.length) return;
    this.listNav.set(0);
    this.onRowFocus();
  }

  /* Epic Games ------------------------------------------------------- */

  /** Epic's page, or the drawing: signed in, signing in, or after a try that didn't work. */
  epicSide() {
    const s = epic.state;
    if (!s || s.account || s.installing || s.signingIn || this.epicBusy || this.epicHold) return null;
    return 'epic';
  }

  epicRetry() {
    this.epicHold = false;
    this.updateSide();
    this.renderRows(true);
  }

  /** Epic's page ends on its code: Legendary signs in with it (downloaded first when it isn't yet). */
  watchEpic() {
    this.watchWeb(async (url, web) => {
      if (this.epicBusy) return;
      const code = await epicCodeOn(url, web);
      if (code === null || this.web !== web) return;
      // Not signed in after all: the sign-in page again.
      if (code === false) return web._ready && this.reloadWeb();
      this.epicBusy = true;
      this.updateSide();
      const ok = await epicLoginWithCode(code);
      this.epicBusy = false;
      // A try that didn't work waits for the user (the page, still signed
      // in to Epic, would hand over a new code at once, again and again).
      if (!ok) this.epicHold = true;
      this.updateSide();
      this.renderRows(true);
      if (!ok) this.focusFirstRow();
    });
  }

  /* Xbox ------------------------------------------------------------ */

  /** The Azure portal (no app ID yet, or asked for), Microsoft's sign-in, or the drawing. */
  xboxSide() {
    const s = xbox.state;
    if (!s || s.account || s.signingIn || this.xboxBusy || this.xboxHold) return null;
    return !s.configured || this.xboxAzure ? 'azure' : 'xbox';
  }

  showAzure() {
    this.xboxAzure = true;
    this.xboxHold = false;
    this.updateSide();
    this.renderRows(true);
  }

  xboxSignInPage() {
    this.xboxAzure = false;
    this.xboxHold = false;
    this.updateSide();
    this.renderRows(true);
  }

  /** "New registration" on the Azure portal, for a controller. */
  azureNewApp() {
    if (this.web && this.webKind === 'azure') this.web.loadURL(AZURE_NEW_APP).catch(() => {});
  }

  /**
   * On one of the user's app registrations (where Azure goes after Register),
   * its Application (client) ID is the app ID: taken when it's a new one,
   * and Microsoft's sign-in comes up.
   */
  watchAzure() {
    this.watchWeb(async (url) => {
      const m = /\/appId\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:[/?#~]|$)/i.exec(url);
      if (!m || this.xboxIdBusy) return;
      const id = m[1].toLowerCase();
      if (String(state.settings.xboxClientId || '').trim().toLowerCase() === id) return;
      this.xboxIdBusy = true;
      try {
        await setSetting('xboxClientId', id);
        await loadXbox();
      } finally {
        this.xboxIdBusy = false;
      }
      this.xboxAzure = false;
      pushNotification({ title: 'Xbox App ID Added', body: 'Sign in with the Microsoft account of your Xbox profile.', icon: 'user', kind: 'system', duringSetup: true });
      this.updateSide();
      this.renderRows(true);
    });
  }

  /** Microsoft's page ends on the redirect URI with a code: signing in finishes with it. */
  watchXbox() {
    this.watchWeb(async (url, web) => {
      if (this.xboxBusy) return;
      const r = xboxResultOn(url, this.xboxRedirect);
      if (!r || this.web !== web) return;
      this.xboxBusy = true;
      this.updateSide();
      const ok = await xboxLoginWith(r);
      this.xboxBusy = false;
      if (!ok) this.xboxHold = true;
      this.updateSide();
      this.renderRows(true);
      if (!ok) this.focusFirstRow();
    });
  }

  /* Discord --------------------------------------------------------- */

  /** "New Application" on the applications page, for a controller. */
  async discordNewApp() {
    if (!this.web) return;
    if (!/\/developers\/applications\/?(?:[?#]|$)/i.test(this.webUrl || '')) {
      this.reloadWeb();
      return;
    }
    try {
      await this.web.executeJavaScript(`(() => {
        const b = [...document.querySelectorAll('button, a, [role=button]')].find((x) => /^\\s*new application\\s*$/i.test(x.textContent));
        if (b) b.click();
        return !!b;
      })()`);
    } catch {}
  }

  /** The application's OAuth2 page (or the applications, to pick one first). */
  discordOAuth() {
    if (!this.web) return;
    if (this.discordApp) this.web.loadURL(`${DISCORD_APPS}/${this.discordApp}/oauth2`).catch(() => {});
    else this.reloadWeb();
  }

  /** The step's rows (again, when something they show has changed). */
  renderRows(keep) {
    const st = this.step;
    if (!st || st.id === 'language' || !this.list) return;
    const all = st.rows().filter(Boolean);
    const notes = all.filter((d) => d.type === 'note').map((d) => t(d.label));
    const defs = all.filter(keepRow);
    this.notes = notes;
    const sig = defs.map((d) => `${d.type}|${d.label}|${d.disabled || ''}|${d.type === 'header' || d.type === 'step' ? '' : rowHtml(d)}`).join('\n') + `|${st.done ? st.done() : ''}`;
    if (keep && sig === this.sig) return;
    this.sig = sig;
    const prev = keep && this.listNav ? this.listNav.index : 0;
    this.list.innerHTML = '';
    const focusables = [];
    for (const d of defs) {
      let el;
      if (d.type === 'header') el = h('div', { class: 'set-header', text: t(d.label) });
      else {
        el =
          d.type === 'step'
            ? h('button', { class: 'set-step fx fx-in' }, h('span', { class: 'ss-num', text: String(d.n) }), h('span', { class: 'ss-text', text: t(d.label) }))
            : h('button', { class: `set-item fx fx-in t-${d.type}${d.disabled ? ' disabled' : ''}`, html: rowHtml(d) });
        const i = focusables.length;
        el._def = d;
        el.addEventListener('mouseenter', () => {
          if (!mouseActive() || d.disabled) return;
          this.setZone('list', true);
          this.listNav.set(i);
        });
        el.addEventListener('click', () => {
          if (d.disabled) return;
          this.setZone('list', true);
          this.listNav.set(i);
          this.activate();
        });
        focusables.push(el);
      }
      this.list.append(el);
    }
    this.listNav = new FocusList(focusables, { index: clamp(prev, 0, Math.max(0, focusables.length - 1)), onChange: () => this.onRowFocus() });
    this.renderButtons();
    if (!focusables.length && this.zone === 'list') this.zone = 'btns';
    this.applyZone();
    this.onRowFocus(!keep);
  }

  renderButtons() {
    const st = this.step;
    const last = this.index === this.steps.length - 1;
    const defs = [];
    if (!st.required && !(st.done && st.done())) defs.push({ label: 'Skip', run: () => this.go(1) });
    defs.push({ label: last ? 'Done' : 'Next', primary: true, run: () => this.go(1) });
    const keepPrimary = this.btnNav ? this.btnNav.current && this.btnNav.current.classList.contains('primary') : true;
    this.btnRow.innerHTML = '';
    const els = defs.map((b, i) =>
      h('button', {
        class: `su-btn fx${b.primary ? ' primary' : ''}`,
        text: t(b.label),
        onmouseenter: () => {
          if (!mouseActive()) return;
          this.setZone('btns', true);
          this.btnNav.set(i);
        },
        onclick: () => {
          this.setZone('btns', true);
          this.btnNav.set(i);
          sfx.select();
          b.run();
        },
      })
    );
    els.forEach((el, i) => (el._run = defs[i].run));
    this.btnRow.append(...els);
    this.btnNav = new FocusList(els, { index: keepPrimary ? els.length - 1 : 0 });
  }

  /** The focused row's explanation (or the step's) beside the rows. */
  onRowFocus(instant = false) {
    const el = this.listNav && this.zone === 'list' ? this.listNav.current : null;
    const d = el && el._def;
    const st = this.step;
    const text = (d && d.desc) || (st.desc && st.desc()) || (this.notes && this.notes[0]) || '';
    if (st.preview) this.showPreview((d && d.design) || appearance());
    if (this.descEl && this.descEl.textContent !== t(text)) {
      this.descEl.textContent = t(text);
      // A long explanation in smaller type, under a smaller picture.
      this.page.classList.toggle('long-desc', t(text).length > 150);
    }
    this.scrollList(instant);
  }

  /** The PS5's picture of a design beside the rows (cross-faded). */
  showPreview(id) {
    if (!this.previewEl) return;
    const url = designPreview(id);
    this.page.classList.toggle('has-preview', !!url);
    if (!url) return;
    let img = [...this.previewEl.children].find((x) => x.dataset.id === id);
    if (!img) {
      img = h('img', { src: url, alt: '', dataset: { id } });
      this.previewEl.append(img);
    }
    for (const x of this.previewEl.children) x.classList.toggle('on', x === img);
  }

  scrollList(instant = false) {
    if (!this.listWrap) return;
    const el = this.listNav && this.listNav.current;
    const wrapH = this.listWrap.clientHeight;
    const listH = this.list.scrollHeight;
    let y = 0;
    if (el && listH > wrapH) y = clamp(el.offsetTop + el.offsetHeight / 2 - wrapH * 0.42, 0, listH - wrapH + 40);
    if (instant) this.list.style.transition = 'none';
    this.list.style.transform = `translateY(${-y}px)`;
    this.listWrap.classList.toggle('fade-top', y > 4);
    this.listWrap.classList.toggle('fade-bottom', listH - y > wrapH + 4);
    if (instant) {
      void this.list.offsetWidth;
      this.list.style.transition = '';
    }
  }

  setZone(zone, silent = false) {
    if (zone === this.zone) return;
    if (zone === 'list' && !(this.listNav && this.listNav.els.length)) return;
    if (zone === 'web' && !this.pointer) return;
    this.zone = zone;
    if (!silent) sfx.move();
    this.applyZone();
    this.onRowFocus();
  }

  applyZone() {
    if (this.listNav) this.listNav.blur();
    if (this.btnNav) this.btnNav.blur();
    if (this.zone === 'list' && this.listNav) this.listNav.refocus();
    if (this.zone === 'btns' && this.btnNav) this.btnNav.refocus();
    if (this.pointer) this.zone === 'web' ? this.pointer.show() : this.pointer.hide();
    this.renderHints();
  }

  async activate() {
    const el = this.listNav && this.listNav.current;
    if (!el) return;
    await activateRow(el._def, el, () => this.renderRows(true));
  }

  /** Bottom left: one bar per part; done parts get a tick, the current one its name. */
  renderProgress() {
    const sec = this.step.section;
    const inSec = this.steps.filter((s) => s.section === sec);
    const pos = inSec.indexOf(this.step);
    if (!this.progress.children.length) {
      this.progress.append(
        ...SECTIONS.map(() => h('div', { class: 'su-sec' }, h('span', { class: 'su-sec-label' }), h('i', { class: 'su-seg' }, h('b'))))
      );
    }
    [...this.progress.children].forEach((el, i) => {
      const done = i < sec;
      const cur = i === sec;
      el.classList.toggle('done', done);
      el.classList.toggle('cur', cur);
      el.querySelector('.su-sec-label').innerHTML = done ? icon('check') : cur ? escapeHtml(t(SECTIONS[i])) : '';
      el.querySelector('b').style.width = `${done ? 100 : cur ? ((pos + 1) / (inSec.length + 1)) * 100 : 0}%`;
    });
  }

  renderHints() {
    let list = this.index > 0 ? [['confirm', 'Select'], ['back', 'Back']] : [];
    if (this.zone === 'web') list = [['rstick', 'Move'], ['confirm', 'Click'], ['back', 'Back']];
    else if (this.pointer && getPromptStyle(state.settings.prompts) !== 'keyboard') list = [['rstick', 'Pointer'], ...list];
    this.hints.innerHTML = list.map(([a, label]) => `<span class="su-hint">${glyph(a)}<span>${escapeHtml(t(label))}</span></span>`).join('');
  }

  /* ---------------------------------------------------------------- */
  /* Moving on                                                         */
  /* ---------------------------------------------------------------- */

  async go(d) {
    if (this.busy) return;
    const i = this.index + d;
    if (i < 0) return sfx.bump();
    if (i >= this.steps.length) return this.finish();
    this.index = i;
    if (d < 0) sfx.back();
    await this.show(d);
  }

  cleanup() {
    if (this.cleaned) return;
    this.cleaned = true;
    clearInterval(this.webTimer);
    clearTimeout(this.webBusyTimer);
    if (this.pointer) this.pointer.destroy();
    this.pointer = null;
    document.body.classList.remove('in-setup');
    for (const off of this.offs) off();
    this.offs = [];
    if (current === this) current = null;
    if (this.ownStage && this.stage) {
      const stage = this.stage;
      this.stage = null;
      setTimeout(() => stage.destroy(), 760);
    }
    this.resolve();
  }

  async finish() {
    this.busy = true;
    clearInterval(this.webTimer);
    clearTimeout(this.webBusyTimer);
    if (this.pointer) this.pointer.destroy();
    this.pointer = null;
    await setSetting('setupDone', true);
    this.el.classList.add('leaving');
    document.body.classList.remove('in-setup');
    for (const off of this.offs) off();
    this.offs = [];
    if (current === this) current = null;
    this.cleaned = true;
    this.ctl.close();
    if (this.ownStage && this.stage) {
      const stage = this.stage;
      this.stage = null;
      setTimeout(() => stage.destroy(), 760);
    }
    await sleep(this.ownStage ? 200 : 520);
    this.resolve();
  }

  /* ---------------------------------------------------------------- */
  /* Input                                                             */
  /* ---------------------------------------------------------------- */

  handle(action) {
    unlockAudio();
    if (this.busy) return;
    // On the page: the pointer's buttons; Back (or left / right) leaves it.
    if (this.zone === 'web') {
      switch (action) {
        case 'confirm':
          this.pointer.click();
          return;
        case 'up':
        case 'down':
          this.pointer.scroll(action === 'up' ? -1 : 1);
          return;
        case 'back':
        case 'left':
          this.setZone('list');
          return;
        case 'right':
          this.setZone('btns');
          return;
      }
      sfx.bump();
      return;
    }
    if (action === 'back') {
      if (this.index > 0) this.go(-1);
      else sfx.bump();
      return;
    }
    if (this.zone === 'langs') {
      if (action === 'up' || action === 'down') {
        if (this.langNav.move(action === 'up' ? -1 : 1)) sfx.move();
        else sfx.bump();
      } else if (action === 'confirm') this.chooseLanguage();
      else sfx.bump();
      return;
    }
    if (this.zone === 'list') {
      switch (action) {
        case 'up':
          if (this.listNav.move(-1)) sfx.move();
          else sfx.bump();
          return;
        case 'down':
          if (this.listNav.move(1)) sfx.move();
          else this.setZone('btns');
          return;
        case 'confirm':
          this.activate();
          return;
        case 'right':
          this.setZone('btns');
          return;
      }
      sfx.bump();
      return;
    }
    // The buttons at the bottom right.
    switch (action) {
      case 'left':
      case 'right':
        if (this.btnNav.move(action === 'left' ? -1 : 1)) sfx.move();
        else if (action === 'left' && this.listNav && this.listNav.els.length) this.setZone('list');
        else sfx.bump();
        return;
      case 'up':
        if (this.listNav && this.listNav.els.length) this.setZone('list');
        else sfx.bump();
        return;
      case 'confirm': {
        const el = this.btnNav.current;
        if (el) {
          sfx.select();
          el._run();
        }
        return;
      }
    }
    sfx.bump();
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Settings › Library › Emulators: a card for each emulator (PlayStation 1-5,
// GameCube / Wii, Wii U, Switch and Switch 2). A card opens the emulator's
// own page, with tabs: Overview (its program, system files), Graphics (render
// scale and the like, written to the emulator's own settings), Controls (which
// controller each player uses) and Games (its game folders and games).
// "Find Emulators on This PC" looks for their programs and sets up the ones
// that aren't yet (main: src-tauri/src/emus.rs, emulators.rs).

import { h, escapeHtml } from '../util.js';
import { icon } from '../icons.js';
import { api, state, emit, on, pushNotification } from '../state.js';
import { sfx } from '../sound.js';
import { mouseActive } from '../input.js';
import { mountOverlay, FocusList } from '../ui/overlay.js';
import { optionsMenu, confirmDialog } from '../ui/dialogs.js';
import { openBrowser } from '../ui/browser.js';
import { browseFiles, showFolder } from '../ui/filebrowser.js';
import { renderHints } from '../ui/glyphs.js';
import { rowHtml, activateRow } from '../ui/rows.js';
import { t } from '../i18n.js';

const baseName = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
const dirOf = (p) => String(p || '').replace(/[\\/][^\\/]*$/, '');
const errText = (err) => String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * The emulators. yuzu: a Switch console slot (any yuzu-based emulator, its
 * settings in qt-config.ini). players: how many the launcher sets up.
 */
export const EMULATORS = [
  { id: 'duckstation', name: 'DuckStation', console: 'PlayStation', badge: 'PS1', tone: 'ps1', logo: 'media/emulators/duckstation.png', family: 'PlayStation', players: 2, url: 'https://www.duckstation.org/', formats: '.cue/.bin, .chd, .pbp, .m3u, .iso, .ecm' },
  { id: 'pcsx2', name: 'PCSX2', console: 'PlayStation 2', badge: 'PS2', tone: 'ps2', logo: 'media/emulators/pcsx2.png', family: 'PlayStation', players: 2, url: 'https://pcsx2.net/', formats: '.iso, .chd, .cso, .zso, .gz, .bin/.cue, .elf' },
  { id: 'rpcs3', name: 'RPCS3', console: 'PlayStation 3', badge: 'PS3', tone: 'ps3', logo: 'media/emulators/rpcs3.svg', fullLogo: true, family: 'PlayStation', players: 4, url: 'https://rpcs3.net/', formats: 'Game folders (PS3_GAME, or installed with USRDIR) and games installed in RPCS3' },
  { id: 'shadps4', name: 'shadPS4', console: 'PlayStation 4', badge: 'PS4', tone: 'ps4', logo: 'media/emulators/shadps4.png', fullLogo: true, family: 'PlayStation', players: 0, url: 'https://shadps4.net/', formats: 'Game folders (eboot.bin with sce_sys\\param.sfo)' },
  { id: 'kyty', name: 'Kyty', console: 'PlayStation 5', badge: 'PS5', tone: 'ps5', logo: 'media/emulators/kyty.svg', fullLogo: true, family: 'PlayStation', players: 0, url: 'https://github.com/InoriRus/Kyty', formats: 'Game folders (eboot.bin with sce_sys\\param.sfo)' },
  { id: 'vita3k', name: 'Vita3K', console: 'PlayStation Vita', badge: 'VITA', tone: 'ps3', family: 'PlayStation', players: 0, url: 'https://vita3k.org/', formats: 'Installed games in ux0/app', note: 'Choose Vita3K.exe. Install games in Vita3K first. If your games are missing, add the ux0/app folder from your Vita3K data directory.' },
  { id: 'azahar', name: 'Azahar', console: 'Nintendo 3DS', badge: '3DS', tone: 'wiiu', family: 'Nintendo', players: 0, url: 'https://azahar-emu.org/', formats: '.cci, .cxi, .3dsx, .3ds, .zcci, .bcci, .z3dsx', note: 'Choose azahar.exe. The launcher scans your Azahar game folders. You can also add a folder of 3DS games here.' },
  { id: 'dolphin', name: 'Dolphin', console: 'GameCube and Wii', badge: 'GC · Wii', tone: 'gc', logo: 'media/emulators/dolphin.svg', family: 'Nintendo', players: 4, url: 'https://dolphin-emu.org/', formats: '.iso, .rvz, .wbfs, .ciso, .gcz, .wia, .gcm, .dol, .elf, .wad' },
  { id: 'cemu', name: 'Cemu', console: 'Wii U', badge: 'Wii U', tone: 'wiiu', logo: 'media/emulators/cemu.svg', fullLogo: true, family: 'Nintendo', players: 0, url: 'https://cemu.info/', formats: '.wua, .wud, .wux, .rpx, game folders (code, content, meta) and games installed in Cemu' },
  {
    id: 'switch',
    name: 'Switch Emulator',
    console: 'Nintendo Switch',
    badge: 'Switch',
    tone: 'nx',
    logo: 'media/emulators/switch.png',
    family: 'Nintendo',
    players: 8,
    yuzu: true,
    note: 'Works with Eden and other yuzu-based emulators (Citron, Sudachi, Torzu, suyu). Choose its program, eden.exe for example: the games in the game folders set up in the emulator join the library, with their artwork.',
  },
  {
    id: 'switch2',
    name: 'Switch 2 Emulator',
    console: 'Nintendo Switch 2',
    badge: 'Switch 2',
    tone: 'nx2',
    logo: 'media/emulators/switch2.png',
    family: 'Nintendo',
    players: 8,
    yuzu: true,
    note: 'Works with Lichii and other Eden-based emulators that run Switch 2 games. Choose its program, lichii.exe for example: the games in the game folders set up in the emulator (.nx, .nup and Switch files) join the library, with their artwork.',
  },
];

const byId = (id) => EMULATORS.find((e) => e.id === id);

/* ------------------------------------------------------------------ */
/* Graphics: settings in the emulator's own files                      */
/* ------------------------------------------------------------------ */

const TF = ['true', 'false'];
const TF_CAP = ['True', 'False'];
const opts = (list) => list.map(([value, label]) => ({ value, label }));

/**
 * Each row: file + fmt (ini, qini, yaml, json, xml) + path in it, its default
 * when the file doesn't have it yet, and its choices (or toggle: [on, off]).
 * pair: two numbers written from one "WxH" choice. opt: a launcher setting (Kyty).
 */
const QT = { file: 'config/qt-config.ini', fmt: 'qini' };
const YUZU_GFX = [
  {
    ...QT,
    path: ['Renderer', 'resolution_setup'],
    label: 'Resolution',
    desc: 'How sharp games are drawn. Docked games are 1080p at 1x; higher needs a faster graphics card.',
    def: '2',
    options: opts([
      ['0', '0.5x (360p / 540p)'],
      ['1', '0.75x (540p / 810p)'],
      ['2', '1x (720p / 1080p)'],
      ['3', '1.5x (1080p / 1620p)'],
      ['4', '2x (1440p / 4K)'],
      ['5', '3x (2160p / 6K)'],
      ['6', '4x (2880p / 8K)'],
    ]),
  },
  { ...QT, path: ['Renderer', 'backend'], label: 'Graphics API', def: '1', options: opts([['1', 'Vulkan'], ['0', 'OpenGL']]) },
  {
    ...QT,
    path: ['Renderer', 'vsync_mode'],
    label: 'VSync',
    def: '2',
    options: opts([
      ['2', 'FIFO (On)'],
      ['3', 'FIFO Relaxed'],
      ['1', 'Mailbox'],
      ['0', 'Immediate (Off)'],
    ]),
  },
  { ...QT, path: ['System', 'use_docked_mode'], label: 'Console Mode', def: '1', options: opts([['1', 'Docked (TV)'], ['0', 'Handheld']]) },
];

const DS = { file: 'settings.ini', fmt: 'ini' };
const P2 = { file: 'inis/PCSX2.ini', fmt: 'ini' };
const R3 = { file: 'config/config.yml', fmt: 'yaml' };
const S4 = { file: 'config.json', fmt: 'json' };
const DOL = { file: 'Config/Dolphin.ini', fmt: 'ini' };
const GFX = { file: 'Config/GFX.ini', fmt: 'ini' };
const CEMU = { file: 'settings.xml', fmt: 'xml' };

const GRAPHICS = {
  duckstation: [
    {
      ...DS,
      path: ['GPU', 'ResolutionScale'],
      label: 'Internal Resolution',
      desc: 'How sharp 3D graphics are drawn. Higher needs a faster graphics card.',
      def: '1',
      options: opts([
        ['1', 'Native (240p)'],
        ['2', '2x (480p)'],
        ['3', '3x (720p)'],
        ['4', '4x (960p)'],
        ['5', '5x (1200p)'],
        ['6', '6x (1440p)'],
        ['8', '8x (1920p)'],
        ['9', '9x (4K)'],
        ['12', '12x'],
        ['16', '16x'],
      ]),
    },
    {
      ...DS,
      path: ['GPU', 'Renderer'],
      label: 'Renderer',
      def: 'Automatic',
      options: opts([
        ['Automatic', 'Automatic'],
        ['Vulkan', 'Vulkan'],
        ['D3D12', 'Direct3D 12'],
        ['D3D11', 'Direct3D 11'],
        ['OpenGL', 'OpenGL'],
        ['Software', 'Software'],
      ]),
    },
    {
      ...DS,
      path: ['Display', 'AspectRatio'],
      label: 'Aspect Ratio',
      def: 'Auto (Game Native)',
      options: opts([
        ['Auto (Game Native)', 'Game’s Own'],
        ['4:3', '4:3'],
        ['16:9', '16:9'],
        ['Stretch To Fill', 'Stretch to Fill'],
      ]),
    },
    { ...DS, path: ['GPU', 'WidescreenHack'], label: 'Widescreen Hack', desc: 'Draws 3D games in 16:9. Some games show glitches at the edges.', def: 'false', toggle: TF },
    { ...DS, path: ['GPU', 'PGXPEnable'], label: 'PGXP Geometry Correction', desc: 'Steadies the wobbly polygons PS1 games are known for.', def: 'false', toggle: TF },
    {
      ...DS,
      path: ['GPU', 'TextureFilter'],
      label: 'Texture Filtering',
      def: 'Nearest',
      options: opts([
        ['Nearest', 'Nearest (Original)'],
        ['Bilinear', 'Bilinear'],
        ['JINC2', 'JINC2'],
        ['xBR', 'xBR'],
      ]),
    },
    { ...DS, path: ['Display', 'VSync'], label: 'VSync', def: 'false', toggle: TF },
  ],
  pcsx2: [
    {
      ...P2,
      path: ['EmuCore/GS', 'upscale_multiplier'],
      label: 'Internal Resolution',
      desc: 'How sharp 3D graphics are drawn. Higher needs a faster graphics card.',
      def: '1',
      options: opts([
        ['1', 'Native (480p)'],
        ['2', '2x (720p)'],
        ['3', '3x (1080p)'],
        ['4', '4x (1440p)'],
        ['5', '5x (1800p)'],
        ['6', '6x (4K)'],
        ['8', '8x (5K)'],
      ]),
    },
    {
      ...P2,
      path: ['EmuCore/GS', 'Renderer'],
      label: 'Renderer',
      def: '-1',
      options: opts([
        ['-1', 'Automatic'],
        ['14', 'Vulkan'],
        ['15', 'Direct3D 12'],
        ['3', 'Direct3D 11'],
        ['12', 'OpenGL'],
        ['13', 'Software'],
      ]),
    },
    {
      ...P2,
      path: ['EmuCore/GS', 'AspectRatio'],
      label: 'Aspect Ratio',
      def: 'Auto 4:3/3:2',
      options: opts([
        ['Auto 4:3/3:2', 'Game’s Own'],
        ['4:3', '4:3'],
        ['16:9', '16:9'],
        ['Stretch', 'Stretch to Fill'],
      ]),
    },
    { ...P2, path: ['EmuCore', 'EnableWideScreenPatches'], label: 'Widescreen Patches', desc: 'Makes games that have a patch for it play in 16:9.', def: 'false', toggle: TF },
    { ...P2, path: ['EmuCore', 'EnableNoInterlacingPatches'], label: 'No-Interlacing Patches', desc: 'Removes the flicker of interlaced games that have a patch for it.', def: 'false', toggle: TF },
    {
      ...P2,
      path: ['EmuCore/GS', 'filter'],
      label: 'Texture Filtering',
      def: '2',
      options: opts([
        ['2', 'Bilinear (PS2)'],
        ['1', 'Bilinear (Forced)'],
        ['3', 'Bilinear (Forced, Not Sprites)'],
        ['0', 'Nearest'],
      ]),
    },
    {
      ...P2,
      path: ['EmuCore/GS', 'MaxAnisotropy'],
      label: 'Anisotropic Filtering',
      def: '0',
      options: opts([
        ['0', 'Off'],
        ['2', '2x'],
        ['4', '4x'],
        ['8', '8x'],
        ['16', '16x'],
      ]),
    },
    { ...P2, path: ['EmuCore/GS', 'VsyncEnable'], label: 'VSync', def: 'false', toggle: TF },
  ],
  rpcs3: [
    {
      ...R3,
      path: ['Video', 'Resolution Scale'],
      label: 'Resolution Scale',
      desc: 'How sharp games are drawn: PS3 games are mostly 720p at 100%. Higher needs a faster graphics card.',
      def: '100',
      options: opts([
        ['50', '50% (360p)'],
        ['100', '100% (720p)'],
        ['150', '150% (1080p)'],
        ['200', '200% (1440p)'],
        ['300', '300% (4K)'],
      ]),
    },
    { ...R3, path: ['Video', 'Renderer'], label: 'Renderer', def: 'Vulkan', options: opts([['Vulkan', 'Vulkan'], ['OpenGL', 'OpenGL']]) },
    { ...R3, path: ['Video', 'Aspect ratio'], label: 'Aspect Ratio', def: '16:9', options: opts([['16:9', '16:9'], ['4:3', '4:3']]) },
    {
      ...R3,
      path: ['Video', 'Frame limit'],
      label: 'Frame Limit',
      def: 'Auto',
      options: opts([
        ['Auto', 'Automatic'],
        ['Display', 'Display’s Refresh Rate'],
        ['60', '60 fps'],
        ['30', '30 fps'],
        ['Off', 'Off'],
      ]),
    },
    {
      ...R3,
      path: ['Video', 'Anisotropic Filter Override'],
      label: 'Anisotropic Filtering',
      def: '0',
      options: opts([
        ['0', 'Automatic'],
        ['2', '2x'],
        ['4', '4x'],
        ['8', '8x'],
        ['16', '16x'],
      ]),
    },
  ],
  shadps4: [
    {
      ...S4,
      pair: [
        ['GPU', 'internal_screen_width'],
        ['GPU', 'internal_screen_height'],
      ],
      label: 'Internal Resolution',
      desc: 'How sharp games are drawn. Higher needs a faster graphics card.',
      def: '1280x720',
      options: opts([
        ['1280x720', '720p'],
        ['1920x1080', '1080p'],
        ['2560x1440', '1440p'],
        ['3840x2160', '4K'],
      ]),
    },
    {
      ...S4,
      path: ['GPU', 'present_mode'],
      label: 'VSync',
      def: 'Mailbox',
      options: opts([
        ['Mailbox', 'Mailbox (Low Latency)'],
        ['Fifo', 'FIFO (On)'],
        ['Immediate', 'Immediate (Off)'],
      ]),
    },
    { ...S4, path: ['GPU', 'fsr_enabled'], label: 'FSR Upscaling', desc: 'AMD FidelityFX upscaling to the window’s size.', def: false, toggle: [true, false] },
    { ...S4, path: ['GPU', 'rcas_enabled'], label: 'Sharpening (RCAS)', def: true, toggle: [true, false] },
    { ...S4, path: ['GPU', 'hdr_allowed'], label: 'HDR', def: false, toggle: [true, false] },
    { ...S4, path: ['General', 'neo_mode'], label: 'PS4 Pro Mode', desc: 'Runs games as on a PS4 Pro. Some look better, some don’t start.', def: false, toggle: [true, false] },
    { ...S4, path: ['General', 'show_fps_counter'], label: 'Show Frame Rate', def: false, toggle: [true, false] },
  ],
  kyty: [
    {
      opt: 'resolution',
      label: 'Resolution',
      def: '1920x1080',
      options: opts([
        ['1920x1080', '1080p'],
        ['1280x720', '720p'],
      ]),
    },
    { opt: 'neo', label: 'PS4 Pro Mode', desc: 'Runs games as on a PS4 Pro.', def: false, toggle: [true, false] },
  ],
  dolphin: [
    {
      ...GFX,
      path: ['Settings', 'InternalResolution'],
      label: 'Internal Resolution',
      desc: 'How sharp 3D graphics are drawn. Higher needs a faster graphics card.',
      def: '1',
      options: opts([
        ['1', 'Native (480p)'],
        ['2', '2x (720p)'],
        ['3', '3x (1080p)'],
        ['4', '4x (1440p)'],
        ['5', '5x (1800p)'],
        ['6', '6x (4K)'],
        ['8', '8x (5K)'],
      ]),
    },
    {
      ...DOL,
      path: ['Core', 'GFXBackend'],
      label: 'Graphics Backend',
      def: '',
      options: opts([
        ['', 'Automatic'],
        ['Vulkan', 'Vulkan'],
        ['D3D12', 'Direct3D 12'],
        ['D3D', 'Direct3D 11'],
        ['OGL', 'OpenGL'],
        ['Software Renderer', 'Software'],
      ]),
    },
    {
      ...GFX,
      path: ['Settings', 'AspectRatio'],
      label: 'Aspect Ratio',
      def: '0',
      options: opts([
        ['0', 'Automatic'],
        ['1', '16:9'],
        ['2', '4:3'],
        ['3', 'Stretch to Window'],
      ]),
    },
    { ...GFX, path: ['Settings', 'wideScreenHack'], label: 'Widescreen Hack', desc: 'Draws 4:3 games in 16:9. Some games show glitches at the edges.', def: 'False', toggle: TF_CAP },
    {
      ...GFX,
      path: ['Settings', 'MSAA'],
      label: 'Anti-Aliasing',
      def: '0x00000001',
      options: opts([
        ['0x00000001', 'Off'],
        ['0x00000002', '2x MSAA'],
        ['0x00000004', '4x MSAA'],
        ['0x00000008', '8x MSAA'],
      ]),
    },
    {
      ...GFX,
      path: ['Enhancements', 'MaxAnisotropy'],
      label: 'Anisotropic Filtering',
      def: '0',
      options: opts([
        ['0', 'Off'],
        ['1', '2x'],
        ['2', '4x'],
        ['3', '8x'],
        ['4', '16x'],
      ]),
    },
    {
      ...GFX,
      path: ['Settings', 'ShaderCompilationMode'],
      label: 'Shader Compilation',
      desc: 'Ubershaders stop the stutter of shaders being made mid-game, at some speed.',
      def: '0',
      options: opts([
        ['0', 'Specialized (Default)'],
        ['2', 'Hybrid Ubershaders'],
        ['1', 'Exclusive Ubershaders'],
        ['3', 'Skip Drawing'],
      ]),
    },
    { ...GFX, path: ['Hardware', 'VSync'], label: 'VSync', def: 'False', toggle: TF_CAP },
  ],
  cemu: [
    { ...CEMU, path: ['Graphic', 'api'], label: 'Graphics API', def: '1', options: opts([['1', 'Vulkan'], ['0', 'OpenGL']]) },
    {
      ...CEMU,
      path: ['Graphic', 'VSync'],
      label: 'VSync',
      def: '0',
      options: opts([
        ['0', 'Off'],
        ['1', 'Double Buffering'],
        ['2', 'Triple Buffering'],
      ]),
    },
    { ...CEMU, path: ['Graphic', 'AsyncCompile'], label: 'Compile Shaders in the Background', desc: 'Less stutter while new shaders are made (things can be missing for a moment).', def: 'true', toggle: TF },
    {
      ...CEMU,
      path: ['Graphic', 'UpscaleFilter'],
      label: 'Upscale Filter',
      def: '1',
      options: opts([
        ['1', 'Bicubic'],
        ['2', 'Hermite'],
        ['0', 'Bilinear'],
        ['3', 'Nearest Neighbor'],
      ]),
    },
    {
      ...CEMU,
      path: ['Graphic', 'FullscreenScaling'],
      label: 'Full Screen Scaling',
      def: '0',
      options: opts([
        ['0', 'Keep Aspect Ratio'],
        ['1', 'Stretch'],
      ]),
    },
  ],
  switch: YUZU_GFX,
  switch2: YUZU_GFX,
};

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

/** What is set up, from the main process (state.emulators; undefined while loading), and the controllers connected now. */
export async function loadEmulators() {
  try {
    [state.emulators, state.emulatorPads] = await Promise.all([api.emulatorsInfo(), api.emulatorsPads().catch(() => [])]);
  } catch {
    state.emulators = state.emulators || {};
  }
  emit('emulators');
  return state.emulators;
}

const infoOf = (id) => (state.emulators || {})[id] || null;

const gameCount = (id) => {
  const e = byId(id);
  return state.games.filter((g) => g.source === 'emulator' && (e && e.yuzu ? g.platform === id && !g.emu : g.emu === id)).length;
};

async function busy(run) {
  state.emulatorsBusy = true;
  emit('emulators');
  try {
    return await run();
  } finally {
    state.emulatorsBusy = false;
    emit('emulators');
  }
}

async function update(id, conf) {
  try {
    const r = await busy(() => api.emulatorsSet(id, conf));
    if (r && !r.rejected) state.emulators = r;
    emit('emulators');
    return r;
  } catch (err) {
    sfx.error();
    pushNotification({ error: true, title: t('Couldn’t change {name}', { name: (byId(id) || {}).name || 'Emulator' }), body: errText(err), icon: 'info', kind: 'library' });
    return null;
  }
}

/** Pick the emulator's program; its games are scanned in right after. */
async function chooseProgram(e, start = null, exe = null) {
  exe = exe || (await browseFiles({ title: t('Choose {name}’s Program', { name: e.yuzu ? e.console : e.name }), mode: 'file', exts: state.info.platform === 'linux' ? null : ['exe'], key: 'emulator', start }));
  if (!exe) return;
  const r = await busy(() => api.emulatorsSet(e.id, { exe })).catch((err) => ({ [e.id]: { error: errText(err) }, rejected: true }));
  const info = r[e.id];
  if (r.rejected) {
    sfx.error();
    const fallback = e.yuzu ? 'This doesn’t look like a yuzu-based emulator.' : 'This isn’t {name}’s program.';
    pushNotification({ error: true, title: t('Can’t use {name}', { name: baseName(exe) }), body: t((info && info.error) || fallback, { name: e.name }), icon: 'info', kind: 'library' });
    return;
  }
  state.emulators = r;
  emit('emulators');
  const n = gameCount(e.id);
  pushNotification({
    title: t('{name} is set up', { name: (info && info.name) || e.name }),
    body: t(n === 1 ? '1 game found' : '{n} games found', { n }),
    icon: 'gamepad',
    kind: 'library',
  });
}

async function removeEmulator(e, info) {
  const ok = await confirmDialog({
    title: t('Remove {name}?', { name: info.name || e.name }),
    message: 'Its games are removed from the library. Nothing is deleted from the PC, and you can set it up again any time.',
    confirmLabel: 'Remove',
    danger: true,
  });
  if (!ok) return false;
  state.emulators = await busy(() => api.emulatorsRemove(e.id));
  emit('emulators');
  return true;
}

/** Look for emulators on the PC; the ones not set up yet are set up with the best build found. */
export async function findEmulators() {
  if (state.emulatorsFinding) return;
  state.emulatorsFinding = true;
  emit('emulators');
  try {
    const r = await api.emulatorsFind();
    state.emulatorBuilds = r.builds || {};
    if (r.info) state.emulators = r.info;
    const names = (r.imported || []).map((id) => {
      const e = byId(id);
      return e ? (e.yuzu ? e.console : e.name) : id;
    });
    const total = Object.values(state.emulatorBuilds).reduce((n, l) => n + l.length, 0);
    if (names.length) {
      pushNotification({ title: t(names.length === 1 ? '1 emulator set up' : '{n} emulators set up', { n: names.length }), body: names.join(', '), icon: 'gamepad', kind: 'library' });
    } else {
      pushNotification({ title: t(total ? 'No new emulators' : 'No emulators found'), body: t(total ? 'Every emulator found is set up already.' : 'Choose an emulator’s program on its card instead.'), icon: 'search', kind: 'library' });
    }
  } catch (err) {
    sfx.error();
    pushNotification({ error: true, title: t('Couldn’t look for emulators'), body: errText(err), icon: 'info', kind: 'library' });
  } finally {
    state.emulatorsFinding = false;
    emit('emulators');
  }
}

/* ------------------------------------------------------------------ */
/* The cards (Settings › Library › Emulators)                          */
/* ------------------------------------------------------------------ */

function status(e) {
  const em = state.emulators;
  if (em === undefined) return { text: 'Checking…', cls: 'dim' };
  const info = em && em[e.id];
  if (!info) return { text: 'Not Set Up', cls: 'dim' };
  if (info.error) return { text: 'Needs Attention', cls: 'warn' };
  const n = gameCount(e.id);
  return { text: t(n === 1 ? '1 Game' : '{n} Games', { n }), cls: 'ok' };
}

function cardRow(e) {
  const info = infoOf(e.id);
  const s = status(e);
  const sub = e.yuzu ? (info && info.name) || 'Eden, Citron and other yuzu-based emulators' : e.console;
  return {
    type: 'card',
    key: `emu-${e.id}`,
    label: e.yuzu ? e.console : e.name,
    sub,
    badge: e.badge,
    tone: e.tone,
    logo: e.logo,
    fullLogo: !!e.fullLogo,
    value: s.text,
    valueClass: s.cls,
    run: (el) => openEmulatorPage(e.id, { from: el }),
  };
}

export function emulatorItems() {
  const finding = !!state.emulatorsFinding;
  const ps = EMULATORS.filter((e) => e.family === 'PlayStation' && (state.info.platform !== 'linux' || e.id !== 'kyty'));
  const nin = EMULATORS.filter((e) => e.family === 'Nintendo');
  return [
    {
      type: 'action',
      icon: 'search',
      label: 'Find Emulators on This PC',
      value: finding ? 'Looking…' : '',
      desc: 'Looks for emulators in the usual places and on your drives, and sets up the ones that aren’t yet.',
      disabled: finding,
      run: () => findEmulators(),
    },
    { type: 'header', label: 'PlayStation', busy: finding || !!state.emulatorsBusy },
    ...ps.map(cardRow),
    { type: 'header', label: 'Nintendo' },
    ...nin.map(cardRow),
    { type: 'note', label: 'Emulators run games you own: dump your own discs and your console’s system files (BIOS, firmware). The launcher doesn’t download games or system files.' },
  ];
}

/* ------------------------------------------------------------------ */
/* An emulator's page                                                  */
/* ------------------------------------------------------------------ */

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'graphics', label: 'Graphics' },
  { id: 'controls', label: 'Controls' },
  { id: 'games', label: 'Games' },
];

const SYSTEM = {
  'bios-ok': { label: 'BIOS', value: 'Found', cls: 'ok', desc: 'The console’s BIOS is in the emulator’s BIOS folder.' },
  'bios-missing': { label: 'BIOS', value: 'Missing', cls: 'warn', desc: 'Games need the console’s BIOS: dump it from your own console and put it in this folder.' },
  'fw-ok': { label: 'PS3 System Software', value: 'Installed', cls: 'ok', desc: 'The PS3 system software is installed in RPCS3.' },
  'fw-missing': {
    label: 'PS3 System Software',
    value: 'Not Installed',
    cls: 'warn',
    desc: 'RPCS3 needs the PS3 system software (PS3UPDAT.PUP from PlayStation’s website): install it in RPCS3 (File › Install Firmware).',
  },
  'keys-ok': { label: 'Disc Keys (keys.txt)', value: 'Found', cls: 'ok', desc: 'Encrypted .wud and .wux discs can be read.' },
  'keys-missing': { label: 'Disc Keys (keys.txt)', value: 'Not Found', cls: 'dim', desc: 'Only needed for encrypted .wud and .wux discs: put keys.txt in Cemu’s folder.' },
};

/** A setting's key for the values read from the emulator's files. */
const keyOf = (d) => (d.opt ? `opt:${d.opt}` : `${d.file}|${(d.pair ? d.pair[0] : d.path).join('.')}`);

/** The page of one emulator: opens zoomed from its card. */
export function openEmulatorPage(id, { from = null } = {}) {
  const e = byId(id);
  if (!e) return;
  let tab = 0;
  let zone = 'list';
  let done = false;
  let values = null; // graphics values read from the emulator's files (null: not read yet)
  let valuesError = '';
  let rowEls = [];
  let defs = [];
  let swapTimer = 0;

  const title = h('div', { class: 'sel-title ga-title', text: e.yuzu ? t(e.console) : e.name });
  const badge = h('div', {
    class: `emu-badge big ${e.tone}${e.logo ? (e.fullLogo ? ' has-logo full-logo' : ' has-logo') : ''}`,
    html: e.logo ? `<img class="emu-logo" src="${escapeHtml(e.logo)}" alt="${escapeHtml(e.badge)}" decoding="async">` : `<b>${escapeHtml(e.badge)}</b>`,
  });
  const heroName = h('div', { class: 'emu-console' });
  const chips = h('div', { class: 'emu-chips' });
  const heroPath = h('div', { class: 'emu-path' });
  const side = h('div', { class: 'emu-side' }, badge, heroName, chips, heroPath);
  const tabsRow = h('div', { class: 'ga-tabs emu-tabs' });
  const list = h('div', { class: 'set-list emu-list' });
  const listWrap = h('div', { class: 'emu-list-wrap' }, list);
  const hints = h('div', { class: 'gal-hints ga-hints' });
  renderHints(hints, [
    [['l1', 'r1'], 'Tabs'],
    ['confirm', 'Select'],
    ['back', 'Back'],
  ]);
  const body = h('div', { class: 'ga-body' }, side, tabsRow, listWrap);
  const root = h('div', { class: 'overlay sel-overlay ga-overlay emu-overlay' }, title, body, hints);
  const r = from && from.getBoundingClientRect ? from.getBoundingClientRect() : null;
  const origin = r && r.width ? `${r.left + r.width / 2}px ${r.top + r.height / 2}px` : '50% 50%';
  body.style.transformOrigin = origin;
  const page = document.querySelector('.settings-view .set-page');
  if (page) page.style.transformOrigin = origin;

  const tabEls = TABS.map((tb, i) => {
    const el = h('button', { class: 'ga-tab fx fx-in', text: t(tb.label) });
    el.addEventListener('mouseenter', () => mouseActive() && focus('tabs', i));
    el.addEventListener('click', () => setTab(i));
    return el;
  });
  tabsRow.replaceChildren(...tabEls);
  const tabNav = new FocusList(tabEls);
  let listNav = new FocusList([]);
  listWrap.addEventListener('wheel', (ev) => {
    if (!rowEls.length) return;
    zone = 'list';
    listNav.move(ev.deltaY > 0 ? 1 : -1);
    applyZone();
  });

  /* ---------- the hero (left) ---------- */
  function paintSide() {
    const info = infoOf(id);
    heroName.textContent = e.yuzu ? (info && info.name) || t('Not set up') : t(e.console);
    const s = status(e);
    const parts = [`<span class="emu-chip ${s.cls}">${escapeHtml(t(s.text))}</span>`];
    const sys = info && info.system && SYSTEM[info.system];
    if (sys) parts.push(`<span class="emu-chip ${sys.cls}">${escapeHtml(t(sys.label))}: ${escapeHtml(t(sys.value))}</span>`);
    if (info && info.running) parts.push(`<span class="emu-chip dim">${escapeHtml(t('Open now'))}</span>`);
    chips.innerHTML = parts.join('');
    heroPath.textContent = info ? info.exe || '' : '';
  }

  /* ---------- rows for each tab ---------- */
  function overviewRows() {
    const info = infoOf(id);
    if (state.emulators === undefined) return [{ type: 'info', label: 'Emulator', value: 'Checking…' }];
    if (!info) {
      return [
        { type: 'action', icon: 'gamepad', label: e.yuzu ? 'Choose the Emulator…' : t('Choose {name}’s Program…', { name: e.name }), value: 'Not set', run: () => chooseProgram(e) },
        { type: 'action', icon: 'search', label: 'Find Emulators on This PC', value: state.emulatorsFinding ? 'Looking…' : '', disabled: !!state.emulatorsFinding, run: () => findEmulators() },
        ...builtRows(info),
        e.url ? { type: 'action', icon: 'external', label: t('{name} Website', { name: e.name }), value: e.url.replace(/^https:\/\/|\/$/g, ''), run: () => openBrowser(e.url, { title: e.name }) } : null,
        { type: 'note', label: state.info.platform === 'linux' ? 'Choose an executable or AppImage, or search for installed emulators.' : e.note || t('Choose {name}’s program ({exe}) or let the launcher find it. Its games join the library, and its settings can be changed here.', { name: e.name, exe: EXE_HINT[id] || 'exe' }) },
      ];
    }
    const sys = info.system && SYSTEM[info.system];
    return [
      { type: 'action', icon: 'gamepad', label: info.name || e.name, value: info.exe, valueClass: 'path', run: (el) => programMenu(el, info) },
      info.error ? { type: 'note', label: t(info.error) } : null,
      ...builtRows(info),
      { type: 'info', label: 'Settings and Saves', value: info.userDir ? (info.portable ? 'Portable (next to the program)' : info.userDir) : '—' },
      sys ? { type: 'action', icon: 'folder', label: sys.label, value: sys.value, valueClass: sys.cls, desc: sys.desc, run: () => info.systemDir && showFolder(t(sys.label), info.systemDir) } : null,
      id === 'kyty' ? null : { type: 'toggle', label: 'Start Games in Full Screen', get: () => info.fullscreen !== false, set: (v) => update(id, { fullscreen: v }) },
      e.yuzu ? null : { type: 'action', icon: 'external', label: t('Open {name}', { name: e.name }), desc: 'Its own window, for everything not here.', run: () => openOwn() },
      info.running ? { type: 'note', label: t('{name} is open: close it to change its settings here (it saves its own settings when it closes).', { name: e.name }) } : null,
    ];
  }

  /** Other copies of the emulator found on the PC (Find Emulators on This PC). */
  function builtRows(info) {
    const builds = ((state.emulatorBuilds || {})[id] || []).filter((b) => !info || b.exe.toLowerCase() !== String(info.exe || '').toLowerCase());
    if (!builds.length) return [];
    return [
      {
        type: 'choice',
        label: info ? 'Other Copies Found' : 'Copies Found',
        get: () => '',
        set: (v) => v && chooseProgram(e, null, v),
        options: [{ value: '', label: t(builds.length === 1 ? '1 copy' : '{n} copies', { n: builds.length }) }, ...builds.map((b) => ({ value: b.exe, label: dirOf(b.exe) }))],
      },
    ];
  }

  async function programMenu(el, info) {
    await optionsMenu({
      title: info.name || e.name,
      anchor: el,
      items: [
        { label: 'Change Emulator…', icon: 'gamepad', run: () => chooseProgram(e, dirOf(info.exe)) },
        { label: 'Open Its Folder', icon: 'folder', run: () => showFolder(info.name || e.name, dirOf(info.exe), baseName(info.exe)) },
        {
          label: 'Remove Emulator',
          icon: 'trash',
          danger: true,
          run: async () => {
            if (await removeEmulator(e, info)) values = null;
          },
        },
      ],
    });
  }

  async function openOwn() {
    try {
      await api.emulatorsOpen(id);
    } catch (err) {
      sfx.error();
      pushNotification({ error: true, title: t('Couldn’t open {name}', { name: e.name }), body: errText(err), icon: 'info', kind: 'library' });
    }
  }

  function graphicsRows() {
    const info = infoOf(id);
    const list = GRAPHICS[id] || [];
    if (!info) return [{ type: 'note', label: t('Set up {name} first (Overview).', { name: e.yuzu ? e.console : e.name }) }];
    if (!list.length && !e.yuzu) return [
      { type: 'note', label: t('Change graphics settings in {name}.', { name: e.name }) },
      { type: 'action', icon: 'external', label: t('Open {name}', { name: e.name }), run: () => openOwn() },
    ];
    if (values === null) {
      loadValues();
      return [{ type: 'info', label: 'Graphics', value: 'Checking…' }];
    }
    const rows = [];
    if (valuesError) rows.push({ type: 'note', label: valuesError });
    for (const d of list) {
      const cur = () => {
        const v = values[keyOf(d)];
        return v === null || v === undefined || v === '' ? (d.def === '' && v === '' ? '' : d.def) : v;
      };
      if (d.toggle) {
        rows.push({ type: 'toggle', label: d.label, desc: d.desc, disabled: !!info.running, get: () => same(cur(), d.toggle[0]), set: (on) => write(d, on ? d.toggle[0] : d.toggle[1]) });
      } else {
        rows.push({
          type: 'choice',
          label: d.label,
          desc: d.desc,
          disabled: !!info.running,
          options: d.options,
          get: () => {
            const v = cur();
            const hit = d.options.find((o) => same(o.value, v));
            return hit ? hit.value : v;
          },
          set: (v) => write(d, v),
        });
      }
    }
    if (id === 'cemu') rows.push({ type: 'note', label: 'Cemu sets the render resolution for each game with graphic packs: Options › Graphic Packs in Cemu.' });
    if (info.running) rows.push({ type: 'note', label: t('{name} is open: close it to change its settings here.', { name: e.yuzu ? info.name || e.console : e.name }) });
    else if (!e.yuzu && id !== 'kyty' && info.started === false) rows.push({ type: 'note', label: t('{name} hasn’t made its settings file yet: these are its defaults, and changing one makes the file.', { name: e.name }) });
    return rows;
  }

  async function loadValues() {
    const list = GRAPHICS[id] || [];
    const info = infoOf(id);
    const out = {};
    valuesError = '';
    const fileOps = [];
    const keys = [];
    for (const d of list) {
      if (d.opt) out[keyOf(d)] = info && info.opts ? info.opts[d.opt] : undefined;
      else {
        fileOps.push({ file: d.file, fmt: d.fmt, path: d.pair ? d.pair[0] : d.path });
        keys.push(d);
        if (d.pair) {
          fileOps.push({ file: d.file, fmt: d.fmt, path: d.pair[1] });
          keys.push(null);
        }
      }
    }
    if (fileOps.length) {
      try {
        const got = await api.emulatorsConfig(id, fileOps, false);
        keys.forEach((d, i) => {
          if (!d) return;
          out[keyOf(d)] = d.pair ? (got[i] != null && got[i + 1] != null ? `${got[i]}x${got[i + 1]}` : null) : got[i];
        });
      } catch (err) {
        valuesError = errText(err);
      }
    }
    values = out;
    if (!done) render(true);
  }

  async function write(d, v) {
    if (d.opt) {
      await update(id, { opts: { [d.opt]: v } });
      values = { ...values, [keyOf(d)]: v };
      return;
    }
    const ops = d.pair
      ? String(v)
          .split('x')
          .map((n, i) => ({ file: d.file, fmt: d.fmt, path: d.pair[i], value: Number(n) }))
      : [{ file: d.file, fmt: d.fmt, path: d.path, value: v }];
    try {
      await api.emulatorsConfig(id, ops, true);
      values = { ...values, [keyOf(d)]: v };
    } catch (err) {
      sfx.error();
      pushNotification({ error: true, title: t('Couldn’t change {setting}', { setting: t(d.label) }), body: t(errText(err)), icon: 'info', kind: 'library' });
    }
  }

  function controlsRows() {
    if (state.info.platform === 'linux') return [{ type: 'note', label: 'Set up controllers in the emulator’s own input settings.' }];
    const info = infoOf(id);
    if (!info) return [{ type: 'note', label: t('Set up {name} first (Overview).', { name: e.yuzu ? e.console : e.name }) }];
    if (!e.players) {
      const how = {
        shadps4: 'shadPS4 uses the first controller (with controller passthrough, the launcher’s virtual one). Its buttons are set in shadPS4’s own window (Settings › Controller).',
        vita3k: 'Set up your controller in Vita3K.',
        azahar: 'Set up your controller in Azahar.',
        kyty: 'Kyty uses the first controller it finds.',
        cemu: 'Cemu’s controllers are set in its own window (Options › Input Settings): pick the Wii U GamePad or Pro Controller and a controller for each player there.',
      }[id];
      return [{ type: 'note', label: how }, { type: 'action', icon: 'external', label: t('Open {name}', { name: e.name }), run: () => openOwn() }];
    }
    const pads = state.emulatorPads || [];
    const rows = [{ type: 'header', label: 'Players', busy: !!state.emulatorsBusy }];
    for (let n = 0; n < e.players; n++) {
      const cur = (info.players || [])[n] || null;
      const value = cur === 'off' ? 'off' : cur ? cur.id : '';
      const options = [{ value: '', label: 'Emulator’s Own Setting' }, { value: 'off', label: 'Not Connected' }, ...pads.map((p) => ({ value: p.id, label: p.name }))];
      if (cur && cur !== 'off' && !pads.some((p) => p.id === cur.id)) options.push({ value: cur.id, label: t('{name} (not connected)', { name: cur.name }) });
      rows.push({ type: 'choice', label: t('Player {n}', { n: n + 1 }), get: () => value, set: (v) => setPlayer(n, v), options });
    }
    rows.push({ type: 'action', icon: 'refresh', label: 'Look for Controllers Again', run: () => loadEmulators() });
    rows.push({
      type: 'note',
      label: e.yuzu
        ? 'Right before a game starts, the launcher gives each player the controller chosen here, with the buttons the player already has in the emulator. With controller passthrough the emulator gets the launcher’s virtual controllers; that is taken care of too. A game with its own input profile in the emulator keeps it.'
        : 'Right before a game starts, the launcher gives each player the controller chosen here, with the standard button layout. With controller passthrough the emulator gets the launcher’s virtual controllers; that is taken care of too.',
    });
    if (id === 'dolphin') rows.push({ type: 'note', label: 'These are GameCube controllers. Wii Remotes are set up in Dolphin’s own window.' });
    return rows;
  }

  async function setPlayer(n, value) {
    const info = infoOf(id);
    const players = Array.from({ length: 8 }, (_, i) => (info.players || [])[i] || null);
    const pad = (state.emulatorPads || []).find((p) => p.id === value);
    players[n] = value === 'off' ? 'off' : pad ? { id: pad.id, name: pad.name } : value ? players[n] : null;
    await update(id, { players });
  }

  function gamesRows() {
    const info = infoOf(id);
    if (!info) return [{ type: 'note', label: t('Set up {name} first (Overview).', { name: e.yuzu ? e.console : e.name }) }];
    const own = (info.gameDirs || []).filter((d) => d.own !== false);
    const extra = info.dirs || [];
    const games = state.games.filter((g) => g.source === 'emulator' && (e.yuzu ? g.platform === id && !g.emu : g.emu === id)).sort((a, b) => a.name.localeCompare(b.name));
    const rows = [
      { type: 'info', label: 'Games in the Library', value: String(games.length) },
      { type: 'action', icon: 'refresh', label: 'Scan for Games', run: () => busy(() => api.scan()).then(loadEmulators) },
      { type: 'header', label: 'Game Folders', busy: !!state.emulatorsBusy },
      ...own.map((d) => ({ type: 'action', icon: 'folder', label: baseName(d.path), value: d.path, valueClass: 'path', desc: t('Set in {name}', { name: info.name || e.name }), run: () => showFolder(baseName(d.path), d.path) })),
      ...extra.map((p) => ({ type: 'action', icon: 'folder', label: baseName(p), value: p, valueClass: 'path', run: (el) => folderMenu(el, p) })),
      own.length || extra.length ? null : { type: 'info', label: 'No game folders set up', value: '' },
      e.yuzu ? null : { type: 'action', icon: 'folderPlus', label: 'Add a Game Folder…', run: () => addFolder() },
      {
        type: 'note',
        label: e.yuzu
          ? 'Game folders are set up in the emulator itself (Add New Game Directory). Updates and add-ons in them aren’t separate games: the emulator applies them.'
          : t('Games in folders set in {name} come in too. What it reads: {formats}.', { name: e.name, formats: e.formats }),
      },
    ];
    if (games.length) {
      rows.push({ type: 'header', label: 'Games' });
      for (const g of games.slice(0, 200)) rows.push({ type: 'info', label: g.name, value: (g.titleId || '').toUpperCase() });
    }
    return rows;
  }

  async function addFolder() {
    const dir = await browseFiles({ title: 'Choose a Game Folder', mode: 'folder', key: `emuDir-${id}` });
    if (!dir) return;
    const info = infoOf(id);
    const before = gameCount(id);
    await update(id, { dirs: [...(info.dirs || []), dir] });
    const n = gameCount(id) - before;
    pushNotification({ title: t('Game folder added'), body: t(n === 1 ? '1 new game' : '{n} new games', { n: Math.max(0, n) }), icon: 'folder', kind: 'library' });
  }

  async function folderMenu(el, p) {
    await optionsMenu({
      title: baseName(p),
      anchor: el,
      items: [
        { label: 'Open Folder', icon: 'folder', run: () => showFolder(baseName(p), p) },
        {
          label: 'Remove Folder',
          icon: 'trash',
          danger: true,
          run: () => update(id, { dirs: (infoOf(id).dirs || []).filter((d) => d !== p) }),
        },
      ],
    });
  }

  function rowsFor(i) {
    return ([overviewRows, graphicsRows, controlsRows, gamesRows][i]() || []).filter(Boolean);
  }

  /* ---------- drawing ---------- */
  function itemHtml(d) {
    const desc = typeof d.desc === 'function' ? d.desc() : d.desc;
    return desc ? `<span class="si-head">${rowHtml(d)}</span><span class="si-desc"><span>${escapeHtml(t(desc))}</span></span>` : rowHtml(d);
  }

  let sig = '';
  function render(keep = false, swap = false) {
    paintSide();
    tabEls.forEach((el, i) => el.classList.toggle('active', i === tab));
    const next = rowsFor(tab);
    const nextSig = `${tab}|` + next.map((d) => `${d.type}|${d.label}|${d.busy || ''}|${d.disabled || ''}|${d.valueClass || ''}|${itemHtml(d)}`).join('\n');
    if (keep && nextSig === sig) return;
    sig = nextSig;
    const prev = keep ? listNav.index : 0;
    defs = next;
    list.innerHTML = '';
    const focusables = [];
    for (const d of defs) {
      let el;
      if (d.type === 'header') el = h('div', { class: 'set-header', html: `${escapeHtml(t(d.label))}${d.busy ? '<span class="spinner sm"></span>' : ''}` });
      else if (d.type === 'note') el = h('div', { class: 'set-note', text: t(d.label) });
      else {
        el = h('button', { class: `set-item fx fx-in t-${d.type}${d.disabled ? ' disabled' : ''}`, html: itemHtml(d) });
        const idx = focusables.length;
        el._def = d;
        el.addEventListener('mouseenter', () => {
          if (mouseActive() && !el._def.disabled) {
            zone = 'list';
            listNav.set(idx);
            applyZone();
          }
        });
        el.addEventListener('click', () => {
          if (el._def.disabled) return;
          zone = 'list';
          listNav.set(idx);
          applyZone();
          press();
        });
        focusables.push(el);
      }
      list.append(el);
    }
    rowEls = focusables;
    if (swap) {
      list.classList.remove('swap');
      void list.offsetWidth;
      list.classList.add('swap');
      clearTimeout(swapTimer);
      swapTimer = setTimeout(() => list.classList.remove('swap'), 400);
    }
    let start = Math.max(0, Math.min(prev, focusables.length - 1));
    while (focusables[start] && focusables[start].classList.contains('disabled') && start < focusables.length - 1) start++;
    listNav = new FocusList(focusables, { index: start, onChange: () => scroll() });
    if (zone === 'list' && !focusables.length) zone = 'tabs';
    applyZone();
    scroll(!keep);
  }

  function scroll(instant = false) {
    const el = rowEls[listNav.index];
    if (!el || zone !== 'list') {
      list.style.transition = instant ? 'none' : '';
      if (!el || listNav.index <= 0) list.style.transform = '';
      return;
    }
    const wrapH = listWrap.clientHeight;
    const max = Math.max(0, list.scrollHeight - wrapH + 40);
    const y = Math.max(0, Math.min(max, el.offsetTop - wrapH * 0.35));
    list.style.transition = instant ? 'none' : '';
    list.style.transform = `translateY(${-y}px)`;
  }

  function applyZone() {
    tabNav.blur();
    listNav.blur();
    if (zone === 'tabs') tabNav.refocus();
    else listNav.refocus();
  }

  function focus(z, i) {
    zone = z;
    if (z === 'tabs') tabNav.set(i, { silent: true });
    applyZone();
  }

  function setTab(i) {
    if (i === tab || i < 0 || i >= TABS.length) return false;
    tab = i;
    tabNav.set(i, { silent: true });
    sfx.move();
    if (TABS[i].id === 'graphics') values = null;
    if (TABS[i].id === 'controls') loadEmulators();
    render(false, true);
    return true;
  }

  async function press() {
    const el = rowEls[listNav.index];
    if (!el) return sfx.bump();
    await activateRow(el._def, el, () => !done && render(true));
  }

  function cleanup() {
    if (done) return;
    done = true;
    clearTimeout(swapTimer);
    off();
    offGames();
    document.body.classList.remove('ga-open');
    document.body.classList.add('ga-back');
    setTimeout(() => document.body.classList.remove('ga-back'), 500);
  }

  function close() {
    if (done) return;
    cleanup();
    ctl.close();
  }

  const off = on('emulators', () => !done && render(true));
  const offGames = on('games', () => !done && render(true));
  document.body.classList.add('ga-open');
  render();

  const ctl = mountOverlay(root, (action) => {
    if (action === 'back') {
      sfx.back();
      close();
      return true;
    }
    if (action === 'l1' || action === 'r1') {
      if (!setTab(tab + (action === 'l1' ? -1 : 1))) sfx.bump();
      return true;
    }
    if (zone === 'tabs') {
      if (action === 'left' || action === 'right') {
        if (!setTab(tab + (action === 'left' ? -1 : 1))) sfx.bump();
        zone = 'tabs';
        applyZone();
      } else if (action === 'down' || action === 'confirm') {
        if (rowEls.length) {
          zone = 'list';
          sfx.move();
          applyZone();
          scroll();
        } else sfx.bump();
      } else sfx.bump();
      return true;
    }
    if (action === 'up') {
      if (listNav.index > 0 && listNav.move(-1)) sfx.move();
      else {
        zone = 'tabs';
        tabNav.set(tab, { silent: true });
        sfx.move();
        applyZone();
        scroll();
      }
    } else if (action === 'down') {
      if (listNav.move(1)) sfx.move();
      else sfx.bump();
    } else if (action === 'confirm') press();
    else if (action === 'left' || action === 'right') sfx.bump();
    else return false;
    return true;
  });
}

const EXE_HINT = {
  duckstation: 'duckstation-qt-x64-ReleaseLTCG.exe',
  pcsx2: 'pcsx2-qt.exe',
  rpcs3: 'rpcs3.exe',
  shadps4: 'shadPS4.exe',
  kyty: 'fc_script.exe',
  dolphin: 'Dolphin.exe',
  cemu: 'Cemu.exe',
  vita3k: 'Vita3K.exe',
  azahar: 'azahar.exe',
};

/** Same value, as the emulator writes it ("2" vs "2.000000", "True" vs "true"). */
function same(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const na = Number(a);
  const nb = Number(b);
  if (String(a).trim() !== '' && String(b).trim() !== '' && !Number.isNaN(na) && !Number.isNaN(nb) && !/^0x/i.test(String(a))) return na === nb;
  return String(a).toLowerCase() === String(b).toLowerCase();
}

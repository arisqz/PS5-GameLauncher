// node scripts/ps5-icons.js <resources folder of a PS5 UI dump>
//
// Builds renderer/js/ps5icons.js from the PS5's own system icons (the
// iconid_*_65.xml SVGs in the Sce.PlayStation.PUI_UI3 resources of a
// firmware dump): the launcher's icon names mapped to the PS5 icon for the
// same thing. icons.js uses that file when it is there and its own drawn
// icons otherwise.
//
// The icons are Sony's: the generated file is gitignored like the SST font
// and must never be committed or published.

const fs = require('fs');
const path = require('path');

const dir = process.argv[2] || process.env.PS5_ASSETS;
if (!dir || !fs.existsSync(dir)) {
  console.error('Usage: node scripts/ps5-icons.js <...\\extracted-Sce.PlayStation.PUI_UI3\\resources>');
  process.exit(1);
}
const OUT = path.join(__dirname, '..', 'renderer', 'js', 'ps5icons.js');

// Launcher icon name -> PS5 icon id.
const MAP = {
  // Home, the quick menu's bar and Settings' categories
  home: 'home',
  qmHome: 'home',
  fHome: 'home',
  library: 'app_library_game',
  psLibrary: 'app_library_game',
  fLibrary: 'app_library_game',
  grid: 'grid',
  explore: 'app_explore',
  search: 'search',
  tbSearch: 'search',
  settings: 'settings',
  tbSettings: 'settings',
  bell: 'notification',
  qmBell: 'notification',
  qmParty: 'game_base',
  party: 'party',
  friends: 'friend',
  friendsCard: 'friend',
  user: 'person',
  qmUser: 'person',
  fUsers: 'ps_user',
  music: 'music',
  qmMusic: 'music',
  volume: 'sound',
  qmVolume: 'sound',
  fSound: 'sound',
  mute: 'sound_mute',
  qmMute: 'sound_mute',
  speaker: 'speaker',
  qmOutput: 'sound_output',
  mic: 'mic',
  qmMic: 'mic',
  qmInput: 'sound_input',
  micOff: 'mic_mute',
  headset: 'headset',
  headphones: 'headphone',
  headphonesOff: 'headset_disconnect',
  gamepad: 'ps5_wireless_controller',
  qmPad: 'ps5_wireless_controller',
  fAccessories: 'ps5_wireless_controller',
  display: 'tv',
  qmDisplay: 'screen_and_video',
  fScreen: 'screen_and_video',
  bluetooth: 'bluetooth',
  qmBluetooth: 'bluetooth',
  fBluetooth: 'bluetooth',
  power: 'power',
  qmPower: 'power',
  restart: 'power_restart',
  // The quick menu's panels, with the PS5's own icons there: Sound's volume,
  // Accessories' controllers (wired ones their own) and batteries, the player menu.
  soundSpeaking: 'sound_speaking',
  controller: 'game',
  controllerUsb: 'ds4_connected_via_usb',
  batteryFull: 'battery_full',
  batteryHalf: 'battery_half',
  batteryLow: 'battery_low',
  batteryEmpty: 'battery_empty',
  batteryCharging: 'battery_charging',
  batteryCharged: 'battery_full_charged',
  batteryChargingEmpty: 'battery_almost_empty_charging',
  batteryUnknown: 'battery_unknown',
  psUser: 'ps_user',
  logout: 'logout',
  // The Power menu: rest mode (our sleep) has the power sign, turning off its own.
  rest: 'power',
  powerOff: 'power_turn_off',
  exit: 'exit',
  maximize: 'av_screen_mode_full',
  windowed: 'av_screen_mode_window',
  system: 'system',
  fSystem: 'system',
  storage: 'storage',
  fStorage: 'storage',
  drive: 'storage',
  fAbout: 'information',
  fGuide: 'book',
  fCaptures: 'captures_and_broadcasts',
  accessibility: 'accessibility',
  palette: 'appearance',
  globe: 'language',
  browser: 'internet_browser',
  wifi: 'network',
  ethernet: 'ethernet',
  wifiFull: 'wifi',
  wifiMid: 'wifi_mid',
  wifiLow: 'wifi_low',
  wifiWeak: 'wifi_lowest',
  wifiOffline: 'wifi_disconnected_status',
  networkLock: 'lock',
  // Media and captures
  play: 'control_play',
  playSolid: 'control_play',
  pause: 'control_pause',
  // (The PS5's music player: previous / next track, a bar and one triangle.)
  skipNext: 'control_contents_forward',
  skipPrev: 'control_contents_reverse',
  shuffle: 'control_shuffle',
  repeat: 'control_repeat',
  repeatOne: 'control_repeat_single',
  record: 'capture_video',
  clipRecent: 'save_video',
  screenshot: 'capture_still',
  camera: 'capture_still',
  gallery: 'app_media_gallery',
  image: 'photo',
  // Friends, party, messages
  chat: 'comments',
  messages: 'messages',
  phoneCall: 'discord_direct_voice_chat',
  phoneOff: 'party_exit',
  discord: '3rd_party_discord_white',
  // Devices
  keyboard: 'keyboard',
  mouse: 'mouse',
  phone: 'smartphone',
  sun: 'psvr_screen_brightness',
  // Actions
  folder: 'folder',
  folderPlus: 'add_folder',
  file: 'file',
  refresh: 'update',
  trash: 'delete',
  edit: 'edit',
  info: 'information',
  star: 'add_favorites',
  starFill: 'favorite',
  check: 'selected',
  close: 'close',
  clock: 'date_time',
  calendar: 'date',
  trophy: 'trophies',
  trophyLocked: 'trophy_locked',
  rarityUltra: 'trophy_rarity1_ultrarare',
  rarityVery: 'trophy_rarity2_veryrare',
  rarityRare: 'trophy_rarity3_rare',
  rarityCommon: 'trophy_rarity4_common',
  layout: 'customize_menu',
  sliders: 'settings_preference',
  sort: 'sort_filter',
  filter: 'filter',
  selectMedia: 'multi_selection',
  plus: 'add',
  minus: 'remove',
  external: 'external_link',
  link: 'link',
  eyeOff: 'spoiler_warning',
  download: 'download',
  more: 'option',
  chevronRight: 'arrow_right',
  chevronLeft: 'arrow_left',
  chevronDown: 'arrow_down',
  // The on-screen keyboard's keys
  backspace: 'key_backspace',
  shift: 'key_shift_off',
  shiftOn: 'key_shift_on',
  shiftLock: 'key_shift_lock',
  space: 'key_space',
  keyLeft: 'key_arrow_left',
  keyRight: 'key_arrow_right',
  // Controller button prompts
  psCross: 'controller_key_face_cross',
  psCircle: 'controller_key_face_circle',
  psSquare: 'controller_key_face_square',
  psTriangle: 'controller_key_face_triangle',
  psOptions: 'controller_key_options',
  psCreate: 'controller_key_create',
  psButton: 'controller_key_ps',
  // The PS button mark on notifications it can open (a disc with the logo cut out).
  psButtonMark: 'ps_button',
  psL1: 'controller_key_l1',
  psR1: 'controller_key_r1',
  psL2: 'controller_key_l2',
  psR2: 'controller_key_r2',
  psL3: 'controller_key_l3',
  psR3: 'controller_key_r3',
  psStickL: 'controller_key_analog_stick_l',
  psStickR: 'controller_key_analog_stick_r',
  psDpad: 'controller_key_arrow',
  psUp: 'controller_key_arrow_up',
  psDown: 'controller_key_arrow_down',
  psLeft: 'controller_key_arrow_left',
  psRight: 'controller_key_arrow_right',
};

// Variants made from a PS5 icon.
const DERIVED = {
  // Stop recording: the capture frame with a square where its red dot is.
  recordStop: ['capture_video', (s) => s.replace(/<path[^>]*fill="#CA2027"[^>]*\/>/i, '<rect x="24.5" y="19.5" width="16" height="16" rx="2" fill="currentColor"/>')],
  // Charging at a level, as the PS5's charging animation stands still: its
  // fully charged battery (bars filling from the right, the last one cut
  // round the bolt) with the bars the level doesn't have taken away.
  batteryChargingHalf: ['battery_full_charged', (s) => s.replace(/\s*M54,50 L54,78 L40,78 L40,50 L54,50 Z/, '')],
  batteryChargingLow: ['battery_full_charged', (s) => s.replace(/\s*M54,50 L54,78 L40,78 L40,50 L54,50 Z\s*M74,50 L74,78 L60,78 L60,50 L74,50 Z/, '')],
};

const files = new Map();
for (const f of fs.readdirSync(dir)) {
  const m = /^r\d+_iconid_(.+)_65\.xml$/.exec(f);
  if (m) files.set(m[1], path.join(dir, f));
}

const WHITE = /^(#fff|#ffffff|#fcfcfc|#fefefe|white)$/i;

// The icon's markup inside its <svg>, cleaned, its whites following the text
// colour, and the viewBox cropped to the box the launcher's icons are drawn
// in (the PS5 draws them in 64 (or 128) units with a margin round them).
function load(id) {
  const file = files.get(id);
  if (!file) throw new Error(`no PS5 icon "${id}"`);
  let s = fs.readFileSync(file, 'utf8');
  const vb = /viewBox="([^"]+)"/.exec(s)[1].split(/[\s,]+/).map(Number);
  s = s
    .replace(/<\?xml[^>]*>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<title>[\s\S]*?<\/title>/g, '')
    .replace(/<desc>[\s\S]*?<\/desc>/g, '')
    .replace(/<image\b[^>]*>(<\/image>)?/g, '') // (drop shadows as bitmaps)
    .replace(/^[\s\S]*?<svg\b[^>]*>/, '')
    .replace(/<\/svg>\s*$/, '')
    .replace(/<(\w+)([^>]*)><\/\1>/g, '<$1$2/>');
  // Keep the ids something refers to (made unique per drawn icon by icons.js).
  const used = new Set([...s.matchAll(/(?:url\(#|href="#)([^)"]+)/g)].map((m) => m[1]));
  s = s.replace(/\sid="([^"]*)"/g, (all, v) => (used.has(v) ? ` id="__ID__${[...used].indexOf(v)}"` : ''));
  s = s.replace(/url\(#([^)]+)\)/g, (all, v) => `url(#__ID__${[...used].indexOf(v)})`).replace(/href="#([^"]+)"/g, (all, v) => `href="#__ID__${[...used].indexOf(v)}"`);
  s = s.replace(/\s(fill|stroke)="([^"]+)"/g, (all, k, v) => (WHITE.test(v) ? ` ${k}="currentColor"` : all));
  s = s.replace(/\sxmlns(:\w+)?="[^"]*"/g, '').replace(/>\s+</g, '><').replace(/\s{2,}/g, ' ').trim();
  const k = vb[2] / 64;
  const box = [7.4 * k, 7.4 * k, 49.2 * k, 49.2 * k].map((n) => +n.toFixed(2)).join(' ');
  return [box, s];
}

const out = {};
const missing = [];
for (const [name, id] of Object.entries(MAP)) {
  try {
    out[name] = load(id);
  } catch (e) {
    missing.push(`${name} (${id})`);
  }
}
for (const [name, [id, fn]] of Object.entries(DERIVED)) {
  try {
    const [box, s] = load(id);
    out[name] = [box, fn(s)];
  } catch (e) {
    missing.push(`${name} (${id})`);
  }
}

const body = Object.entries(out)
  .map(([k, [box, s]]) => `  ${k}: [${JSON.stringify(box)}, ${JSON.stringify(s)}],`)
  .join('\n');
fs.writeFileSync(
  OUT,
  `// Generated by scripts/ps5-icons.js from a local PS5 firmware dump.\n// Sony's artwork: local use only. Gitignored; never commit or publish it.\nexport default {\n${body}\n};\n`
);
console.log(`${Object.keys(out).length} PS5 icons -> ${path.relative(process.cwd(), OUT)}`);
if (missing.length) console.warn(`Not in this dump (the launcher's own are used): ${missing.join(', ')}`);

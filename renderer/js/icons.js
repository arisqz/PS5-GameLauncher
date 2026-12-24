// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Line icons (24×24, stroke = currentColor). Paths adapted from Feather/Lucide (MIT/ISC).
const P = {
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5.5 5.5"/>',
  // Home's top bar: bold and solid, as the PS5 draws them there.
  tbSearch: '<circle cx="10.2" cy="10.2" r="6.3" stroke-width="2.9"/><path d="m15.1 15.1 5.4 5.4" stroke-width="3.3"/>',
  tbSettings:
    '<mask id="tb-gear"><rect width="24" height="24" fill="#fff"/><circle cx="12" cy="12" r="3.2" fill="#000"/></mask><g fill="currentColor" stroke="none" mask="url(#tb-gear)"><circle cx="12" cy="12" r="7.3"/>' +
    [0, 45, 90, 135, 180, 225, 270, 315].map((a) => `<rect x="9.8" y="1.4" width="4.4" height="5" rx="1.1" transform="rotate(${a} 12 12)"/>`).join('') +
    '</g>',
  settings:
    '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  home: '<path d="M3.5 10.2 12 3.5l8.5 6.7V20a1 1 0 0 1-1 1h-5v-6.2h-5V21h-5a1 1 0 0 1-1-1z"/>',
  library:
    '<rect x="3" y="3" width="7.5" height="7.5" rx="1.6"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.6"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.6"/><path d="M15.2 14.6h4.6a1.7 1.7 0 0 1 1.68 1.46l.4 2.9a1.4 1.4 0 0 1-2.43 1.13l-.95-1.04h-3.4l-.95 1.04a1.4 1.4 0 0 1-2.43-1.13l.4-2.9a1.7 1.7 0 0 1 1.68-1.46z"/>',
  // The PS5's Game Library glyph, traced from a screenshot of its home tile
  // (pixels there, scaled into the 24 box): six squares, a controller over the
  // lower right two with a gap of its own round it, all solid.
  psLibrary:
    '<mask id="ps-lib"><rect x="60" y="80" width="115" height="110" fill="#fff"/><path d="M105.3 145C106.5 141.5 110 139.5 115.3 139.5S124 141.5 125.6 144.5H140.8C142.5 141.5 146 139.5 151 139.5S159.5 141.5 161 145C163.5 152 166 163 167.3 172 168 177 168 180 166.5 182 164.5 184.5 159 184.5 156.5 182.5L146.4 170.3C145.6 169.2 144.6 168.6 143.2 168.6H123.2C121.8 168.6 120.8 169.2 120 170.3L109.8 182.5C107.3 184.5 101.8 184.5 99.8 182 98.3 180 98.3 177 99 172 100.3 163 102.8 152 105.3 145Z" fill="#000" stroke="#000" stroke-width="16.4"/></mask>' +
    // (Flat, no nested groups: icon() joins plain top-level paths.)
    '<g transform="translate(-12.897 -17.048) scale(0.2143)" fill="currentColor" stroke="none" mask="url(#ps-lib)">' +
    [64.85, 95.95, 127].map((x) => [87.6, 118.6].map((y) => `<rect x="${x}" y="${y}" width="22.5" height="22.8" rx="1.6"/>`).join('')).join('') +
    '</g><path transform="translate(-12.897 -17.048) scale(0.2143)" fill="currentColor" stroke="none" d="M105.3 145C106.5 141.5 110 139.5 115.3 139.5S124 141.5 125.6 144.5H140.8C142.5 141.5 146 139.5 151 139.5S159.5 141.5 161 145C163.5 152 166 163 167.3 172 168 177 168 180 166.5 182 164.5 184.5 159 184.5 156.5 182.5L146.4 170.3C145.6 169.2 144.6 168.6 143.2 168.6H123.2C121.8 168.6 120.8 169.2 120 170.3L109.8 182.5C107.3 184.5 101.8 184.5 99.8 182 98.3 180 98.3 177 99 172 100.3 163 102.8 152 105.3 145Z"/>',
  // The quick menu's bar and panels: solid, as on the PS5 (traced from screenshots).
  qmHome:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M12.9 3.4a1.4 1.4 0 0 0-1.8 0L3 10.1c-.4.3-.6.8-.6 1.3V20a1 1 0 0 0 1 1h17.2a1 1 0 0 0 1-1v-8.6c0-.5-.2-1-.6-1.3zM9.7 21v-4.1a2.3 2.3 0 0 1 4.6 0V21z"/>',
  qmBell:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M12 2.5c-.8 0-1.4.6-1.4 1.4v.6C7.6 5.2 5.7 7.8 5.7 11v4.1l-1.8 2.4c-.4.6 0 1.4.7 1.4h14.8c.7 0 1.1-.8.7-1.4l-1.8-2.4V11c0-3.2-1.9-5.8-4.9-6.5v-.6c0-.8-.6-1.4-1.4-1.4z"/><path fill="currentColor" stroke="none" fill-rule="evenodd" d="M9.6 20.1h4.8a2.4 2.4 0 0 1-4.8 0z"/>',
  qmParty:
    '<g fill="currentColor" stroke="none"><circle cx="15.6" cy="6.1" r="2.3"/><path d="M12.4 13.2c.1-2.3 1.4-4 3.2-4s3.2 1.7 3.4 4v.5h-6.6z"/><circle cx="9.4" cy="7.1" r="2.9"/><path d="M4.7 15.3c.1-3 2-5.1 4.7-5.1s4.6 2.1 4.7 5.1v.7H4.7z"/></g><path d="M4.2 14.4c-1.6.7-2.4 1.6-2.4 2.5 0 2 4.6 3.6 10.2 3.6s10.2-1.6 10.2-3.6c0-.9-.8-1.8-2.4-2.5" stroke-width="1.8"/>',
  qmMusic:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M8.6 5.6 20.4 3.2v12.3a3.1 2.6-15 1 1-1.9-2.4V7.4L10.5 9v8.5a3.1 2.6-15 1 1-1.9-2.4z"/>',
  qmVolume:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M3.4 8.9h3.5l5-4.2c.6-.5 1.4-.1 1.4.7v13.2c0 .8-.8 1.2-1.4.7l-5-4.2H3.4a1 1 0 0 1-1-1V9.9a1 1 0 0 1 1-1z"/><path d="M16.4 8.6a4.8 4.8 0 0 1 0 6.8M19.1 5.9a8.6 8.6 0 0 1 0 12.2" stroke-width="2.1"/>',
  qmMute:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M3.4 8.9h3.5l5-4.2c.6-.5 1.4-.1 1.4.7v13.2c0 .8-.8 1.2-1.4.7l-5-4.2H3.4a1 1 0 0 1-1-1V9.9a1 1 0 0 1 1-1z"/><path d="m16 9.5 5 5m0-5-5 5" stroke-width="2.1"/>',
  qmPad:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M7.1 6.3h3.1l.5.9h2.6l.5-.9h3.1c1.9 0 3.5 1.3 3.9 3.2l1.4 6.7c.4 1.9-1 3.6-2.9 3.6-1 0-1.9-.5-2.4-1.3L15.5 16h-7l-1.4 2.5c-.5.8-1.4 1.3-2.4 1.3-1.9 0-3.3-1.7-2.9-3.6l1.4-6.7c.4-1.9 2-3.2 3.9-3.2z"/>',
  qmDisplay:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M3.6 4.3h16.8c.9 0 1.6.7 1.6 1.6v9.9c0 .9-.7 1.6-1.6 1.6H3.6c-.9 0-1.6-.7-1.6-1.6V5.9c0-.9.7-1.6 1.6-1.6zM10.9 17.4h2.2v2.1h3.2a.8.8 0 0 1 0 1.6H7.7a.8.8 0 0 1 0-1.6h3.2z"/>',
  qmBluetooth:
    '<path d="m6.6 7.5 10.4 9.1-5 4.6V2.8l5 4.6-10.4 9.1" stroke-width="2.4"/>',
  qmPower:
    '<path d="M17.6 6.6a8 8 0 1 1-11.2 0M12 2.8v8.6" stroke-width="2.2"/>',
  qmMic:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M12 2.6a3.2 3.2 0 0 1 3.2 3.2v5.8a3.2 3.2 0 0 1-6.4 0V5.8A3.2 3.2 0 0 1 12 2.6z"/><path d="M18.3 11.3a6.3 6.3 0 0 1-12.6 0M12 17.6v3.4M8.8 21h6.4" stroke-width="2"/>',
  // A microphone with an arrow into it (the PS5's sound_input), and its output's arrow out.
  qmInput:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M15.5 3.2a2.9 2.9 0 0 1 2.9 2.9v5.2a2.9 2.9 0 0 1-5.8 0V6.1a2.9 2.9 0 0 1 2.9-2.9z"/><path d="M21 11.3a5.5 5.5 0 0 1-11 0M15.5 16.8v3.6M2.5 9.5h6.3M6.2 6.6l2.9 2.9-2.9 2.9" stroke-width="2"/>',
  qmOutput:
    '<path d="M14.5 5.2A7.4 7.4 0 1 0 14.5 18.8M9.5 12h11.6M17.3 8.2 21.1 12l-3.8 3.8" stroke-width="2.1"/>',
  qmUser:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M12 3.2a4.2 4.2 0 1 1 0 8.4 4.2 4.2 0 0 1 0-8.4zM4.2 19.6c.4-3.9 3.6-6.3 7.8-6.3s7.4 2.4 7.8 6.3c.1.7-.4 1.2-1 1.2H5.2c-.6 0-1.1-.5-1-1.2z"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.4"/><rect x="14" y="3" width="7" height="7" rx="1.4"/><rect x="3" y="14" width="7" height="7" rx="1.4"/><rect x="14" y="14" width="7" height="7" rx="1.4"/>',
  bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  volume: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14"/>',
  mute: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="m23 9-6 6M17 9l6 6"/>',
  mic: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/>',
  gamepad:
    '<path d="M6 11h4M8 9v4M15 12h.01M18 10h.01"/><path d="M17.32 5H6.68a4 4 0 0 0-3.98 3.59l-.9 7.2A2.7 2.7 0 0 0 4.5 19c.9 0 1.7-.5 2.1-1.3L8 15h8l1.4 2.7c.4.8 1.2 1.3 2.1 1.3a2.7 2.7 0 0 0 2.7-3.2l-.9-7.2A4 4 0 0 0 17.32 5z"/>',
  power: '<path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><path d="M12 2v10"/>',
  display: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  bag: '<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><path d="M3 6h18M16 10a4 4 0 0 1-8 0"/>',
  user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  play: '<path d="M7 4.5v15a.8.8 0 0 0 1.2.7l12-7.5a.8.8 0 0 0 0-1.4l-12-7.5A.8.8 0 0 0 7 4.5z" fill="currentColor" stroke="none"/>',
  more: '<circle cx="5" cy="12" r="1.8" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.8" fill="currentColor" stroke="none"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  folderPlus: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><path d="M12 11v6M9 14h6"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
  refresh: '<path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
  trash: '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  star: '<path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/>',
  pin: '<path d="M16 3H8v2l2 2v5l-2 2v2h3v5l1 1 1-1v-5h3v-2l-2-2V7l2-2V3z"/>',
  starFill: '<path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z" fill="currentColor"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  lock: '<rect x="4.5" y="10" width="15" height="11" rx="2"/><path d="M7.5 10V7a4.5 4.5 0 0 1 9 0v3M12 14v3"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  trophy:
    '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0z"/>',
  trophyLocked:
    '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M5 21h7M10 14.2V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 21"/><path d="M18 2H6v7a6 6 0 0 0 6.5 5.98"/><rect x="13" y="14" width="8" height="7" rx="1.5"/><path d="M15 14v-2a2 2 0 0 1 4 0v2"/>',
  rarityUltra: '<polygon points="12 3 21 20 3 20"/><path d="M7.5 11.5h9M5.5 15.5h13"/>',
  rarityVery: '<polygon points="12 3 21 20 3 20"/><path d="M7.5 11.5h9"/>',
  rarityRare: '<polygon points="12 3 21 20 3 20"/><path d="M5.5 15.5h13"/>',
  rarityCommon: '<polygon points="12 3 21 20 3 20"/>',
  storage: '<path d="M22 12H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><path d="M6 16h.01M10 16h.01"/>',
  system: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/>',
  layout: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  keyboard: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M18 13h.01M10 13h4M7 16h10"/>',
  sort: '<path d="m3 16 4 4 4-4M7 20V4M21 8l-4-4-4 4M17 4v16"/>',
  filter: '<path d="M22 3H2l8 9.46V19l4 2v-8.54z"/>',
  // PS5 media gallery: select several (two stacked frames, a tick in the front one)
  selectMedia: '<rect x="7" y="7" width="14" height="14" rx="2.2"/><path d="M3.5 16V5.5a2 2 0 0 1 2-2H16"/><path d="m10.5 14 2.6 2.6 4.6-5"/>',
  // A small "4K"-free, plain play mark for video tiles
  playSolid: '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
  restart: '<path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
  exit: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  minimize: '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>',
  maximize: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
  // Capture menu (PS5 style: a frame with a symbol in its corner)
  clipRecent: '<path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3"/><circle cx="17" cy="17" r="4.2"/><path d="M17 15v2.2l1.4 1"/>',
  screenshot: '<path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3"/><path d="M12.6 15.4h1.6l.9-1.3h3.8l.9 1.3h1.6a.6.6 0 0 1 .6.6V21a.6.6 0 0 1-.6.6h-8.8A.6.6 0 0 1 12 21v-5a.6.6 0 0 1 .6-.6z"/><circle cx="17" cy="18.3" r="1.5"/>',
  record: '<path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3"/><circle class="rec-dot" cx="17" cy="17" r="3.6" fill="currentColor" stroke="none"/>',
  recordStop: '<path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3"/><rect class="rec-dot" x="13.8" y="13.8" width="6.4" height="6.4" rx="1.2" fill="currentColor" stroke="none"/>',
  gallery: '<rect x="6" y="3" width="15" height="13" rx="2"/><path d="M3 7v11a2 2 0 0 0 2 2h12"/><path d="m9 13 3-3 2 2 2-2 3 3"/>',
  fCaptures: '<rect x="2.4" y="5.8" width="19.2" height="12.4" rx="2.4" stroke-width="2.2"/><circle cx="12" cy="12" r="2.9" fill="currentColor" stroke="none"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  tag: '<path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><path d="M7 7h.01"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/>',
  sparkle: '<path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>',
  palette: '<circle cx="13.5" cy="6.5" r="1"/><circle cx="17.5" cy="10.5" r="1"/><circle cx="8.5" cy="7.5" r="1"/><circle cx="6.5" cy="12.5" r="1"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.56-2.5 5.56-5.55C21.97 6.01 17.46 2 12 2z"/>',
  accessibility: '<circle cx="12" cy="4.5" r="1.8"/><path d="M4 8.5l8 1.5 8-1.5M12 10v4.5M8.5 21l3.5-6.5 3.5 6.5"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  chevronLeft: '<path d="m15 18-6-6 6-6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  backspace: '<path d="M21 4H8l-7 8 7 8h13a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z"/><path d="m18 9-6 6M12 9l6 6"/>',
  shift: '<path d="M12 3 3 12h5v8h8v-8h5z"/>',
  space: '<path d="M4 10v4h16v-4"/>',
  ethernet: '<path d="M3 5h18v13h-5v3H8v-3H3zM7 5v5m5-5v5m5-5v5"/>',
  networkLock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  wifiWeak: '<path d="M12 20h.01"/>',
  wifiLow: '<path d="M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01"/>',
  wifiMid: '<path d="M5 12.55a11 11 0 0 1 14.08 0M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01"/>',
  wifiOffline: '<path d="M4 4l16 16M5 12a12 12 0 0 1 3-2M9 16a5 5 0 0 1 5 0M12 20h.01M10 5q6-1 12 4"/>',
  wifiFull: '<path d="M5 12a11 11 0 0 1 14 0M1 9a16 16 0 0 1 22 0M9 16a5 5 0 0 1 6 0M12 20h.01"/>',
  wifi: '<path d="M5 12.55a11 11 0 0 1 14.08 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01"/>',
  steam: '<circle cx="12" cy="12" r="10"/><circle cx="15.5" cy="9.5" r="2.5"/><path d="m13.4 11.3-3.9 2.9M2.6 14.5l4.4 1.8"/><circle cx="8.6" cy="15.6" r="2"/>',
  pause: '<rect x="6" y="4.5" width="4" height="15" rx="1.2" fill="currentColor" stroke="none"/><rect x="14" y="4.5" width="4" height="15" rx="1.2" fill="currentColor" stroke="none"/>',
  skipNext: '<path d="M5 5.2v13.6a.8.8 0 0 0 1.25.66l9.4-6.8a.8.8 0 0 0 0-1.32l-9.4-6.8A.8.8 0 0 0 5 5.2z" fill="currentColor" stroke="none"/><rect x="16.6" y="4.5" width="2.6" height="15" rx="1" fill="currentColor" stroke="none"/>',
  skipPrev: '<path d="M19 5.2v13.6a.8.8 0 0 1-1.25.66l-9.4-6.8a.8.8 0 0 1 0-1.32l9.4-6.8A.8.8 0 0 1 19 5.2z" fill="currentColor" stroke="none"/><rect x="4.8" y="4.5" width="2.6" height="15" rx="1" fill="currentColor" stroke="none"/>',
  bluetooth: '<path d="m7 7 10 10-5 5V2l5 5L7 17"/>',
  chat: '<path d="M4.5 5h15a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.6 3.6V17H4.5A1.5 1.5 0 0 1 3 15.5v-9A1.5 1.5 0 0 1 4.5 5z"/><path d="M7.5 9.5h9M7.5 12.8h6"/>',
  // Game Base tabs (PS5): two smiling faces, a headset, two speech bubbles; and a "card" with a face.
  friends:
    '<rect x="9.5" y="2.8" width="11.7" height="11.7" rx="3.2"/><path d="M13.1 10.3c1 .9 3.5.9 4.5 0M13.4 7.2h.01M17.3 7.2h.01"/><path d="M9.5 8.9H6.2A3.2 3.2 0 0 0 3 12.1v5.7A3.2 3.2 0 0 0 6.2 21h5.7a3.2 3.2 0 0 0 3.2-3.2v-3.3"/><path d="M6.6 17.1c1 .9 3.5.9 4.5 0M6.9 13.8h.01"/>',
  headset: '<path d="M4.5 15v-3a7.5 7.5 0 0 1 15 0v3"/><path d="M19.5 14.5v3a1.8 1.8 0 0 1-1.8 1.8H16.5v-6.6h1.2a1.8 1.8 0 0 1 1.8 1.8M4.5 14.5v3a1.8 1.8 0 0 0 1.8 1.8h1.2v-6.6H6.3a1.8 1.8 0 0 0-1.8 1.8"/><path d="M7.5 19.3c0 1.3 1.5 1.9 3.8 1.9h1.2"/>',
  messages:
    '<path d="M3 5.6A2.6 2.6 0 0 1 5.6 3h8.3a2.6 2.6 0 0 1 2.6 2.6v4.2a2.6 2.6 0 0 1-2.6 2.6H8.4L5 15.3v-3a2.6 2.6 0 0 1-2-2.5z"/><path d="M19 8.7a2.6 2.6 0 0 1 2 2.5v4.2a2.6 2.6 0 0 1-2 2.5v3l-3.4-2.9H11a2.6 2.6 0 0 1-2.4-1.6"/>',
  friendsCard: '<rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M8.7 13.3c1.7 1.5 4.9 1.5 6.6 0M9.2 9.9h.01M14.8 9.9h.01"/>',
  discord:
    '<path d="M8.6 5.6a15 15 0 0 1 6.8 0l.7-1.3a15.6 15.6 0 0 1 3.9 1.3c2 3 3 6.5 2.6 10.4a15.7 15.7 0 0 1-4.7 2.4l-1-1.7M7.1 16.7l-1 1.7a15.7 15.7 0 0 1-4.7-2.4C1 12.1 2 8.6 4 5.6a15.6 15.6 0 0 1 3.9-1.3l.7 1.3"/><path d="M6.9 15.8c3.3 1.5 6.9 1.5 10.2 0"/><circle cx="9.1" cy="11.6" r="1.4"/><circle cx="14.9" cy="11.6" r="1.4"/>',
  phoneCall:
    '<path d="M5.2 3.5h3l1.6 4.1-2.1 1.3a11.2 11.2 0 0 0 5.4 5.4l1.3-2.1 4.1 1.6v3a2 2 0 0 1-2 2A16.1 16.1 0 0 1 3.2 5.5a2 2 0 0 1 2-2z"/><path d="M15 3.2a5.8 5.8 0 0 1 5.8 5.8M15 6.8A2.2 2.2 0 0 1 17.2 9"/>',
  party: '<circle cx="9" cy="8" r="3.6"/><path d="M2.5 20.5a6.5 6.5 0 0 1 13 0"/><circle cx="17.2" cy="9.2" r="2.7"/><path d="M16.6 14.4a5.2 5.2 0 0 1 5 6.1"/>',
  micOff:
    '<path d="m2 2 20 20"/><path d="M15 9.34V5a3 3 0 0 0-5.94-.6"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><path d="M17 16.95A7 7 0 0 1 5 12v-2M19 10v2a7 7 0 0 1-.11 1.23M12 19v3"/>',
  headphonesOff: '<path d="M3 18v-6a9 9 0 0 1 15.4-6.33M21 12v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/><path d="m2 2 20 20"/>',
  phoneOff:
    '<path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91"/><path d="M23 1 1 23"/>',
  headphones: '<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/>',
  speaker: '<rect x="4" y="2" width="16" height="20" rx="2.5"/><circle cx="12" cy="14" r="4"/><path d="M12 6h.01"/>',
  mouse: '<rect x="6" y="3" width="12" height="18" rx="6"/><path d="M12 7v4"/>',
  phone: '<rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/>',
  nightLight: '<path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7z"/><path d="M17 3v3M15.5 4.5h3"/>',
  fBluetooth:
    '<mask id="clm-bt"><rect width="24" height="24" fill="#fff"/><path d="m8.4 8.6 7.2 6.8-3.6 3.4V5.2l3.6 3.4-7.2 6.8" stroke="#000" stroke-width="1.9" fill="none" stroke-linecap="round" stroke-linejoin="round"/></mask><rect x="3.4" y="1.8" width="17.2" height="20.4" rx="8.6" fill="currentColor" stroke="none" mask="url(#clm-bt)"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
  // Filled glyphs for the settings root (PS5 style)
  fLibrary:
    '<g fill="currentColor" stroke="none"><rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><path d="M14.6 14h4.8a1.9 1.9 0 0 1 1.86 1.6l.5 3.1a1.5 1.5 0 0 1-2.6 1.25l-.9-1.05h-3.5l-.9 1.05a1.5 1.5 0 0 1-2.6-1.25l.5-3.1A1.9 1.9 0 0 1 14.6 14z"/></g>',
  fHome: '<path fill="currentColor" stroke="none" d="M12 2.8 2.6 10.3c-.45.36-.2 1.1.38 1.1H5V20a1 1 0 0 0 1 1h4.4v-5.8h3.2V21H18a1 1 0 0 0 1-1v-8.6h2.02c.58 0 .83-.74.38-1.1z"/>',
  fUsers:
    '<mask id="clm-user"><rect width="24" height="24" fill="#fff"/><circle cx="8.9" cy="10" r="1.45" fill="#000"/><circle cx="15.1" cy="10" r="1.45" fill="#000"/><path d="M8.4 14.1c1 1.35 2.2 2 3.6 2s2.6-.65 3.6-2" stroke="#000" stroke-width="1.8" fill="none"/></mask><rect x="2.8" y="2.8" width="18.4" height="18.4" rx="4.6" fill="currentColor" stroke="none" mask="url(#clm-user)"/>',
  fSystem: '<g fill="currentColor" stroke="none"><path d="M12 2.4 20.6 6.9 12 11.3 3.4 6.9z"/><path d="M2.9 8.3l8.4 4.3v9.2l-8.4-4.4z"/><path d="M21.1 8.3l-8.4 4.3v9.2l8.4-4.4z"/></g>',
  fStorage: '<g fill="currentColor" stroke="none"><ellipse cx="12" cy="5.8" rx="8" ry="3.1"/><path d="M4 8v10.1c0 1.75 3.6 3.15 8 3.15s8-1.4 8-3.15V8c-1.6 1.45-4.6 2.3-8 2.3S5.6 9.45 4 8z"/></g>',
  fSound: '<path fill="currentColor" stroke="none" d="M3 9h4l5.6-4.6c.4-.33 1-.04 1 .48v14.24c0 .52-.6.81-1 .48L7 15H3a.8.8 0 0 1-.8-.8V9.8A.8.8 0 0 1 3 9z"/><path d="M16.6 8.8a4.6 4.6 0 0 1 0 6.4M19.2 6.2a8.4 8.4 0 0 1 0 11.6" stroke-width="2"/>',
  fScreen: '<rect x="2.4" y="5.8" width="19.2" height="12.4" rx="1.2" stroke-width="2.4"/>',
  fAccessories:
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M7.1 5.6h9.8a4.4 4.4 0 0 1 4.33 3.6l1.12 6.3a2.9 2.9 0 0 1-5.1 2.35L15.2 15H8.8l-2.05 2.85a2.9 2.9 0 0 1-5.1-2.35L2.77 9.2A4.4 4.4 0 0 1 7.1 5.6zM7.2 8.4v1.75H5.45v1.6H7.2v1.75h1.6v-1.75h1.75v-1.6H8.8V8.4zm9 .45a1.05 1.05 0 1 0 0 2.1 1.05 1.05 0 0 0 0-2.1zm-1.9 2.3a1.05 1.05 0 1 0 0 2.1 1.05 1.05 0 0 0 0-2.1z"/>',
  fGuide:
    '<path fill="currentColor" stroke="none" d="M4 4.6C4 3.7 4.7 3 5.6 3H11v16.4c-.9-.7-2-1-3.2-1H5.6c-.9 0-1.6-.7-1.6-1.6zM13 3h5.4c.9 0 1.6.7 1.6 1.6v12.2c0 .9-.7 1.6-1.6 1.6h-2.2c-1.2 0-2.3.3-3.2 1z"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  browser: '<circle cx="12" cy="12" r="9" stroke-dasharray="1.8 2.4"/><path d="M5 10l1.2 4 1.3-3 1.3 3 1.2-4M10.5 10l1.2 4 1.3-3 1.3 3 1.2-4M16 10l1.2 4 1.3-3 1.3 3 1.2-4" stroke-width="1.3"/>',
  // The PS5's Explore: a ring open at the lower left, a rocket's head flying up
  // and to the right out of it, two trails behind.
  explore:
    '<path d="M3.39 14.63A9 9 0 1 1 9.37 20.61"/><path d="M17.9 5.9 7 10.6l3.9 2.1 2.3 4.2zM14.35 9.45m-1.15 0a1.15 1.15 0 1 0 2.3 0a1.15 1.15 0 1 0-2.3 0" fill="currentColor" stroke="none" fill-rule="evenodd"/><path d="M4.2 17.6l4.4-4.3M6.6 20l3.1-3.1"/>',
  drive: '<rect x="2.5" y="13" width="19" height="7" rx="1.8"/><path d="M5.5 5.6A2 2 0 0 1 7.3 4.5h9.4a2 2 0 0 1 1.8 1.1L21.5 13h-19z"/><path d="M17.5 16.5h.01M14.5 16.5h.01"/>',
  fAbout:
    '<mask id="clm-info"><rect width="24" height="24" fill="#fff"/><circle cx="12" cy="7.6" r="1.35" fill="#000"/><rect x="10.85" y="10.3" width="2.3" height="7" rx="1.1" fill="#000"/></mask><circle cx="12" cy="12" r="9.6" fill="currentColor" stroke="none" mask="url(#clm-info)"/>',
};

/* ------------------------------------------------------------------ */
/* One stroke per icon                                                 */
/* ------------------------------------------------------------------ */

// Most icons are drawn in a see-through colour. Each line or shape was its
// own element, so where two met or crossed (a music note's stem and head, a
// magnifier's handle and lens) the colour was painted twice and showed as a
// brighter spot. An icon's plain strokes are joined into one path, and one
// path's stroke is painted once however it overlaps itself. Filled shapes,
// masks and transformed parts are left as they are.

const n = (v) => +(+v || 0).toFixed(3);
const ellipse = (cx, cy, rx, ry) => `M${n(cx - rx)} ${cy}a${rx} ${ry} 0 1 0 ${n(2 * rx)} 0a${rx} ${ry} 0 1 0 ${n(-2 * rx)} 0z`;
const PATH = {
  // A path that starts with a relative move starts from 0,0.
  path: (a) => (/^\s*m/.test(a.d) ? 'M0 0' : '') + a.d,
  circle: (a) => ellipse(n(a.cx), n(a.cy), n(a.r), n(a.r)),
  ellipse: (a) => ellipse(n(a.cx), n(a.cy), n(a.rx), n(a.ry)),
  line: (a) => `M${n(a.x1)} ${n(a.y1)}L${n(a.x2)} ${n(a.y2)}`,
  polyline: (a) => `M${a.points.trim()}`,
  polygon: (a) => `M${a.points.trim()}z`,
  rect: (a) => {
    const x = n(a.x), y = n(a.y), w = n(a.width), h = n(a.height);
    const rx = Math.min(n(a.rx ?? a.ry), w / 2);
    const ry = Math.min(n(a.ry ?? a.rx), h / 2);
    if (!rx || !ry) return `M${x} ${y}h${w}v${h}h${-w}z`;
    const arc = (dx, dy) => `a${rx} ${ry} 0 0 1 ${dx} ${dy}`;
    return `M${n(x + rx)} ${y}h${n(w - 2 * rx)}${arc(rx, ry)}v${n(h - 2 * ry)}${arc(-rx, ry)}h${n(2 * rx - w)}${arc(-rx, -ry)}v${n(2 * ry - h)}${arc(rx, -ry)}z`;
  },
};
const GEOMETRY = new Set(['d', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'width', 'height', 'x1', 'y1', 'x2', 'y2', 'points']);
const STYLE = new Set(['stroke-width', 'stroke-linecap', 'stroke-linejoin']);

/** The icon's markup with its plain strokes (same width, caps and joins) as one path. */
function joinStrokes(markup) {
  const parts = [];
  const groups = new Map();
  for (const [whole, tag, attrText] of markup.matchAll(/<(\w+)((?:\s+[\w-]+="[^"]*")*)\s*\/>|<(\w+)[^>]*>[\s\S]*?<\/\3>/g)) {
    const attrs = {};
    if (tag) for (const [, k, v] of attrText.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[k] = v;
    const plain = tag && PATH[tag] && Object.entries(attrs).every(([k, v]) => GEOMETRY.has(k) || STYLE.has(k) || (k === 'fill' && v === 'none'));
    if (!plain) {
      parts.push(whole);
      continue;
    }
    const style = Object.keys(attrs).filter((k) => STYLE.has(k)).sort().map((k) => ` ${k}="${attrs[k]}"`).join('');
    if (!groups.has(style)) {
      groups.set(style, []);
      parts.push({ style });
    }
    groups.get(style).push(PATH[tag](attrs));
  }
  return parts.map((p) => (typeof p === 'string' ? p : `<path d="${groups.get(p.style).join('')}"${p.style}/>`)).join('');
}

P.windowed = P.minimize;
// The power options (power.js): sleep as a moon, turning off as the power sign.
P.rest = P.moon;
P.powerOff = P.power;
// The quick menu's panels (their PS5 icons in scripts/ps5-icons.js).
P.soundSpeaking = P.volume;
P.shuffle = '<path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/>';
P.repeat = '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>';
P.repeatOne = P.repeat + '<path d="M11 10h1v4"/>';
P.controller = P.gamepad;
P.controllerUsb = P.gamepad;
P.psUser = P.user;
P.logout = P.exit;

const joined = new Map();

// The PS5's own icons, when this copy has them: scripts/ps5-icons.js makes
// ps5icons.js from a PS5 firmware dump (Sony's artwork, so it stays on the PC
// it was made on and out of git). Without it the line icons above are used.
let PS5 = null;
try {
  PS5 = (await import('./ps5icons.js')).default;
} catch {}

/** Whether the PS5's own icons are in. */
export const hasPs5Icons = !!PS5;

// Drawn in the PS5's manner (solid, in its 64-unit box) for what the PS5 has
// no icon of; used with its icons only.
const BOX64 = '7.4 7.4 49.2 49.2';
const OWN = {
  // Sleep: a crescent moon.
  moon: [BOX64, '<path d="M27.91 15.11A19 19 0 1 0 48.89 36.09 15 15 0 0 1 27.91 15.11z"/>'],
  // Night light: a smaller moon with a sparkle in its hollow.
  nightLight: [
    BOX64,
    '<path d="M25.97 20.13A16 16 0 1 0 43.87 38.03 13 13 0 0 1 25.97 20.13z"/><path d="M45 9.5c.9 4.6 2.9 6.6 7.5 7.5-4.6.9-6.6 2.9-7.5 7.5-.9-4.6-2.9-6.6-7.5-7.5 4.6-.9 6.6-2.9 7.5-7.5z"/>',
  ],
  // Minimize: a window (the PS5's screen frame) with a dash low in it.
  minimize: [
    BOX64,
    '<path fill-rule="evenodd" d="M14 14h36a3 3 0 0 1 3 3v30a3 3 0 0 1-3 3H14a3 3 0 0 1-3-3V17a3 3 0 0 1 3-3zm1 4v28h34V18zm7 18h20a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H22a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z"/>',
  ],
  // Show (the PS5's hide icon, spoiler_warning, without its stroke).
  eye: [
    BOX64,
    '<path fill-rule="evenodd" d="M8.5 32C14 23.5 22.5 16 32 16s18 7.5 23.5 16C50 40.5 41.5 48 32 48S14 40.5 8.5 32zm5 0c4.5 5.5 11 12 18.5 12s14-6.5 18.5-12C46 26.5 39.5 20 32 20s-14 6.5-18.5 12zm10 0a8.5 8.5 0 1 0 17 0 8.5 8.5 0 1 0-17 0z"/>',
  ],
  // A label (a game's store).
  tag: [
    BOX64,
    '<path fill-rule="evenodd" d="M13 15a2 2 0 0 1 2-2h16.2a2 2 0 0 1 1.4.6l19.8 19.8a2 2 0 0 1 0 2.8L35.2 51.4a2 2 0 0 1-2.8 0L13.6 32.6a2 2 0 0 1-.6-1.4zm9 3.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 1 0 0-7z"/>',
  ],
  // Sparkles, as in the PS5's Discover and Codex icons.
  sparkle: [
    BOX64,
    '<path d="M27 20c1.9 9.6 6.4 14.1 16 16-9.6 1.9-14.1 6.4-16 16-1.9-9.6-6.4-14.1-16-16 9.6-1.9 14.1-6.4 16-16zM45.5 11c1 4.9 3.1 7 8 8-4.9 1-7 3.1-8 8-1-4.9-3.1-7-8-8 4.9-1 7-3.1 8-8z"/>',
  ],
  // The Options button's three lines.
  menu: [BOX64, '<path d="M15 17h34a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H15a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1zm0 12.5h34a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H15a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1zM15 42h34a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H15a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z"/>'],
  // Steam's logo, solid (Simple Icons, CC0), in the PS5's third-party manner.
  steam: [
    BOX64,
    '<path transform="translate(11 11) scale(1.75)" d="M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.605 0 11.979 0zM7.54 18.21l-1.473-.61c.262.543.714.999 1.314 1.25 1.297.539 2.793-.076 3.332-1.375.263-.63.264-1.319.005-1.949s-.75-1.121-1.377-1.383c-.624-.26-1.29-.249-1.878-.03l1.523.63c.956.4 1.409 1.5 1.009 2.455-.397.957-1.497 1.41-2.454 1.012H7.54zm11.415-9.303c0-1.662-1.353-3.015-3.015-3.015-1.665 0-3.015 1.353-3.015 3.015 0 1.665 1.35 3.015 3.015 3.015 1.663 0 3.015-1.35 3.015-3.015zm-5.273-.005c0-1.252 1.013-2.266 2.265-2.266 1.249 0 2.266 1.014 2.266 2.266 0 1.251-1.017 2.265-2.266 2.265-1.253 0-2.265-1.014-2.265-2.265z"/>',
  ],
  // Steam Store: a solid PS5-style shopping bag with the Steam mark cut out.
  bag: [
    BOX64,
    '<defs><mask id="__ID__bag"><rect width="64" height="64" fill="#fff"/><g transform="translate(21.2 26.5) scale(0.9)"><circle cx="12" cy="12" r="11.5" fill="#000"/><path fill="#fff" d="M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.605 0 11.979 0zM7.54 18.21l-1.473-.61c.262.543.714.999 1.314 1.25 1.297.539 2.793-.076 3.332-1.375.263-.63.264-1.319.005-1.949s-.75-1.121-1.377-1.383c-.624-.26-1.29-.249-1.878-.03l1.523.63c.956.4 1.409 1.5 1.009 2.455-.397.957-1.497 1.41-2.454 1.012H7.54zm11.415-9.303c0-1.662-1.353-3.015-3.015-3.015-1.665 0-3.015 1.353-3.015 3.015 0 1.665 1.35 3.015 3.015 3.015 1.663 0 3.015-1.35 3.015-3.015zm-5.273-.005c0-1.252 1.013-2.266 2.265-2.266 1.249 0 2.266 1.014 2.266 2.266 0 1.251-1.017 2.265-2.266 2.265-1.253 0-2.265-1.014-2.265-2.265z"/></g></mask></defs>' +
      '<path d="M22.5 22v-1.2a9.5 9.5 0 0 1 19 0V22h-3.8v-1.2a5.7 5.7 0 0 0-11.4 0V22z"/>' +
      '<path mask="url(#__ID__bag)" d="M13.8 22h36.4a2.4 2.4 0 0 1 2.38 2.15l2.2 23.8A4.4 4.4 0 0 1 50.4 52.8H13.6a4.4 4.4 0 0 1-4.38-4.85l2.2-23.8A2.4 2.4 0 0 1 13.8 22z"/>',
  ],
};

let uid = 0;

/** The PS5's icon (or ours in its manner) by the launcher's name, as markup; '' when there is none. */
export function ps5Icon(name, cls = '') {
  const ps = PS5 && (PS5[name] || OWN[name]);
  if (!ps) return '';
  // (Ids made unique per drawing: a mask or gradient in a hidden copy stops drawing in the others.)
  const body = ps[1].includes('__ID__') ? ps[1].replace(/__ID__/g, `p5i${++uid}-`) : ps[1];
  return `<svg class="ic ps5 ${cls}" viewBox="${ps[0]}" fill="currentColor" aria-hidden="true">${body}</svg>`;
}

export function icon(name, cls = '') {
  if (!P[name] && !(PS5 && (PS5[name] || OWN[name]))) name = 'info';
  const ps = ps5Icon(name, cls);
  if (ps) return ps;
  if (!joined.has(name)) joined.set(name, joinStrokes(P[name]));
  return `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${joined.get(name)}</svg>`;
}

export function iconEl(name, cls = '') {
  const t = document.createElement('template');
  t.innerHTML = icon(name, cls);
  return t.content.firstElementChild;
}

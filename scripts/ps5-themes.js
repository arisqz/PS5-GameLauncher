// node scripts/ps5-themes.js <PS5 dump folder>
//
// Builds renderer/media/ps5theme/ from a PS5 firmware dump: the art of the
// PS5's 30th Anniversary designs (System › Appearance › PlayStation 1-4), from
// system/vsh_asset. Each design has
//   homeui_psN.dds                the band across the top of Home
//   control_center_psN_top.dds    the corner behind the quick menu's clock
//   control_center_psN_bottom.dds the band behind the quick menu's cards
// (BC7 textures, made into PNGs here: scripts/bc7.js), plus manifest.json with
// their sizes on a 1080p screen, where the PS5 shows them at 3/4 of their own.
// Also the PS5's own previews of each design, PS5 included (its Settings app,
// NPXS40008 …/system/appearance/assets/texture/30thAnniv_Settings_Preview_*):
// the setup's Appearance step shows them.
// Without the folder, the designs change the background light and the colours
// only.
//
// The pictures are Sony's: the folder is gitignored like the SST font and
// must never be committed or published.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { readDds, decodeBc7, isBc7 } = require('./bc7');

const root = process.argv[2];
if (!root || !fs.existsSync(root)) {
  console.error('Usage: node scripts/ps5-themes.js <PS5 dump folder>');
  process.exit(1);
}
const OUT = path.join(__dirname, '..', 'renderer', 'media', 'ps5theme');

// The folder holding homeui_ps.dds.
function find(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.isFile() && e.name === 'homeui_ps.dds') return d;
  }
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) {
      const r = find(path.join(d, e.name));
      if (r) return r;
    }
  }
  return null;
}
const src = find(root);
if (!src) {
  console.error('No homeui_ps.dds in that folder (the 30th Anniversary art is in system/vsh_asset).');
  process.exit(1);
}

/* PNG ------------------------------------------------------------------ */
const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(b) {
  let c = -1;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const paeth = (a, b, c) => {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
/** RGBA8 to PNG, each row with the filter that makes it smallest (the usual guess: least sum). */
function png(rgba, w, h) {
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  const cand = Array.from({ length: 5 }, () => Buffer.alloc(stride));
  const zero = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const up = y ? rgba.subarray((y - 1) * stride, y * stride) : zero;
    let best = 0, bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      const o = cand[f];
      let sum = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? row[i - 4] : 0, b = up[i], c = i >= 4 ? up[i - 4] : 0;
        const v = (row[i] - (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c))) & 255;
        o[i] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) { bestSum = sum; best = f; }
    }
    raw[y * (stride + 1)] = best;
    cand[best].copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // 8 bits
  ihdr[9] = 6; // RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/* The designs --------------------------------------------------------- */
// (Emptied rather than removed: the folder may be open somewhere.)
fs.mkdirSync(OUT, { recursive: true });
for (const e of fs.readdirSync(OUT)) fs.rmSync(path.join(OUT, e), { recursive: true, force: true });

// The PS5 names the PS1's files without its 1.
const PARTS = [
  ['header', (n) => `homeui_${n}.dds`],
  ['top', (n) => `control_center_${n}_top.dds`],
  ['bottom', (n) => `control_center_${n}_bottom.dds`],
];
const themes = {};
for (const [id, name] of [['ps1', 'ps'], ['ps2', 'ps2'], ['ps3', 'ps3'], ['ps4', 'ps4']]) {
  const t = {};
  for (const [part, file] of PARTS) {
    const f = path.join(src, file(name));
    if (!fs.existsSync(f)) {
      console.warn(`  missing ${file(name)}`);
      continue;
    }
    const d = readDds(fs.readFileSync(f));
    if (!isBc7(d.format)) {
      console.warn(`  ${file(name)}: not BC7 (format ${d.format}), skipped`);
      continue;
    }
    const out = `${id}-${part}.png`;
    fs.writeFileSync(path.join(OUT, out), png(decodeBc7(d.data, d.width, d.height), d.width, d.height));
    // Its size on a 1080p screen (the PS5's layout), in rem (10 px at 1080p).
    t[part] = { file: out, w: (d.width * 0.75) / 10, h: (d.height * 0.75) / 10 };
    console.log(`  ${out}  ${d.width}x${d.height}`);
  }
  if (Object.keys(t).length) themes[id] = t;
}

// The previews (PNGs already): the quick menu's ("CC") and Settings' ("list").
function findFile(d, name, depth = 0) {
  if (depth > 12) return null;
  let entries;
  try {
    entries = fs.readdirSync(d, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) if (e.isFile() && e.name === name) return path.join(d, e.name);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const r = findFile(path.join(d, e.name), name, depth + 1);
    if (r) return r;
  }
  return null;
}
const first = findFile(root, '30thAnniv_Settings_Preview_PS5_CC.png');
if (!first) console.warn('  no 30thAnniv_Settings_Preview_*.png (NPXS40008): no previews');
else {
  const dir = path.dirname(first);
  for (const [id, name] of [['ps1', 'PS'], ['ps2', 'PS2'], ['ps3', 'PS3'], ['ps4', 'PS4'], ['ps5', 'PS5']]) {
    for (const [part, kind] of [['preview', 'CC'], ['previewList', 'list']]) {
      const f = path.join(dir, `30thAnniv_Settings_Preview_${name}_${kind}.png`);
      if (!fs.existsSync(f)) continue;
      const out = `${id}-${part === 'preview' ? 'preview' : 'preview-list'}.png`;
      fs.copyFileSync(f, path.join(OUT, out));
      (themes[id] = themes[id] || {})[part] = { file: out };
      console.log(`  ${out}`);
    }
  }
}

fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({ generated: 'scripts/ps5-themes.js', themes }, null, 2));
console.log(`${Object.keys(themes).length} designs -> ${path.relative(process.cwd(), OUT)}`);

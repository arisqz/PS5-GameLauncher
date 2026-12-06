// node scripts/ps5-boot.js <PS5 dump folder> [--ffmpeg <ffmpeg.exe>]
//
// Builds renderer/media/ps5boot/ from a PS5 firmware dump: what the cold boot
// (Settings › System › Startup › Cold Boot Animation, ui/coldboot.js) needs.
//
//   particle0.png, particle1.png
//       The shell's large-particle colour maps (system_ex/vsh_asset/
//       Sce.Vsh.ShellUI.BGLayer.Particle0/1.gnf): 480 x 270 BC7, stored in
//       the GPU's 4 KB "S" tiling (blocks 16 x 16 to a tile, the block
//       address bits y0 y1 x0 x1 y2 x2 y3 x3). The cold boot's bokeh takes
//       its colours from Particle0.
//   psbutton.webm (or psbutton_press.mp4)
//       The "Press the PS button" animation (system_ex/vsh_asset/
//       psbutton_press.mp4, 1000 x 1000 HEVC). WebView2 plays HEVC only with
//       the HEVC Video Extensions, so it's made into VP9 when an ffmpeg with
//       an HEVC decoder and libvpx-vp9 is at hand (--ffmpeg, FFMPEG, or on
//       PATH); otherwise the MP4 is copied as it is.
//   manifest.json
//
// Without the folder the cold boot still plays, with a colour map and a PS
// button of its own. The files are Sony's: the folder is gitignored like the
// SST font and must never be committed or published.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { decodeBc7 } = require('./bc7');

const args = process.argv.slice(2);
const root = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--ffmpeg');
const ffArg = args.includes('--ffmpeg') ? args[args.indexOf('--ffmpeg') + 1] : null;
if (!root || !fs.existsSync(root)) {
  console.error('Usage: node scripts/ps5-boot.js <PS5 dump folder> [--ffmpeg <ffmpeg.exe>]');
  process.exit(1);
}

const OUT = path.join(__dirname, '..', 'renderer', 'media', 'ps5boot');

/** A file somewhere under the dump (vsh_asset is the usual place). */
function find(dir, re, depth = 0) {
  if (depth > 6) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) if (e.isFile() && re.test(e.name)) return path.join(dir, e.name);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const r = find(path.join(dir, e.name), re, depth + 1);
    if (r) return r;
  }
  return null;
}

// ------------------------------------------------------------ GNF (BC7, 4 KB S)

/**
 * The texture in a single-texture GNF: its T# (GFX10 image descriptor) gives
 * the size, format, tiling and mips; the pixels follow the 4 KB header.
 */
function readGnf(buf) {
  if (buf.toString('latin1', 0, 4) !== 'GNF ') throw new Error('not a GNF');
  const w1 = buf.readUInt32LE(0x14);
  const w2 = buf.readUInt32LE(0x18);
  const w3 = buf.readUInt32LE(0x1c);
  const format = (w1 >>> 20) & 0x1ff;
  const width = (((w2 & 0xfff) << 2) | (w1 >>> 30)) + 1;
  const height = ((w2 >>> 14) & 0x3fff) + 1;
  const swizzle = (w3 >>> 20) & 0x1f;
  const lastLevel = (w3 >>> 16) & 0xf;
  return { format, width, height, swizzle, lastLevel, data: buf.subarray(0x1000) };
}

/** BC7 blocks in GFX10 SW_4KB_S order (128-bit elements) to rows of blocks. */
function untile4kS(data, bw, bh) {
  const ORDER = [['y', 0], ['y', 1], ['x', 0], ['x', 1], ['y', 2], ['x', 2], ['y', 3], ['x', 3]];
  const pitch = Math.ceil(bw / 16);
  const out = Buffer.alloc(bw * bh * 16);
  for (let by = 0; by < bh; by++)
    for (let bx = 0; bx < bw; bx++) {
      const x = bx & 15;
      const y = by & 15;
      let e = 0;
      ORDER.forEach(([c, n], k) => {
        if ((((c === 'x' ? x : y) >> n) & 1) !== 0) e |= 1 << k;
      });
      const at = ((by >> 4) * pitch + (bx >> 4)) * 4096 + e * 16;
      data.copy(out, (by * bw + bx) * 16, at, at + 16);
    }
  return out;
}

const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** RGB8 to PNG (Paeth on every row: these are smooth gradients). */
function png(rgb, w, h) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 4;
    for (let i = 0; i < stride; i++) {
      const v = rgb[y * stride + i];
      const a = i >= 3 ? rgb[y * stride + i - 3] : 0;
      const b = y ? rgb[(y - 1) * stride + i] : 0;
      const c = i >= 3 && y ? rgb[(y - 1) * stride + i - 3] : 0;
      raw[y * (stride + 1) + 1 + i] = (v - paeth(a, b, c)) & 255;
    }
  }
  const chunk = (type, body) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const tb = Buffer.concat([Buffer.from(type, 'latin1'), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(tb));
    return Buffer.concat([len, tb, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function colourMap(n) {
  const file = find(root, new RegExp(`^Sce\\.Vsh\\.ShellUI\\.BGLayer\\.Particle${n}\\.gnf$`, 'i'));
  if (!file) {
    console.warn(`  Particle${n}.gnf: not in the dump`);
    return null;
  }
  const t = readGnf(fs.readFileSync(file));
  // GFX10 image format 0xb5 with 16-byte blocks: BC7 (a 480 x 270 picture, 4 KB S tiles).
  if (t.format !== 0xb5 || t.swizzle !== 5) {
    console.warn(`  Particle${n}.gnf: format 0x${t.format.toString(16)}, swizzle ${t.swizzle} (expected BC7 in 4 KB S tiles)`);
    return null;
  }
  const bw = Math.ceil(t.width / 4);
  const bh = Math.ceil(t.height / 4);
  const rgba = decodeBc7(untile4kS(t.data, bw, bh), bw * 4, bh * 4);
  const rgb = Buffer.alloc(t.width * t.height * 3);
  for (let y = 0; y < t.height; y++)
    for (let x = 0; x < t.width; x++) for (let c = 0; c < 3; c++) rgb[(y * t.width + x) * 3 + c] = rgba[(y * bw * 4 + x) * 4 + c];
  const name = `particle${n}.png`;
  fs.writeFileSync(path.join(OUT, name), png(rgb, t.width, t.height));
  console.log(`  ${name} (${t.width} x ${t.height})`);
  return name;
}

// ------------------------------------------------------------ PS button movie

function ffmpegPath() {
  for (const c of [ffArg, process.env.FFMPEG, 'ffmpeg']) {
    if (!c) continue;
    const r = spawnSync(c, ['-hide_banner', '-encoders'], { encoding: 'utf8' });
    if (r.status === 0 && /libvpx-vp9/.test(r.stdout)) return c;
    if (c !== 'ffmpeg') console.warn(`  ${c}: not an ffmpeg with libvpx-vp9`);
  }
  return null;
}

function psButton() {
  const file = find(root, /^psbutton_press\.mp4$/i);
  if (!file) {
    console.warn('  psbutton_press.mp4: not in the dump');
    return null;
  }
  const ff = ffmpegPath();
  if (ff) {
    const dst = path.join(OUT, 'psbutton.webm');
    const r = spawnSync(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-an', '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '18', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '1', '-pix_fmt', 'yuv420p', dst], { encoding: 'utf8' });
    if (r.status === 0 && fs.existsSync(dst) && fs.statSync(dst).size > 1000) {
      console.log(`  psbutton.webm (VP9, ${Math.round(fs.statSync(dst).size / 1024)} KB)`);
      return 'psbutton.webm';
    }
    console.warn(`  ffmpeg couldn't make it into VP9: ${(r.stderr || '').trim().split('\n').pop()}`);
  } else console.warn('  No ffmpeg with libvpx-vp9 (--ffmpeg <exe>): the HEVC movie is copied as it is, which WebView2 plays only with the HEVC Video Extensions.');
  fs.copyFileSync(file, path.join(OUT, 'psbutton_press.mp4'));
  console.log('  psbutton_press.mp4 (HEVC, as it is)');
  return 'psbutton_press.mp4';
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
console.log(`Writing ${path.relative(process.cwd(), OUT)}:`);
const manifest = { particle0: colourMap(0), particle1: colourMap(1), psButton: psButton() };
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('  manifest.json');

// node scripts/ps5-focus.js <PS5 dump folder, or the image_focus_noise PNG exported from Sce.PlayStation.PUI_UI3.rco>
//
// Builds renderer/media/ps5focus/noise.r8 from a PS5 firmware dump: the noise
// texture the PS5's focus ring draws its light with (PUI UI3 FocusRenderManager's
// NoiseImage, image_focus_noise in Sce.PlayStation.PUI_UI3.rco: 64 x 64, grey).
// It's written as one byte per pixel, row by row from the top. ui/focusfx.js
// uses it when it's there and a noise of its own otherwise.
//
// The texture is Sony's: the folder is gitignored like the SST font and must
// never be committed or published.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const arg = process.argv[2];
if (!arg || !fs.existsSync(arg)) {
  console.error('Usage: node scripts/ps5-focus.js <PS5 dump folder | ..._image_focus_noise_65.png>');
  process.exit(1);
}

// The PNG: given, or found under the dump (the PUI_UI3 resource export).
function find(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const r = find(p);
      if (r) return r;
    } else if (/image_focus_noise.*\.png$/i.test(e.name)) return p;
  }
  return null;
}
const file = fs.statSync(arg).isDirectory() ? find(arg) : arg;
if (!file) {
  console.error('No image_focus_noise PNG under that folder (export Sce.PlayStation.PUI_UI3.rco first).');
  process.exit(1);
}

// A plain PNG reader: 8-bit grey, grey + alpha, RGB, RGBA or palette, not interlaced.
function readPng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let o = 8;
  let w = 0;
  let h = 0;
  let type = 0;
  let plte = null;
  const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o);
    const kind = buf.toString('latin1', o + 4, o + 8);
    const body = buf.subarray(o + 8, o + 8 + len);
    if (kind === 'IHDR') {
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0) throw new Error('only 8-bit, non-interlaced PNGs');
      type = body[9];
    } else if (kind === 'PLTE') plte = Buffer.from(body);
    else if (kind === 'IDAT') idat.push(body);
    else if (kind === 'IEND') break;
    o += 12 + len;
  }
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (!bpp) throw new Error(`PNG colour type ${type}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      px[y * stride + x] = (line[x] + pred) & 255;
    }
  }
  // Palette: each index to its colour's red.
  if (type === 3) for (let i = 0; i < px.length; i++) px[i] = plte[px[i] * 3];
  return { w, h, bpp, px };
}

const { w, h, bpp, px } = readPng(fs.readFileSync(file));
if (w !== 64 || h !== 64) console.warn(`(expected 64 x 64, got ${w} x ${h})`);
const out = Buffer.alloc(w * h);
for (let i = 0; i < w * h; i++) out[i] = px[i * bpp]; // its red (the texture is grey)
const OUT = path.join(__dirname, '..', 'renderer', 'media', 'ps5focus');
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'noise.r8'), out);
console.log(`noise.r8: ${w} x ${h} from ${path.basename(file)} -> ${path.relative(process.cwd(), OUT)}`);

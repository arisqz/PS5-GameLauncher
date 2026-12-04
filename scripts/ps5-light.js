// node scripts/ps5-light.js <eboot.bin of NPXS40087, decrypted on the console>
//
// Builds renderer/media/ps5light/ from the PS5 ShellUI program: the two small
// light textures its background light draws with (floor.r8, the gobo the
// spotlights throw on the floor, and volume.r8, the rays of the light seen in
// the air). ui/ps5light.js uses them when they are there and makes look-alikes
// of its own otherwise.
//
// The program keeps them as two embedded GNF textures, 128 x 128 with one
// byte per pixel, stored in the GPU's tiled order (4 KB blocks of 64 x 64,
// "standard" swizzle). This writes them out untiled, row by row from the top.
//
// The textures are Sony's: the folder is gitignored like the SST font and must
// never be committed or published.

const fs = require('fs');
const path = require('path');

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error('Usage: node scripts/ps5-light.js <...\\NPXS40087\\eboot.bin>');
  process.exit(1);
}
const OUT = path.join(__dirname, '..', 'renderer', 'media', 'ps5light');
const N = 128;

const bin = fs.readFileSync(file);

// Each texture: "GNF " header (0x100 bytes, with the texture descriptor at
// 0x10), then 0x4000 bytes of pixels. Descriptor words 1-3 say 8-bit unorm,
// 128 x 128, 2D, tiled.
const found = [];
for (let at = bin.indexOf('GNF '); at >= 0; at = bin.indexOf('GNF ', at + 4)) {
  if (at + 0x4100 > bin.length) break;
  const w = (i) => bin.readUInt32LE(at + i * 4);
  if (w(1) === 0xf8 && w(3) === 0x4100 && w(5) === 0xc010000c && w(6) === 0x801fc01f && w(7) === 0x90500204) {
    found.push(bin.subarray(at + 0x100, at + 0x4100));
  }
}
if (found.length !== 2) {
  console.error(`Expected 2 light textures in this program, found ${found.length}: is it NPXS40087's eboot.bin, decrypted?`);
  process.exit(1);
}

// Tiled -> rows. Within a 4 KB block the address bits are, low to high:
// x0 x1 x2 x3 y0 y1 y2 y3 y4 x4 y5 x5; blocks go left to right, top to bottom.
const BITS = [['x', 0], ['x', 1], ['x', 2], ['x', 3], ['y', 0], ['y', 1], ['y', 2], ['y', 3], ['y', 4], ['x', 4], ['y', 5], ['x', 5]];
function untile(data) {
  const out = Buffer.alloc(N * N);
  for (let a = 0; a < data.length; a++) {
    const block = a >> 12;
    let x = (block % (N / 64)) * 64;
    let y = Math.floor(block / (N / 64)) * 64;
    BITS.forEach(([c, n], k) => {
      if ((a >> k) & 1) {
        if (c === 'x') x |= 1 << n;
        else y |= 1 << n;
      }
    });
    out[y * N + x] = data[a];
  }
  return out;
}
const [a, b] = found.map(untile);

// The volume texture wraps sideways (a band across the whole width); the floor
// gobo is dark at every edge. Tell them apart by the middle of the side edges.
const sides = (t) => {
  let s = 0;
  for (let y = 40; y < 88; y++) s += t[y * N] + t[y * N + N - 1];
  return s;
};
const [volume, floor] = sides(a) > sides(b) ? [a, b] : [b, a];

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'floor.r8'), floor);
fs.writeFileSync(path.join(OUT, 'volume.r8'), volume);
console.log(`Wrote ${path.relative(process.cwd(), OUT)}: floor.r8, volume.r8 (${N} x ${N}, 8-bit)`);

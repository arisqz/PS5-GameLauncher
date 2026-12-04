// node scripts/ps5-fonts.js <PS5 dump folder, or its fonts folder>
//
// Copies the PS5's own SST (the OpenType files its system software carries:
// SST-Light, SST-Roman, SST-Medium, SST-Bold) into renderer/fonts/sst/, where
// css/base.css looks for them before the TrueType SST. Same letters and
// metrics; Windows draws the PS5's files lighter, as the PS5's text looks.
//
// The fonts are Sony's: the folder is gitignored and must never be committed
// or published (main/localassets.json).

const fs = require('fs');
const path = require('path');

const FILES = ['SST-Light.otf', 'SST-Roman.otf', 'SST-Medium.otf', 'SST-Bold.otf'];

const arg = process.argv[2];
if (!arg || !fs.existsSync(arg)) {
  console.error('Usage: node scripts/ps5-fonts.js <PS5 dump folder | its fonts folder>');
  process.exit(1);
}

// The folder holding SST-Light.otf: given, or found under the dump.
function find(dir, depth = 0) {
  if (FILES.every((f) => fs.existsSync(path.join(dir, f)))) return dir;
  if (depth > 6) return null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const r = find(path.join(dir, e.name), depth + 1);
    if (r) return r;
  }
  return null;
}

const src = find(arg);
if (!src) {
  console.error(`No ${FILES.join(', ')} under ${arg}`);
  process.exit(1);
}
const out = path.join(__dirname, '..', 'renderer', 'fonts', 'sst');
fs.mkdirSync(out, { recursive: true });
for (const f of FILES) fs.copyFileSync(path.join(src, f), path.join(out, f));
console.log(`Copied ${FILES.length} fonts from ${src} to ${out}`);
console.log('An installed launcher reads them from its data folder: run node scripts/ps5-local-assets.js.');

// node scripts/ps5-backgrounds.js <PS5 dump folder>
//
// Builds renderer/media/ps5/ from a PS5 firmware dump: the Welcome Hub (Explore)
// backgrounds of system/vsh_asset, the still 4K pictures and the animated
// loops (1080p H.264, no sound) with their placeholder frames and thumbnails,
// plus manifest.json. Settings › Home Screen › Explore Background offers them
// when the folder is there, and Home shows the chosen one behind Explore.
//
// The pictures are Sony's: the folder is gitignored like the SST font and
// must never be committed or published.

const fs = require('fs');
const path = require('path');

const root = process.argv[2];
if (!root || !fs.existsSync(root)) {
  console.error('Usage: node scripts/ps5-backgrounds.js <PS5 dump folder>');
  process.exit(1);
}
const OUT = path.join(__dirname, '..', 'renderer', 'media', 'ps5');

// The folder holding welcome-hub-background-0-4k.jpg.
function find(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.isFile() && e.name === 'welcome-hub-background-0-4k.jpg') return d;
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
  console.error('No welcome-hub-background-*.jpg in that folder (they are in system/vsh_asset).');
  process.exit(1);
}

// (Emptied rather than removed: the folder may be open somewhere.)
fs.mkdirSync(OUT, { recursive: true });
for (const e of fs.readdirSync(OUT)) fs.rmSync(path.join(OUT, e), { recursive: true, force: true });

const has = (f) => fs.existsSync(path.join(src, f));
const copy = (f, to) => fs.copyFileSync(path.join(src, f), path.join(OUT, to));
const items = [];

// Animated first (as the PS5 lists them): 0-3, then the named ones.
const NAMED = { games: 'Astro Bot', pro: 'PS5 Pro' };
const anim = fs
  .readdirSync(src)
  .map((f) => /^welcome-hub-animated-background-(.+)\.mp4$/.exec(f))
  .filter(Boolean)
  .map((m) => m[1])
  .sort((a, b) => (/^\d+$/.test(a) ? 0 : 1) - (/^\d+$/.test(b) ? 0 : 1) || a.localeCompare(b, undefined, { numeric: true }));
let n = 0;
for (const k of anim) {
  const base = `welcome-hub-animated-background-${k}`;
  const id = `anim-${k}`;
  copy(`${base}.mp4`, `${id}.mp4`);
  if (has(`${base}-placeholder.jpg`)) copy(`${base}-placeholder.jpg`, `${id}.jpg`);
  if (has(`${base}-thumbnail.jpg`)) copy(`${base}-thumbnail.jpg`, `${id}-thumb.jpg`);
  const label = NAMED[k.replace(/-\d+$/, '')] || `Animated ${++n}`;
  items.push({ id, label, video: `${id}.mp4`, poster: has(`${base}-placeholder.jpg`) ? `${id}.jpg` : null, thumb: has(`${base}-thumbnail.jpg`) ? `${id}-thumb.jpg` : null });
}

// The still ones, 4K.
const still = fs
  .readdirSync(src)
  .map((f) => /^welcome-hub-background-(\d+)-4k\.jpg$/.exec(f))
  .filter(Boolean)
  .map((m) => +m[1])
  .sort((a, b) => a - b);
for (const k of still) {
  const id = `bg-${k}`;
  copy(`welcome-hub-background-${k}-4k.jpg`, `${id}.jpg`);
  const thumb = `welcome-hub-background-${k}-thumbnail.jpg`;
  if (has(thumb)) copy(thumb, `${id}-thumb.jpg`);
  items.push({ id, label: `Background ${k + 1}`, image: `${id}.jpg`, thumb: has(thumb) ? `${id}-thumb.jpg` : null });
}

fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({ generated: 'scripts/ps5-backgrounds.js', explore: items }, null, 2) + '\n');
console.log(`${anim.length} animated, ${still.length} still Explore backgrounds -> ${path.relative(process.cwd(), OUT)}`);

// node scripts/ps5-trophies.js <resources folder of a PS5 UI dump>
//
// Extracts the PS5's own trophy grade icons (Platinum, Gold, Silver, Bronze,
// Hidden) and Trophy Level rank emblems (01-10) from Sce.PlayStation.PUI_UI3
// resources into renderer/media/ps5trophy/.
//
// The images are Sony's: renderer/media/ps5trophy/ is gitignored like the SST
// font and never committed or built into the exe; releases ship it in
// ps5assets/ alongside the binary, and the UI falls back to built-in SVG/CSS
// emblems when it is absent.

const fs = require('fs');
const path = require('path');

const dir = process.argv[2] || process.env.PS5_ASSETS;
if (!dir || !fs.existsSync(dir)) {
  console.error('Usage: node scripts/ps5-trophies.js <...\\extracted-Sce.PlayStation.PUI_UI3\\resources>');
  process.exit(1);
}

const OUT = path.join(__dirname, '..', 'renderer', 'media', 'ps5trophy');
fs.mkdirSync(OUT, { recursive: true });

const files = fs.readdirSync(dir);
const find = (pattern) => files.find((f) => pattern.test(f));

const WANT = [
  ['grade-platinum.png', /^r\d+_iconid_trophy_grade1_platinum_119\.png$/i, /^r\d+_iconid_trophy_grade1_platinum_65\.png$/i],
  ['grade-gold.png', /^r\d+_iconid_trophy_grade2_gold_119\.png$/i, /^r\d+_iconid_trophy_grade2_gold_65\.png$/i],
  ['grade-silver.png', /^r\d+_iconid_trophy_grade3_silver_119\.png$/i, /^r\d+_iconid_trophy_grade3_silver_65\.png$/i],
  ['grade-bronze.png', /^r\d+_iconid_trophy_grade4_bronze_119\.png$/i, /^r\d+_iconid_trophy_grade4_bronze_65\.png$/i],
  ['grade-hidden.png', /^r\d+_iconid_trophy_grade_hidden_119\.png$/i, /^r\d+_iconid_trophy_grade_hidden_65\.png$/i],
];

for (let i = 1; i <= 10; i++) {
  const n = String(i).padStart(2, '0');
  WANT.push([
    `rank-${n}.png`,
    new RegExp(`^r\\d+_iconid_trophy_rank_${n}_119\\.png$`, 'i'),
    new RegExp(`^r\\d+_iconid_trophy_rank_${n}_65\\.png$`, 'i'),
  ]);
}

const copied = [];
const missing = [];
for (const [outName, primary, fallback] of WANT) {
  const hit = find(primary) || find(fallback);
  if (!hit) {
    missing.push(outName);
    continue;
  }
  fs.copyFileSync(path.join(dir, hit), path.join(OUT, outName));
  copied.push(outName);
}

fs.writeFileSync(
  path.join(OUT, 'manifest.json'),
  `${JSON.stringify({ grades: ['platinum', 'gold', 'silver', 'bronze', 'hidden'], ranks: 10, files: copied }, null, 2)}\n`
);

console.log(`Wrote ${copied.length} PS5 trophy textures to renderer/media/ps5trophy/`);
if (missing.length) console.warn(`Missing: ${missing.join(', ')}`);

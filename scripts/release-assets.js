// node scripts/release-assets.js [--out <folder>]
//
// The release's copy of Sony's files that this PC has made (main/localassets.json:
// the SST font, the PS5's icons, sounds and pictures from the scripts/ps5-*.js
// generators): the ps5assets folder that goes next to the exe
// (scripts/build-rust.js; package.json build.extraFiles for npm run
// dist:electron). Default --out: dist/ps5assets. Never into git or the exe itself.
//
// Two things differ from renderer/, where the generators put them (renderer/
// keeps everything, lossless, for this PC):
// - The Explore tab's animated backgrounds (media/ps5: the videos, their
//   posters and thumbnails, ~36 MB) stay out; media/ps5/manifest.json lists
//   the still backgrounds only.
// - The PS5's large sounds (sounds/ps5: the menu music and the boot sounds,
//   ENCODE_MIN and up) are Ogg Opus at 256 kbps instead of WAV, about a sixth
//   of the size and hard to tell apart. scripts/encode-opus.js encodes them
//   with Electron's Chromium; they decode to the WAV's length and timing, so
//   the loop points stay. pack.json's "encoded" maps the WAV names to them
//   (sound.js loadBuffer). The short UI sounds and the controller's haptics
//   stay WAV. Encodings are kept in dist/ps5assets-cache, so a build only
//   encodes what changed; without Electron (npm install) the sounds stay WAV.

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const renderer = path.join(root, 'renderer');
const ENCODE_MIN = 1000 * 1000; // bytes
const BITRATE = 256000;
const CACHE = path.join(root, 'dist', 'ps5assets-cache');
// (Bump when encode-opus.js changes what it writes, so cached files are made again.)
const ENCODER = 'opus-1';

function size(p) {
  if (!fs.existsSync(p)) return 0;
  if (!fs.statSync(p).isDirectory()) return fs.statSync(p).size;
  return fs.readdirSync(p).reduce((a, n) => a + size(path.join(p, n)), 0);
}

/** media/ps5: the stills only. */
function copyExplore(from, to) {
  const file = path.join(from, 'manifest.json');
  const manifest = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const animated = ((manifest && manifest.explore) || []).filter((b) => b.video);
  const skip = new Set(animated.flatMap((b) => [b.video, b.poster, b.thumb]).filter(Boolean));
  fs.cpSync(from, to, { recursive: true, filter: (src) => !(path.dirname(src) === from && skip.has(path.basename(src))) });
  if (manifest) {
    manifest.explore = manifest.explore.filter((b) => !b.video);
    fs.writeFileSync(path.join(to, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return { left: animated.length, bytes: [...skip].reduce((a, n) => a + size(path.join(from, n)), 0) };
}

function electronExe() {
  try {
    const exe = require(path.join(root, 'node_modules', 'electron'));
    return typeof exe === 'string' && fs.existsSync(exe) ? exe : null;
  } catch {
    return null;
  }
}

/** sounds/ps5: the large WAVs as Ogg Opus (cached by content). */
function copySounds(from, to, log) {
  const packFile = path.join(from, 'pack.json');
  const pack = fs.existsSync(packFile) ? JSON.parse(fs.readFileSync(packFile, 'utf8')) : null;
  const loops = new Map();
  for (const m of Object.values((pack && pack.music) || {})) {
    if (m && m.file && m.loopEnd > m.loopStart) loops.set(m.file, [m.loopStart, m.loopEnd]);
  }
  const big = fs.readdirSync(from).filter((n) => /\.wav$/i.test(n) && fs.statSync(path.join(from, n)).size >= ENCODE_MIN);
  fs.mkdirSync(CACHE, { recursive: true });
  const plan = big.map((name) => {
    const src = path.join(from, name);
    const hash = crypto.createHash('sha1').update(fs.readFileSync(src)).update(`${ENCODER} ${BITRATE} ${JSON.stringify(loops.get(name) || null)}`).digest('hex').slice(0, 16);
    return { name, src, ogg: name.replace(/\.wav$/i, '.ogg'), cached: path.join(CACHE, `${name.replace(/\.wav$/i, '')}-${hash}.ogg`) };
  });
  const todo = plan.filter((p) => !fs.existsSync(p.cached));
  if (todo.length) {
    const exe = electronExe();
    if (!exe) log.push('  Electron not found (npm install): the PS5 sounds stay WAV');
    else {
      const jobsFile = path.join(CACHE, 'jobs.json');
      fs.writeFileSync(jobsFile, JSON.stringify(todo.map((p) => ({ in: p.src, out: `${p.cached}.part`, bitrate: BITRATE, loop: loops.get(p.name) || null }))));
      let results = null;
      try {
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        const out = execFileSync(exe, [path.join(__dirname, 'encode-opus.js'), jobsFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10 * 60 * 1000, env });
        const line = out.split(/\r?\n/).find((l) => l.startsWith('ENCODED '));
        results = line ? JSON.parse(line.slice(8)) : null;
      } catch (e) {
        log.push(`  The Opus encoder failed (${(e.message || '').split('\n')[0]}): those sounds stay WAV`);
      }
      for (const p of todo) {
        const r = Array.isArray(results) && results.find((x) => x.out === `${p.cached}.part`);
        if (r && r.ok) fs.renameSync(`${p.cached}.part`, p.cached);
        else {
          fs.rmSync(`${p.cached}.part`, { force: true });
          if (results) log.push(`  ${p.name} stays WAV (${(r && r.error) || 'not encoded'})`);
        }
      }
      fs.rmSync(jobsFile, { force: true });
    }
  }
  const encoded = {};
  // Encoded already (sounds/ps5 copied from a release's ps5assets): still named in pack.json.
  for (const [wav, ogg] of Object.entries((pack && pack.encoded) || {})) {
    if (!fs.existsSync(path.join(from, wav)) && fs.existsSync(path.join(from, ogg))) encoded[wav] = ogg;
  }
  for (const p of plan) if (fs.existsSync(p.cached)) encoded[p.name] = p.ogg;
  fs.cpSync(from, to, { recursive: true, filter: (src) => !(path.dirname(src) === from && encoded[path.basename(src)]) });
  for (const p of plan) if (encoded[p.name]) fs.copyFileSync(p.cached, path.join(to, p.ogg));
  if (pack) {
    if (Object.keys(encoded).length) pack.encoded = encoded;
    else delete pack.encoded;
    fs.writeFileSync(path.join(to, 'pack.json'), `${JSON.stringify(pack, null, 2)}\n`);
  }
  const before = plan.filter((p) => encoded[p.name]).reduce((a, p) => a + size(p.src), 0);
  const after = plan.filter((p) => encoded[p.name]).reduce((a, p) => a + size(p.cached), 0);
  return { encoded: plan.filter((p) => encoded[p.name]).length, of: plan.length, before, after };
}

/** Makes the release's ps5assets in `out` (emptied first). */
function prepare(out = path.join(root, 'dist', 'ps5assets')) {
  const { paths } = require(path.join(root, 'main', 'localassets.json'));
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const missing = [];
  const log = [];
  for (const p of paths) {
    // (Without a folder's trailing /: the filters below compare parent folders.)
    const rel = p.replace(/\/$/, '');
    const from = path.join(renderer, rel);
    const to = path.join(out, rel);
    if (!fs.existsSync(from)) {
      missing.push(p);
      continue;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (rel === 'media/ps5') {
      const r = copyExplore(from, to);
      if (r.left) log.push(`  Explore: ${r.left} animated backgrounds left out (${(r.bytes / 1048576).toFixed(0)} MB)`);
    } else if (rel === 'sounds/ps5') {
      const r = copySounds(from, to, log);
      if (r.encoded) log.push(`  Sounds: ${r.encoded} of ${r.of} large WAVs as Ogg Opus ${BITRATE / 1000} kbps (${(r.before / 1048576).toFixed(0)} -> ${(r.after / 1048576).toFixed(1)} MB)`);
    } else fs.cpSync(from, to, { recursive: true });
  }
  return { out, made: paths.length - missing.length, of: paths.length, missing, bytes: size(out), log };
}

module.exports = { prepare };

if (require.main === module) {
  const i = process.argv.indexOf('--out');
  const r = prepare(i > 0 ? path.resolve(process.argv[i + 1]) : undefined);
  console.log(`PS5 files for the release in ${path.relative(root, r.out) || r.out}: ${r.made} of ${r.of} (${(r.bytes / 1048576).toFixed(0)} MB)`);
  for (const l of r.log) console.log(l);
  if (r.missing.length) console.warn(`  Not made on this PC, so not in the release: ${r.missing.join(', ')}`);
}

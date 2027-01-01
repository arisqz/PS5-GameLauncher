// Builds the Rust (Tauri) launcher's release: the exe with the interface
// built in, its setup (src-tauri/installer/installer.nsi) and a portable zip,
// plus latest.yml for the in-app updater. Output: dist/rust/.
//
//   node scripts/build-rust.js            setup + zip
//   node scripts/build-rust.js --no-zip   setup only
//
// Needs Rust (cargo). The setup needs NSIS's makensis: an installed NSIS
// (Program Files, found through the registry too), one on PATH, the copy
// Tauri's CLI or electron-builder downloaded, or MAKENSIS=<path to
// makensis.exe>. Without it the zip is still made.
//
// The PS5 files this PC has made (main/localassets.json: the SST font, the
// PS5's icons, sounds and pictures) go into the release, in a ps5assets
// folder next to the exe; never into git or the exe itself. The release's
// copy leaves out the Explore tab's videos and has the large sounds as Ogg
// Opus (scripts/release-assets.js; the encoder runs in Electron, so npm
// install first).

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const tauri = path.join(root, 'src-tauri');
const native = path.join(root, 'main', 'native');
const out = path.join(root, 'dist', 'rust');
const stage = path.join(out, 'stage');
const version = require(path.join(root, 'package.json')).version;
const EXE = 'PS5 Game Launcher.exe';

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}

// One version everywhere: package.json's.
function syncVersion() {
  const cargo = path.join(tauri, 'Cargo.toml');
  const toml = fs.readFileSync(cargo, 'utf8');
  const next = toml.replace(/^(\[package\][\s\S]*?^version\s*=\s*)"[^"]*"/m, `$1"${version}"`);
  if (next !== toml) fs.writeFileSync(cargo, next);
  const confFile = path.join(tauri, 'tauri.conf.json');
  const conf = JSON.parse(fs.readFileSync(confFile, 'utf8'));
  if (conf.version !== version) {
    conf.version = version;
    fs.writeFileSync(confFile, JSON.stringify(conf, null, 2) + '\n');
  }
}

/** NSIS's install folder from the registry (its setup writes it there), or null. */
function nsisFromRegistry() {
  for (const key of ['HKLM\\SOFTWARE\\WOW6432Node\\NSIS', 'HKLM\\SOFTWARE\\NSIS', 'HKCU\\SOFTWARE\\NSIS']) {
    try {
      const out = execFileSync('reg', ['query', key, '/ve'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const m = /REG_SZ\s+(.+)/.exec(out);
      if (m) return m[1].trim();
    } catch {}
  }
  return null;
}

/** makensis.exe, or null when NSIS isn't on this PC. */
function findMakensis() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const dirs = [
    nsisFromRegistry(),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'NSIS'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'NSIS'),
    path.join(os.homedir(), 'scoop', 'apps', 'nsis', 'current'),
    path.join(local, 'tauri', 'NSIS'),
  ];
  const tries = [process.env.MAKENSIS];
  for (const d of dirs) if (d) tries.push(path.join(d, 'makensis.exe'), path.join(d, 'Bin', 'makensis.exe'));
  const ebCache = path.join(local, 'electron-builder', 'Cache', 'nsis');
  if (fs.existsSync(ebCache)) {
    for (const d of fs.readdirSync(ebCache).sort().reverse()) tries.push(path.join(ebCache, d, 'Bin', 'makensis.exe'), path.join(ebCache, d, 'makensis.exe'));
  }
  for (const t of tries) if (t && fs.existsSync(t)) return t;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const t = dir && path.join(dir, 'makensis.exe');
    if (t && fs.existsSync(t)) return t;
  }
  return null;
}

function sha512(file) {
  return crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64');
}

syncVersion();

// The native helper and its libraries (as `npm run dist:electron`).
for (const s of ['fetch-concentus.js', 'build-native.js', 'fetch-libviiper.js']) run(process.execPath, [path.join(__dirname, s)]);

// The interface to build in: renderer/ without Sony's files (main/localassets.json:
// the SST font, the PS5's icons, sounds and pictures). They go next to the
// exe instead (ps5assets/, below), where the launcher looks for them first.
const ui = path.join(out, 'ui');
const localOnly = require(path.join(root, 'main', 'localassets.json')).paths;
const isLocalOnly = (rel) => localOnly.some((p) => (p.endsWith('/') ? rel.startsWith(p) || `${rel}/` === p : rel === p));
fs.rmSync(ui, { recursive: true, force: true });
let left = 0;
fs.cpSync(path.join(root, 'renderer'), ui, {
  recursive: true,
  filter: (from) => {
    const rel = path.relative(path.join(root, 'renderer'), from).split(path.sep).join('/');
    if (rel && isLocalOnly(rel)) {
      left++;
      return false;
    }
    return true;
  },
});
for (const p of localOnly) if (fs.existsSync(path.join(ui, p))) throw new Error(`${p} would be built in`);
console.log(`\nInterface staged in ${path.relative(root, ui)} (${left} of Sony's files and folders left out)`);

console.log(`\nBuilding the launcher ${version} (release) ...`);
// (Relative to src-tauri/, as in tauri.conf.json: an absolute C:\… reads as a URL, and nothing is built in.)
const frontendDist = path.relative(tauri, ui).split(path.sep).join('/');
run('cargo', ['build', '--release', '--features', 'custom-protocol'], { cwd: tauri, env: { ...process.env, TAURI_CONFIG: JSON.stringify({ build: { frontendDist } }) } });
// The interface is built in (its files' names are in the exe), and Sony's aren't.
{
  const exe = fs.readFileSync(path.join(tauri, 'target', 'release', 'ps5-game-launcher.exe'));
  if (!exe.includes('/js/app.js')) throw new Error('the interface was not built in');
  if (exe.includes('/fonts/sst/SST') || exe.includes('/media/ps5theme/ps')) throw new Error("Sony's files were built in");
}

// Empty the stage rather than remove it: a terminal sitting in it (cd
// dist\rust\stage, to start the exe) keeps the folder itself from going.
fs.mkdirSync(stage, { recursive: true });
for (const name of fs.readdirSync(stage)) {
  try {
    fs.rmSync(path.join(stage, name), { recursive: true, force: true });
  } catch (e) {
    console.error(`\n${path.relative(root, path.join(stage, name))} is in use (${e.code}). Close the launcher started from the stage (and its tray icon), then build again.`);
    process.exit(1);
  }
}
fs.copyFileSync(path.join(tauri, 'target', 'release', 'ps5-game-launcher.exe'), path.join(stage, EXE));
// The stage is the portable layout: programs at the top, the rest in folders.
for (const [f, dir] of [['syshelper.exe', ''], ['libVIIPER.dll', ''], ['Concentus.dll', ''], ['libVIIPER-licenses.txt', 'licenses'], ['Concentus-license.txt', 'licenses']]) {
  const from = path.join(native, f);
  if (!fs.existsSync(from)) {
    if (f === 'syshelper.exe') throw new Error('main/native/syshelper.exe is missing');
    continue;
  }
  fs.mkdirSync(path.join(stage, dir), { recursive: true });
  fs.copyFileSync(from, path.join(stage, dir, f));
}
fs.mkdirSync(path.join(stage, 'icons'));
fs.copyFileSync(path.join(tauri, 'icons', 'icon.ico'), path.join(stage, 'icons', 'icon.ico'));

// The PS5 files this PC has made, in ps5assets/ next to the exe (protocol.rs
// serves them from there; the setup and the zip carry the folder). They come
// from renderer/, where the scripts/ps5-*.js generators put them, and are
// gitignored there. scripts/release-assets.js makes the release's copy: no
// Explore videos, the large sounds as Ogg Opus.
{
  const r = require('./release-assets.js').prepare(path.join(stage, 'ps5assets'));
  console.log(`\nPS5 files in ps5assets/: ${r.made} of ${r.of} (${(r.bytes / 1048576).toFixed(0)} MB)`);
  for (const l of r.log) console.log(l);
  if (r.missing.length) console.warn(`  Not made on this PC, so not in the release: ${r.missing.join(', ')}`);
}

// Portable: the same files without the setup. A portable copy updates itself
// from this zip (src-tauri/src/updater.rs). Made first, so a PC without NSIS
// still gets something to run.
const zipName = `PS5-Game-Launcher-${version}-win-x64.zip`;
const zip = path.join(out, zipName);
fs.rmSync(zip, { force: true });
if (!process.argv.includes('--no-zip')) {
  console.log(`\nMaking ${zipName} ...`);
  // Windows' own tar (Compress-Archive in Windows PowerShell 5 writes folders
  // with backslashes, which other unzip tools take as part of the file name).
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  run(tar, ['-a', '-c', '-f', zip, '-C', stage, ...fs.readdirSync(stage)]);
}

const setupName = `PS5-Game-Launcher-Setup-${version}.exe`;
const setup = path.join(out, setupName);
fs.rmSync(setup, { force: true });
fs.rmSync(path.join(out, 'latest.yml'), { force: true });
const makensis = findMakensis();
if (makensis) {
  console.log(`\nMaking ${setupName} (${makensis}) ...`);
  run(makensis, ['-V2', `-DVERSION=${version}`, `-DSTAGE=${stage}`, `-DOUT=${setup}`, path.join(tauri, 'installer', 'installer.nsi')]);

  // latest.yml, as electron-builder wrote it (the updaters read the sha512):
  // the setup first and at the top level (what the Electron version's updater
  // reads), then the zip.
  const entry = (file) => `  - url: ${path.basename(file)}\n    sha512: ${sha512(file)}\n    size: ${fs.statSync(file).size}\n`;
  const hash = sha512(setup);
  fs.writeFileSync(
    path.join(out, 'latest.yml'),
    `version: ${version}\nfiles:\n${entry(setup)}${fs.existsSync(zip) ? entry(zip) : ''}path: ${setupName}\nsha512: ${hash}\nreleaseDate: '${new Date().toISOString()}'\n`
  );
} else {
  console.error(
    "\nNo setup: NSIS's makensis.exe isn't on this PC (looked in Program Files, the registry, PATH and the build caches)." +
      '\nInstall NSIS from https://nsis.sourceforge.io (its default folder is fine), or set MAKENSIS to a makensis.exe, then build again.' +
      "\nThere's no latest.yml either: a release needs the setup and latest.yml for the in-app updater."
  );
  process.exitCode = 1;
}

console.log(`\nDone: ${out}`);
for (const f of fs.readdirSync(out)) {
  const p = path.join(out, f);
  if (fs.statSync(p).isFile()) console.log(`  ${f}  ${(fs.statSync(p).size / 1048576).toFixed(1)} MB`);
}

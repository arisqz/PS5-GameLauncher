// Builds the Rust (Tauri) launcher's release: the exe with the interface
// built in, its setup (src-tauri/installer/installer.nsi) and a portable zip,
// plus latest.yml for the in-app updater. Output: dist/rust/.
//
//   node scripts/build-rust.js            setup + zip
//   node scripts/build-rust.js --no-zip   setup only
//
// Needs Rust (cargo) and NSIS's makensis: the copy Tauri's CLI or
// electron-builder downloaded, one on PATH, or MAKENSIS=<path to makensis.exe>.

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

function findMakensis() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const tries = [process.env.MAKENSIS, path.join(local, 'tauri', 'NSIS', 'makensis.exe')];
  const ebCache = path.join(local, 'electron-builder', 'Cache', 'nsis');
  if (fs.existsSync(ebCache)) {
    for (const d of fs.readdirSync(ebCache).sort().reverse()) tries.push(path.join(ebCache, d, 'Bin', 'makensis.exe'), path.join(ebCache, d, 'makensis.exe'));
  }
  for (const t of tries) if (t && fs.existsSync(t)) return t;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const t = path.join(dir, 'makensis.exe');
    if (fs.existsSync(t)) return t;
  }
  console.error('makensis.exe not found. Install NSIS, or set MAKENSIS to its makensis.exe.');
  process.exit(1);
}

function sha512(file) {
  return crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64');
}

syncVersion();

// The native helper and its libraries (as `npm run dist`).
for (const s of ['fetch-concentus.js', 'build-native.js', 'fetch-libviiper.js']) run(process.execPath, [path.join(__dirname, s)]);

console.log(`\nBuilding the launcher ${version} (release) ...`);
run('cargo', ['build', '--release', '--features', 'custom-protocol'], { cwd: tauri });

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
fs.copyFileSync(path.join(tauri, 'target', 'release', 'ps5-game-launcher.exe'), path.join(stage, EXE));
for (const f of ['syshelper.exe', 'libVIIPER.dll', 'libVIIPER-licenses.txt', 'Concentus.dll', 'Concentus-license.txt']) {
  const from = path.join(native, f);
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(stage, f));
  else if (f === 'syshelper.exe') throw new Error('main/native/syshelper.exe is missing');
}
fs.copyFileSync(path.join(tauri, 'icons', 'icon.ico'), path.join(stage, 'icon.ico'));
fs.copyFileSync(path.join(root, 'build', 'deps.ps1'), path.join(stage, 'deps.ps1'));

const setupName = `PS5-Game-Launcher-Setup-${version}.exe`;
const setup = path.join(out, setupName);
console.log(`\nMaking ${setupName} ...`);
run(findMakensis(), ['-V2', `-DVERSION=${version}`, `-DSTAGE=${stage}`, `-DOUT=${setup}`, path.join(tauri, 'installer', 'installer.nsi')]);

// latest.yml, as electron-builder wrote it (the updater reads the sha512).
const hash = sha512(setup);
const size = fs.statSync(setup).size;
fs.writeFileSync(
  path.join(out, 'latest.yml'),
  `version: ${version}\nfiles:\n  - url: ${setupName}\n    sha512: ${hash}\n    size: ${size}\npath: ${setupName}\nsha512: ${hash}\nreleaseDate: '${new Date().toISOString()}'\n`
);

if (!process.argv.includes('--no-zip')) {
  // Portable: the same files without the setup (no uninstaller, so the
  // updater sends people to the release page instead of updating in place).
  const zip = path.join(out, `PS5-Game-Launcher-${version}-win-x64.zip`);
  fs.rmSync(zip, { force: true });
  const files = fs.readdirSync(stage).filter((f) => f !== 'deps.ps1' && f !== 'icon.ico').map((f) => `'${path.join(stage, f).replace(/'/g, "''")}'`);
  run('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path ${files.join(',')} -DestinationPath '${zip.replace(/'/g, "''")}' -CompressionLevel Optimal`]);
}

console.log(`\nDone: ${out}`);
for (const f of fs.readdirSync(out)) {
  const p = path.join(out, f);
  if (fs.statSync(p).isFile()) console.log(`  ${f}  ${(fs.statSync(p).size / 1048576).toFixed(1)} MB`);
}

// SPDX-License-Identifier: AGPL-3.0-only
// Linux defaults to Chromium with Rust services. --webkit builds the
// comparison packages. Optional ps5assets/ stays beside the executable.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
if (process.platform !== 'linux' || process.arch !== 'x64') throw Error('Run this build on x86_64 Linux or WSL.');
const root = path.resolve(__dirname, '..');
process.chdir(root);
const name = 'ps5-game-launcher';
const electron = !process.argv.includes('--webkit');
const { version, productName } = require('../src-tauri/tauri.conf.json');
const local = require('../main/localassets.json').paths;
const dest = path.resolve('dist/linux', electron ? '.' : 'webkit');
const target = path.resolve(process.env.CARGO_TARGET_DIR || 'src-tauri/target');
const base = name + '-' + version + '-x86_64';
const run = (bin, ...args) => execFileSync(bin, args, { stdio: 'inherit' });
fs.mkdirSync(dest, {recursive:true});
fs.mkdirSync(target, {recursive:true});
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps5gl-build-'));
function write(file, body, mode=0o644) {
  fs.mkdirSync(path.dirname(file), {recursive:true});
  fs.writeFileSync(file, body, {mode});
}
function copy(file, to, mode) { write(to, fs.readFileSync(file), mode); }
function runtime() {
  const file = process.env.APPIMAGE_RUNTIME || path.join(target, 'runtime-x86_64');
  if (!fs.existsSync(file)) {
    const url = 'https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-x86_64';
    run('curl', '-fsSL', '--proto', '=https', '--proto-redir', '=https', '--max-time', '90', url, '-o', file);
  }
  const bytes = fs.readFileSync(file);
  const digest = process.env.APPIMAGE_RUNTIME_SHA256 || '617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46';
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw Error('Runtime changed. Verify the official AppImage runtime release and set APPIMAGE_RUNTIME and APPIMAGE_RUNTIME_SHA256.');
  }
  return bytes;
}
try {
  const stub = runtime();
  // Fresh filtered input every time, including in working trees with private assets.
  const ui = path.join(temp, 'ui');
  function collect(dir) {
    for (const entry of fs.readdirSync(path.join('renderer', dir), {withFileTypes:true})) {
      const file = path.join(dir, entry.name);
      if (local.some(p => file === p.replace(/\/$/, '') || file.startsWith(p.endsWith('/') ? p : p + '/'))) continue;
      if (entry.isDirectory()) collect(file);
      else if (entry.isFile()) copy(path.join('renderer',file), path.join(ui,file));
      else throw Error('Unsupported renderer entry ' + file);
    }
  }
  collect('');
  for (const p of local) if (fs.existsSync(path.join(ui,p))) throw Error('Local asset in build ' + p);
  process.env.TAURI_CONFIG = JSON.stringify({build:{frontendDist:ui}});
  process.env.CARGO_TARGET_DIR = target;
  run('cargo','build','--manifest-path','src-tauri/Cargo.toml','--locked','--release','--features',electron ? 'custom-protocol,linux-electron' : 'custom-protocol');
  const exe = path.join(target,'release',name);
  const binary = fs.readFileSync(exe);
  for (const p of ['/index.html','/js/app.js','/js/bridge.js']) if (!binary.includes(p)) throw Error('Missing UI ' + p);
  const desktop = '[Desktop Entry]\nType=Application\nName=' + productName + '\nExec=' + name + '\nIcon=' + name + '\nCategories=Game;\nTerminal=false\n';
  const icon = 'src-tauri/icons/128x128@2x.png';
  const app = path.join(temp,'AppDir');
  const runtimeDir = electron ? path.join(app,'runtime') : app;
  write(path.join(runtimeDir,'usr/bin',name),binary,0o755);
  write(path.join(app,name+'.desktop'),desktop);
  copy(icon,path.join(app,name+'.png'));
  fs.symlinkSync(name+'.png',path.join(app,'.DirIcon'));
  write(path.join(app,'AppRun'),'#!/bin/sh\nexec "$APPDIR/usr/bin/'+name+'" "$@"\n',0o755);
  const image = path.join(temp,base+'.AppImage');
  if (electron) {
    const version = require('electron/package.json').version;
    const zip = 'electron-v'+version+'-linux-x64.zip';
    const file = path.join(target,zip);
    if (!fs.existsSync(file)) {
      run('curl','-fsSL','--proto','=https','--proto-redir','=https',
        'https://github.com/electron/electron/releases/download/v'+version+'/'+zip,'-o',file);
    }
    const checksums = JSON.parse(fs.readFileSync(path.join(path.dirname(require.resolve('electron/package.json')),'checksums.json')));
    if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== checksums[zip]) throw Error('Invalid Electron runtime checksum for '+file);
    run('python3','-m','zipfile','-e',file,runtimeDir);
    for (const f of ['electron','chrome_crashpad_handler','chrome-sandbox']) fs.chmodSync(path.join(runtimeDir,f),0o755);
    const entry = path.join(runtimeDir,'resources/app');
    write(path.join(entry,'package.json'),JSON.stringify({name:'ps5gl-electron',main:'main.cjs'}));
    for (const f of ['main.cjs','transport.cjs','preload.cjs']) copy(path.join(__dirname,'linux-electron',f),path.join(entry,f));
    write(path.join(app,name),'#!/bin/sh\nset -eu\nPS5GL_LINUX_HOST=$(readlink -f "$0")\nexport PS5GL_LINUX_HOST\nexec "$(dirname "$PS5GL_LINUX_HOST")/runtime/electron" "$@"\n',0o755);
    write(path.join(app,'AppRun'),'#!/bin/sh\nexec "$APPDIR/'+name+'" "$@"\n',0o755);
  }
  // Some mksquashfs builds truncate an existing file even with -offset.
  const payload = path.join(temp,'root.squashfs');
  run('mksquashfs',app,payload,'-noappend','-all-root','-no-progress','-comp','zstd');
  write(image,Buffer.concat([stub,fs.readFileSync(payload)]),0o755);
  run(image,'--appimage-version');
  const deb = path.join(temp,'deb');
  write(path.join(deb,'DEBIAN/control'),[
    'Package: '+name,'Version: '+version,'Architecture: amd64','Section: games','Priority: optional',
    'Maintainer: Aris <arisqz@users.noreply.github.com>',
    'Depends: libc6 (>= 2.39), libgtk-3-0t64 | libgtk-3-0, libwebkit2gtk-4.1-0 (>= 2.42), libssl3t64 | libssl3, xdg-utils, ' +
      (electron ? 'libnss3, libasound2t64 | libasound2, libgbm1, libxss1, libx11-xcb1, libxtst6' : 'gstreamer1.0-plugins-base, gstreamer1.0-plugins-good'),
    'Recommends: gstreamer1.0-pulseaudio, gstreamer1.0-libav, pulseaudio-utils, bluez, network-manager, libsecret-tools, wmctrl, brightnessctl',
    'Description: Controller-first PC game launcher',''
  ].join('\n'));
  if (electron) {
    const install = path.join(deb,'usr/lib',name);
    fs.cpSync(runtimeDir,path.join(install,'runtime'),{recursive:true});
    copy(path.join(app,name),path.join(install,name),0o755);
    fs.mkdirSync(path.join(deb,'usr/bin'),{recursive:true});
    fs.symlinkSync('../lib/'+name+'/'+name,path.join(deb,'usr/bin',name));
  } else write(path.join(deb,'usr/bin',name),binary,0o755);
  write(path.join(deb,'usr/share/applications',name+'.desktop'),desktop);
  copy(icon,path.join(deb,'usr/share/icons/hicolor/256x256/apps',name+'.png'));
  run('dpkg-deb','-Zzstd','--root-owner-group','--build',deb,path.join(temp,base+'.deb'));
  const portable = path.join(temp,base);
  if (electron) {
    copy(path.join(app,name),path.join(portable,name),0o755);
    fs.renameSync(runtimeDir,path.join(portable,'runtime'));
  } else write(path.join(portable,name),binary,0o755);
  write(path.join(portable,name+'.desktop'),desktop);
  copy(icon,path.join(portable,name+'.png'));
  run('tar','--owner=0','--group=0','-czf',path.join(temp,base+'.tar.gz'),'-C',temp,base);
  const sums = [];
  // Keep the diagnostic helper beside the local builds for native testing.
  copy(path.join(root,'scripts','linux-doctor.sh'),path.join(dest,'linux-doctor.sh'),0o755);
  for (const ext of ['.tar.gz','.deb','.AppImage']) {
    const f = base+ext, output = path.join(dest,f);
    fs.copyFileSync(path.join(temp,f),output);
    if (ext === '.AppImage') fs.chmodSync(output,0o755);
    sums.push(createHash('sha256').update(fs.readFileSync(output)).digest('hex')+'  '+f);
  }
  write(path.join(dest,'SHA256SUMS'),sums.join('\n')+'\n');
  console.log('Linux packages ready in',dest);
} finally {
  fs.rmSync(temp,{recursive:true,force:true});
}

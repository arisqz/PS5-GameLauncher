// node scripts/ps5-local-assets.js [--data <folder>]
//
// Copies Sony's files that this PC has made (main/localassets.json: the SST
// font in renderer/fonts/sst/ and what the scripts/ps5-*.js generators wrote
// from your own PS5 firmware dump) into an installed launcher's data folder,
// <data>/ps5assets/. The data folder is %APPDATA%\PS5 Game Launcher unless
// --data says otherwise (a test instance's --user-data-dir, say).
//
// Since 2.0.0 releases carry these files themselves (ps5assets\ next to the
// exe, which the launcher looks in first), so this is only needed for a build
// without them (one made on a PC that doesn't have them, or before 2.0.0).

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const i = process.argv.indexOf('--data');
const data = i > 0 ? process.argv[i + 1] : path.join(process.env.APPDATA || '', 'PS5 Game Launcher');
if (!data) {
  console.error('Usage: node scripts/ps5-local-assets.js [--data <folder>]');
  process.exit(1);
}
const dest = path.join(data, 'ps5assets');
const { paths } = require(path.join(root, 'main', 'localassets.json'));

let copied = 0;
const failed = [];
for (const p of paths) {
  const from = path.join(root, 'renderer', p);
  const to = path.join(dest, p);
  if (!fs.existsSync(from)) {
    console.log(`  -  ${p} (not made on this PC)`);
    continue;
  }
  try {
    fs.rmSync(to, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
    copied++;
    console.log(`  ok ${p}`);
  } catch (e) {
    // (A launcher left running can hold them; the copy is then partly old.)
    failed.push(p);
    console.log(`  !! ${p} (${e.code || e.message})`);
  }
}
console.log(`${copied} of ${paths.length} copied to ${dest}`);
if (failed.length) {
  console.error(`\nNot refreshed: ${failed.join(', ')}. Close the launcher (and its tray icon), then run: node scripts/ps5-local-assets.js`);
  process.exitCode = 1;
}

// node scripts/ps5-sounds.js <PS5 dump folder> [--vgmstream <vgmstream-cli.exe>]
//
// Builds renderer/sounds/ps5/ from a PS5 firmware dump: the system's UI sounds
// (the snd_* HE-VAG files of Sce.PlayStation.PUI_UI3.rco, exported), the 30th
// Anniversary PS1-PS4 cursor/accept/back sounds, the home-screen music and the
// boot screens' (bgm_home.at9, bgm_onboarding.at9: downmixed to stereo, kept
// up to their loop end with the loop points) and the start-up chimes
// (sfx_*.at9). sound.js offers them as the "PlayStation 5" sound themes and
// menu music when the folder is there.
//
// Decoding needs vgmstream-cli (https://github.com/vgmstream/vgmstream): pass
// --vgmstream, set VGMSTREAM_CLI, or have it on PATH.
//
// The sounds are Sony's: the folder is gitignored like the SST font and must
// never be committed or published.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const args = process.argv.slice(2);
const flag = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args.splice(i, 2)[1] : null;
};
const cli = flag('--vgmstream') || process.env.VGMSTREAM_CLI || 'vgmstream-cli';
const root = args[0];
if (!root || !fs.existsSync(root)) {
  console.error('Usage: node scripts/ps5-sounds.js <PS5 dump folder> [--vgmstream <vgmstream-cli.exe>]');
  process.exit(1);
}
const OUT = path.join(__dirname, '..', 'renderer', 'sounds', 'ps5');

// Every file under the dump, by name (the first one found).
const byName = new Map();
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (!byName.has(e.name.toLowerCase())) byName.set(e.name.toLowerCase(), p);
  }
})(root);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps5-sounds-'));
function decode(src, out, extra = []) {
  // (vgmstream goes by the extension: the exported sounds are .bin.)
  const ext = /_snd_/.test(path.basename(src)) ? '.vag' : path.extname(src);
  const input = path.join(tmp, 'in' + ext);
  fs.copyFileSync(src, input);
  execFileSync(cli, ['-i', ...extra, '-o', out, input], { stdio: 'pipe' });
}
function meta(src) {
  const input = path.join(tmp, 'meta' + path.extname(src));
  fs.copyFileSync(src, input);
  const text = execFileSync(cli, ['-m', input], { encoding: 'utf8' });
  const n = (re) => (re.exec(text) || [])[1];
  return { loopStart: +n(/loop start: (\d+)/) || 0, loopEnd: +n(/loop end: (\d+)/) || 0, rate: +n(/sample rate: (\d+)/) || 48000 };
}

// A PCM WAV cut to its first `frames` frames.
function trimWav(file, frames) {
  const b = fs.readFileSync(file);
  let p = 12;
  let fmt = null;
  while (p + 8 <= b.length) {
    const id = b.toString('latin1', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    if (id === 'fmt ') fmt = { channels: b.readUInt16LE(p + 10), bits: b.readUInt16LE(p + 22) };
    if (id === 'data') {
      const frameBytes = fmt.channels * (fmt.bits / 8);
      const keep = Math.min(size, frames * frameBytes);
      const head = Buffer.from(b.subarray(0, p + 8));
      head.writeUInt32LE(keep, p + 4);
      head.writeUInt32LE(head.length - 8 + keep, 4);
      fs.writeFileSync(file, Buffer.concat([head, b.subarray(p + 8, p + 8 + keep)]));
      return;
    }
    p += 8 + size + (size & 1);
  }
}

// The loudest sample of a PCM16 WAV, in dB below full scale.
function peakDb(file) {
  const b = fs.readFileSync(file);
  let p = 12;
  while (p + 8 <= b.length) {
    const size = b.readUInt32LE(p + 4);
    if (b.toString('latin1', p, p + 4) === 'data') {
      let peak = 1;
      for (let i = p + 8; i + 1 < p + 8 + size; i += 2) peak = Math.max(peak, Math.abs(b.readInt16LE(i)));
      return 20 * Math.log10(peak / 32768);
    }
    p += 8 + size + (size & 1);
  }
  return 0;
}

try {
  execFileSync(cli, ['-V'], { stdio: 'pipe' });
} catch (e) {
  // (It exits non-zero after printing its version; only a missing program matters.)
  if (e.code === 'ENOENT') {
    console.error(`vgmstream-cli not found (${cli}). Pass --vgmstream <path to vgmstream-cli.exe>.`);
    process.exit(1);
  }
}

// (Emptied rather than removed: the folder may be open somewhere.)
fs.mkdirSync(OUT, { recursive: true });
for (const e of fs.readdirSync(OUT)) fs.rmSync(path.join(OUT, e), { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'haptics'), { recursive: true });

// UI sounds: r01541_snd_focus_move_65.bin -> focus_move.wav (the DualSense
// haptic waveforms, *_vibration, apart in haptics/).
const ui = [];
const haptics = [];
for (const [name, p] of byName) {
  const m = /^r\d+_snd_(.+)_65\.bin$/.exec(name);
  if (!m || m[1] === 'undefined') continue;
  const vib = m[1].endsWith('_vibration');
  const file = (vib ? 'haptics/' : '') + m[1].replace(/_vibration$/, '') + '.wav';
  decode(p, path.join(OUT, file));
  (vib ? haptics : ui).push(file);
}

// Music: downmixed to stereo, up to the loop end; it loops from loopStart.
// Home's, and the boot screens' (the PS5's BG layer plays bgm_onboarding from
// its cold boot into the user select).
const music = {};
for (const [key, name] of [['home', 'bgm_home.at9'], ['onboarding', 'bgm_onboarding.at9']]) {
  const src = byName.get(name);
  if (!src) continue;
  const m = meta(src);
  const file = name.replace('.at9', '.wav');
  decode(src, path.join(OUT, file), ['-D', '2']);
  if (m.loopEnd) trimWav(path.join(OUT, file), m.loopEnd);
  // (Its own gain to peak at -6 dB: the PS5 mixes its music very low.)
  music[key] = { file, loopStart: m.loopStart / m.rate, loopEnd: m.loopEnd / m.rate, gainDb: +(-6 - peakDb(path.join(OUT, file))).toFixed(1) };
}

// Start-up: the power-on chime, waking from rest, first boot, the move into Home.
const boot = {};
for (const [key, name] of [['cold', 'sfx_coldboot.at9'], ['warm', 'sfx_warmboot.at9'], ['initial', 'sfx_initialboot.at9'], ['transition', 'sfx_transition.at9']]) {
  const src = byName.get(name);
  if (!src) continue;
  const file = name.replace('.at9', '.wav');
  decode(src, path.join(OUT, file), ['-D', '2']);
  boot[key] = file;
}

fs.rmSync(tmp, { recursive: true, force: true });

// One gain for every UI and start-up sound (their balance is the PS5's): the
// loudest UI sound the launcher plays peaks at -3 dB (not the controller and
// PS VR2 setup ones). The PS5 mixes them far lower than a Deck pack.
const played = ui.filter((u) => !/^(set_pad_orientation|psvr2|stick_sensitivity)/.test(u));
const uiGainDb = +(-3 - Math.max(...played.map((u) => peakDb(path.join(OUT, u))))).toFixed(1);

fs.writeFileSync(
  path.join(OUT, 'pack.json'),
  JSON.stringify({ name: 'PlayStation 5', author: 'Sony Interactive Entertainment', generated: 'scripts/ps5-sounds.js', uiGainDb, ui: ui.sort(), haptics: haptics.sort(), music, boot }, null, 2) + '\n'
);
console.log(`${ui.length} UI sounds, ${haptics.length} haptic waveforms, music: ${Object.keys(music).join(', ') || 'none'}, start-up: ${Object.keys(boot).join(', ') || 'none'} -> ${path.relative(process.cwd(), OUT)}`);

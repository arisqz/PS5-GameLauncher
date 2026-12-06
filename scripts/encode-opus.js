// electron scripts/encode-opus.js <jobs.json>
//
// WAV -> Ogg Opus with the Opus encoder in Electron's Chromium (WebCodecs'
// AudioEncoder, which is libopus), so a release build needs nothing beyond
// npm install. scripts/release-assets.js uses it for the PS5's large sounds.
//
// jobs.json: [{ "in": "<wav>", "out": "<ogg>", "bitrate": 192000,
//               "loop": [loopStartSeconds, loopEndSeconds] | null }]
// Prints one line, "ENCODED <json>": [{ out, ok, bytes, seconds, preSkip } |
// { out, ok: false, error }].
//
// 48 kHz PCM or float WAVs only (Opus's own rate, so the loop points and the
// timing stay to the sample). The Ogg pages carry the encoder's delay
// (pre-skip) and trim the end back to the WAV's length, so the decoded track
// lines up with the WAV. A looping track is encoded with the start of its
// loop appended after the loop end: the codec sees the seam as it's heard.

const { app, BrowserWindow, protocol } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

// WebCodecs needs a secure context: a blank page on a scheme of our own.
protocol.registerSchemesAsPrivileged([{ scheme: 'enc', privileges: { standard: true, secure: true } }]);
app.disableHardwareAcceleration();
app.setPath('userData', path.join(os.tmpdir(), 'ps5-launcher-encode-opus'));

/** Runs in the hidden page (Node integration on): encodes each job, in turn. */
async function encodeAll(jobs) {
  const fs = require('fs');

  function readWav(file) {
    const b = fs.readFileSync(file);
    if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV');
    let fmt = null;
    let data = null;
    for (let o = 12; o + 8 <= b.length; ) {
      const id = b.toString('ascii', o, o + 4);
      const n = b.readUInt32LE(o + 4);
      if (id === 'fmt ') {
        let tag = b.readUInt16LE(o + 8);
        if (tag === 0xfffe) tag = b.readUInt16LE(o + 32); // WAVE_FORMAT_EXTENSIBLE: the sub-format's first word
        fmt = { tag, channels: b.readUInt16LE(o + 10), rate: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) };
      } else if (id === 'data') data = b.subarray(o + 8, Math.min(b.length, o + 8 + n));
      o += 8 + n + (n & 1);
    }
    if (!fmt || !data) throw new Error('no fmt/data chunk');
    if (fmt.rate !== 48000) throw new Error(`${fmt.rate} Hz (only 48 kHz)`);
    if (fmt.channels < 1 || fmt.channels > 2) throw new Error(`${fmt.channels} channels`);
    const ch = fmt.channels;
    const bytes = fmt.bits / 8;
    const frames = Math.floor(data.length / (bytes * ch));
    const planes = Array.from({ length: ch }, () => new Float32Array(frames));
    const read =
      fmt.tag === 3 && fmt.bits === 32 ? (o) => data.readFloatLE(o)
      : fmt.tag === 1 && fmt.bits === 16 ? (o) => data.readInt16LE(o) / 32768
      : fmt.tag === 1 && fmt.bits === 24 ? (o) => data.readIntLE(o, 3) / 8388608
      : fmt.tag === 1 && fmt.bits === 32 ? (o) => data.readInt32LE(o) / 2147483648
      : null;
    if (!read) throw new Error(`format ${fmt.tag}/${fmt.bits}-bit`);
    for (let i = 0, o = 0; i < frames; i++) for (let c = 0; c < ch; c++, o += bytes) planes[c][i] = read(o);
    return { planes, frames, channels: ch };
  }

  // Ogg (RFC 3533) with Opus in it (RFC 7845).
  const CRC = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    CRC[i] = r >>> 0;
  }
  const lacing = (len) => [...Array(Math.floor(len / 255)).fill(255), len % 255];
  function page(type, granule, serial, seq, packets) {
    const segs = packets.flatMap((p) => lacing(p.length));
    const body = Buffer.concat(packets);
    const h = Buffer.alloc(27 + segs.length);
    h.write('OggS', 0, 'ascii');
    h[5] = type;
    h.writeBigUInt64LE(BigInt(granule), 6);
    h.writeUInt32LE(serial, 14);
    h.writeUInt32LE(seq, 18);
    h[26] = segs.length;
    segs.forEach((s, i) => (h[27 + i] = s));
    const out = Buffer.concat([h, body]);
    let crc = 0;
    for (const x of out) crc = ((crc << 8) ^ CRC[((crc >>> 24) ^ x) & 0xff]) >>> 0;
    out.writeUInt32LE(crc, 22);
    return out;
  }

  async function encode(job) {
    const wav = readWav(job.in);
    const { channels, frames } = wav;
    let planes = wav.planes;
    // A loop that ends with the file: after its end, the loop's start again
    // (trimmed off below), so the last samples are coded as the seam sounds.
    if (job.loop) {
      const s = Math.round(job.loop[0] * 48000);
      const extra = Math.min(1920, frames - s);
      if (Math.round(job.loop[1] * 48000) >= frames && s >= 0 && extra > 0) {
        planes = planes.map((p) => {
          const q = new Float32Array(frames + extra);
          q.set(p);
          q.set(p.subarray(s, s + extra), frames);
          return q;
        });
      }
    }
    const total = planes[0].length;
    const packets = [];
    let head = null;
    let err = null;
    const enc = new AudioEncoder({
      output: (chunk, meta) => {
        const d = new Uint8Array(chunk.byteLength);
        chunk.copyTo(d);
        packets.push({ data: Buffer.from(d), samples: Math.round(((chunk.duration || 20000) * 48000) / 1e6) });
        const desc = meta && meta.decoderConfig && meta.decoderConfig.description;
        if (desc && !head) head = Buffer.from(desc instanceof ArrayBuffer ? new Uint8Array(desc) : new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength));
      },
      error: (e) => (err = e),
    });
    enc.configure({
      codec: 'opus',
      sampleRate: 48000,
      numberOfChannels: channels,
      bitrate: job.bitrate || 192000,
      bitrateMode: 'variable',
      opus: { complexity: 10, frameDuration: 20000, application: 'audio', signal: 'music' },
    });
    const STEP = 48000;
    for (let at = 0; at < total; at += STEP) {
      const n = Math.min(STEP, total - at);
      const buf = new Float32Array(n * channels);
      for (let c = 0; c < channels; c++) buf.set(planes[c].subarray(at, at + n), c * n);
      const ad = new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: n, numberOfChannels: channels, timestamp: Math.round((at * 1e6) / 48000), data: buf });
      enc.encode(ad);
      ad.close();
      // (Let the encoder's queue drain now and then.)
      if (enc.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 0));
    }
    await enc.flush();
    enc.close();
    if (err) throw err;

    // The identification header: Chromium's (it carries the encoder's delay), else libopus's usual one.
    if (!head || head.toString('ascii', 0, 8) !== 'OpusHead') {
      head = Buffer.alloc(19);
      head.write('OpusHead', 0, 'ascii');
      head[8] = 1;
      head[9] = channels;
      head.writeUInt16LE(312, 10);
      head.writeUInt32LE(48000, 12);
    }
    const preSkip = head.readUInt16LE(10);
    const vendor = Buffer.from('libopus (Chromium WebCodecs), scripts/encode-opus.js', 'utf8');
    const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
    tags.write('OpusTags', 0, 'ascii');
    tags.writeUInt32LE(vendor.length, 8);
    vendor.copy(tags, 12);

    // Whole packets per page (up to 255 lacing values, ~1 s), the end trim on the last page.
    const end = preSkip + frames;
    const groups = [];
    let cur = [];
    let segs = 0;
    for (const p of packets) {
      const n = Math.floor(p.data.length / 255) + 1;
      if (cur.length && (segs + n > 255 || cur.length >= 50)) {
        groups.push(cur);
        cur = [];
        segs = 0;
      }
      cur.push(p);
      segs += n;
    }
    if (cur.length) groups.push(cur);
    const decoded = packets.reduce((a, p) => a + p.samples, 0);
    if (decoded < end) throw new Error(`encoder gave ${decoded} samples, ${end} needed`);
    // The last page must hold all that the trim cuts (its granule can't go below the page before's).
    while (groups.length > 1 && groups[groups.length - 1].reduce((a, p) => a + p.samples, 0) <= decoded - end) {
      groups[groups.length - 1].unshift(groups[groups.length - 2].pop());
      if (!groups[groups.length - 2].length) groups.splice(groups.length - 2, 1);
    }
    const serial = (Math.random() * 0xffffffff) >>> 0;
    const pages = [page(2, 0, serial, 0, [head]), page(0, 0, serial, 1, [tags])];
    let granule = 0;
    groups.forEach((g, i) => {
      granule += g.reduce((a, p) => a + p.samples, 0);
      const last = i === groups.length - 1;
      pages.push(page(last ? 4 : 0, last ? end : granule, serial, pages.length, g.map((p) => p.data)));
    });
    const out = Buffer.concat(pages);
    fs.writeFileSync(job.out, out);
    return { out: job.out, ok: true, bytes: out.length, seconds: +(frames / 48000).toFixed(3), preSkip };
  }

  const results = [];
  for (const job of jobs) {
    try {
      results.push(await encode(job));
    } catch (e) {
      results.push({ out: job.out, ok: false, error: String((e && e.message) || e) });
    }
  }
  return results;
}

app.whenReady().then(async () => {
  let results;
  try {
    const jobs = JSON.parse(fs.readFileSync(process.argv[process.argv.length - 1], 'utf8'));
    protocol.handle('enc', () => new Response('<!doctype html><title>encode-opus</title>', { headers: { 'content-type': 'text/html' } }));
    const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false, backgroundThrottling: false } });
    await win.loadURL('enc://page/');
    results = await win.webContents.executeJavaScript(`(${encodeAll})(${JSON.stringify(jobs)})`);
  } catch (e) {
    results = { error: String((e && e.message) || e) };
  }
  process.stdout.write(`ENCODED ${JSON.stringify(results)}\n`);
  app.exit(Array.isArray(results) ? 0 : 1);
});

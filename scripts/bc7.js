// BC7 (BPTC) texture decoding and DDS reading for the scripts/ps5-*.js generators.
//
//   const { readDds, decodeBc7 } = require('./bc7');
//   const { width, height, format, data } = readDds(buffer);  // the first mip
//   const rgba = decodeBc7(data, width, height);               // Uint8Array, w*h*4
//
// The tables are the BC7 format's own (Khronos Data Format spec, "BPTC"),
// checked bit for bit against the GPU's decoder.

const P2 = [
  0xcccc, 0x8888, 0xeeee, 0xecc8, 0xc880, 0xfeec, 0xfec8, 0xec80,
  0xc800, 0xffec, 0xfe80, 0xe800, 0xffe8, 0xff00, 0xfff0, 0xf000,
  0xf710, 0x008e, 0x7100, 0x08ce, 0x008c, 0x7310, 0x3100, 0x8cce,
  0x088c, 0x3110, 0x6666, 0x366c, 0x17e8, 0x0ff0, 0x718e, 0x399c,
  0xaaaa, 0xf0f0, 0x5a5a, 0x33cc, 0x3c3c, 0x55aa, 0x9696, 0xa55a,
  0x73ce, 0x13c8, 0x324c, 0x3bdc, 0x6996, 0xc33c, 0x9966, 0x0660,
  0x0272, 0x04e4, 0x4e40, 0x2720, 0xc936, 0x936c, 0x39c6, 0x639c,
  0x9336, 0x9cc6, 0x817e, 0xe718, 0xccf0, 0x0fcc, 0x7744, 0xee22,
];
const P3 = (
  '0011001102212222000100112211222100002001221122110222002200110111' +
  '0000000011221122001100110022002200220022111111110011001122112211' +
  '0000000011112222000011111111222200001111222222220012001200120012' +
  '0112011201120112012201220122012200110112112212220011200122002220' +
  '0001001101121122011100112001220000001122112211220022002200221111' +
  '0111011102220222000100012221222100000011012201220000110022102210' +
  '0122012200110000001200121122222201101221122101100000011012211221' +
  '0022110211020022011001102002222200110122012200110000200022112221' +
  '0000000211221222022200220012001100110012002202220120012001200120' +
  '0000111122220000012012012012012001202012120101200011220011220011' +
  '0011112222000011010101012222222200000000212121210022112200221122' +
  '0022001100220011022012210220122101012222222201010000212121212121' +
  '0101010101012222022201110222011100021112000211120000211221122112' +
  '0222011101110222000211121112000201100110011022220000000021122112' +
  '0110011022222222002200110011002200221122112200220000000000002112' +
  '0002000100020001022212220222122201012222222222220111201122012220'
);
const A2 = [15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 2, 8, 2, 2, 8, 8, 15, 2, 8, 2, 2, 8, 8, 2, 2, 15, 15, 6, 8, 2, 8, 15, 15, 2, 8, 2, 2, 2, 15, 15, 6, 6, 2, 6, 8, 15, 15, 2, 2, 15, 15, 15, 15, 15, 2, 2, 15];
const A3A = [3, 3, 15, 15, 8, 3, 15, 15, 8, 8, 6, 6, 6, 5, 3, 3, 3, 3, 8, 15, 3, 3, 6, 10, 5, 8, 8, 6, 8, 5, 15, 15, 8, 15, 3, 5, 6, 10, 8, 15, 15, 3, 15, 5, 15, 15, 15, 15, 3, 15, 5, 5, 5, 8, 5, 10, 5, 10, 8, 13, 15, 12, 3, 3];
const A3B = [15, 8, 8, 3, 15, 15, 3, 8, 15, 15, 15, 15, 15, 15, 15, 8, 15, 8, 15, 3, 15, 8, 15, 8, 3, 15, 6, 10, 15, 15, 10, 8, 15, 3, 15, 10, 10, 8, 9, 10, 6, 15, 8, 15, 3, 6, 6, 8, 15, 3, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 3, 15, 15, 8];

// mode: subsets, partition bits, rotation bits, index-selection bit, colour bits,
// alpha bits, p-bit per endpoint, p-bit per subset, index bits, second index bits.
const MODES = [
  [3, 4, 0, 0, 4, 0, 1, 0, 3, 0],
  [2, 6, 0, 0, 6, 0, 0, 1, 3, 0],
  [3, 6, 0, 0, 5, 0, 0, 0, 2, 0],
  [2, 6, 0, 0, 7, 0, 1, 0, 2, 0],
  [1, 0, 2, 1, 5, 6, 0, 0, 2, 3],
  [1, 0, 2, 0, 7, 8, 0, 0, 2, 2],
  [1, 0, 0, 0, 7, 7, 1, 0, 4, 0],
  [2, 6, 0, 0, 5, 5, 1, 0, 2, 0],
];
const WEIGHTS = {
  2: [0, 21, 43, 64],
  3: [0, 9, 18, 27, 37, 46, 55, 64],
  4: [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64],
};

// n-bit value to 8 bits, the top bits repeated below.
const expand = (v, n) => {
  if (n >= 8) return v & 255;
  const s = v << (8 - n);
  return (s | (s >> n)) & 255;
};

/** Decode BC7 blocks (16 bytes per 4x4) to RGBA8, w*h*4 bytes. */
function decodeBc7(src, w, h) {
  const out = new Uint8Array(w * h * 4);
  const bw = Math.ceil(w / 4), bh = Math.ceil(h / 4);
  const ep = new Int32Array(6 * 4), idx = new Uint8Array(16), idx2 = new Uint8Array(16), px = new Uint8Array(64);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const base = (by * bw + bx) * 16;
      let pos = 0;
      const read = (n) => {
        let v = 0;
        for (let i = 0; i < n; i++, pos++) v |= ((src[base + (pos >> 3)] >> (pos & 7)) & 1) << i;
        return v;
      };
      let mode = 0;
      while (mode < 8 && !read(1)) mode++;
      if (mode === 8) {
        px.fill(0);
      } else {
        const [ns, pb, rb, isb, cb, ab, epb, spb, ib, ib2] = MODES[mode];
        const part = read(pb), rot = read(rb), sel = read(isb);
        const ne = ns * 2;
        for (let c = 0; c < 3; c++) for (let e = 0; e < ne; e++) ep[e * 4 + c] = read(cb);
        for (let e = 0; e < ne; e++) ep[e * 4 + 3] = ab ? read(ab) : 255;
        let cbits = cb, abits = ab;
        if (epb) {
          for (let e = 0; e < ne; e++) {
            const p = read(1);
            for (let c = 0; c < (ab ? 4 : 3); c++) ep[e * 4 + c] = (ep[e * 4 + c] << 1) | p;
          }
        } else if (spb) {
          for (let s = 0; s < ns; s++) {
            const p = read(1);
            for (let e = s * 2; e < s * 2 + 2; e++) for (let c = 0; c < 3; c++) ep[e * 4 + c] = (ep[e * 4 + c] << 1) | p;
          }
        }
        if (epb || spb) { cbits++; if (ab && epb) abits++; }
        for (let e = 0; e < ne; e++) {
          for (let c = 0; c < 3; c++) ep[e * 4 + c] = expand(ep[e * 4 + c], cbits);
          if (ab) ep[e * 4 + 3] = expand(ep[e * 4 + 3], abits);
        }
        const subset = (i) => (ns === 1 ? 0 : ns === 2 ? (P2[part] >> i) & 1 : P3.charCodeAt(part * 16 + i) - 48);
        const anchor = (i) => i === 0 || (ns === 2 && i === A2[part]) || (ns === 3 && (i === A3A[part] || i === A3B[part]));
        for (let i = 0; i < 16; i++) idx[i] = read(ib - (anchor(i) ? 1 : 0));
        if (ib2) for (let i = 0; i < 16; i++) idx2[i] = read(ib2 - (i === 0 ? 1 : 0));
        for (let i = 0; i < 16; i++) {
          const s = subset(i), e0 = s * 8, e1 = s * 8 + 4;
          let cw, aw;
          if (!ib2) cw = aw = WEIGHTS[ib][idx[i]];
          else if (sel) { cw = WEIGHTS[ib2][idx2[i]]; aw = WEIGHTS[ib][idx[i]]; }
          else { cw = WEIGHTS[ib][idx[i]]; aw = WEIGHTS[ib2][idx2[i]]; }
          for (let c = 0; c < 4; c++) {
            const wgt = c === 3 ? aw : cw;
            px[i * 4 + c] = ((64 - wgt) * ep[e0 + c] + wgt * ep[e1 + c] + 32) >> 6;
          }
          if (rot) { const t = px[i * 4 + 3]; px[i * 4 + 3] = px[i * 4 + rot - 1]; px[i * 4 + rot - 1] = t; }
        }
      }
      for (let i = 0; i < 16; i++) {
        const x = bx * 4 + (i & 3), y = by * 4 + (i >> 2);
        if (x < w && y < h) out.set(px.subarray(i * 4, i * 4 + 4), (y * w + x) * 4);
      }
    }
  }
  return out;
}

/** A DDS file's first mip: { width, height, format (DXGI number, or the FourCC), data }. */
function readDds(buf) {
  if (buf.toString('latin1', 0, 4) !== 'DDS ') throw new Error('not a DDS file');
  const height = buf.readUInt32LE(12), width = buf.readUInt32LE(16);
  const four = buf.toString('latin1', 84, 88);
  const dx10 = four === 'DX10';
  const format = dx10 ? buf.readUInt32LE(128) : four;
  const off = 128 + (dx10 ? 20 : 0);
  const size = Math.ceil(width / 4) * Math.ceil(height / 4) * 16;
  return { width, height, format, data: buf.subarray(off, off + size) };
}

/** True for DXGI BC7 (98 UNORM, 99 SRGB, 97 TYPELESS). */
const isBc7 = (format) => format === 97 || format === 98 || format === 99;

module.exports = { decodeBc7, readDds, isBc7 };

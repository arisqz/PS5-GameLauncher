// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// Lightweight, zero-dependency ISO/IEC 18004 QR Code SVG generator (Versions 1–5,
// Error Correction Level L, Byte mode — up to 106 UTF-8 bytes, ideal for sign-in URLs
// like https://www.microsoft.com/link). Runs completely offline with zero network calls.

// [version, size, totalDataCodewords, ecCodewords, alignmentCenter]
const SPECS = [
  [1, 21, 19, 7, 0],
  [2, 25, 34, 10, 18],
  [3, 29, 55, 15, 22],
  [4, 33, 80, 20, 26],
  [5, 37, 108, 26, 30],
];

// GF(256) log / exp tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D).
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGenerator(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecCount) {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) rem[j] = rem[j + 1];
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

// BCH(15, 5) format bits for EC Level L (01) and mask 0..7, XORed with 0x5412.
function formatBits(mask) {
  const data = (0b01 << 3) | (mask & 7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

const MASKS = [
  (r, c) => ((r + c) & 1) === 0,
  (r) => (r & 1) === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => ((Math.floor(r / 2) + Math.floor(c / 3)) & 1) === 0,
  (r, c) => ((r * c) & 1) + ((r * c) % 3) === 0,
  (r, c) => ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0,
  (r, c) => ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0,
];

function encodeMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  const spec = SPECS.find(([, , dataCw]) => bytes.length + 2 <= dataCw);
  if (!spec) throw new Error('QR payload too long');
  const [, size, dataCw, ecCw, align] = spec;

  // Build data bitstream: mode 0100 (Byte), 8-bit length, payload, terminator, pad bytes.
  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  const capBits = dataCw * 8;
  for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0);
  while (bits.length & 7) bits.push(0);
  const data = new Uint8Array(dataCw);
  for (let i = 0; i < bits.length / 8; i++) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i * 8 + j];
    data[i] = v;
  }
  let padIdx = 0;
  for (let i = bits.length / 8; i < dataCw; i++) {
    data[i] = padIdx++ & 1 ? 0x11 : 0xec;
  }
  const ec = rsEncode(data, ecCw);
  const codewords = new Uint8Array(dataCw + ecCw);
  codewords.set(data, 0);
  codewords.set(ec, dataCw);

  // Matrix: -1 = empty, 0 = white, 1 = black; `fixed` tracks function modules.
  const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const fixed = Array.from({ length: size }, () => new Uint8Array(size));
  const setFunc = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      grid[r][c] = v ? 1 : 0;
      fixed[r][c] = 1;
    }
  };

  // Finder patterns + separators.
  const finder = (tr, tc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dark =
          dr >= 0 &&
          dr <= 6 &&
          dc >= 0 &&
          dc <= 6 &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(tr + dr, tc + dc, dark);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  // Alignment pattern (Versions 2–5 have a single center at (align, align)).
  if (align) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
        setFunc(align + dr, align + dc, dark);
      }
    }
  }

  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, (i & 1) === 0);
    setFunc(i, 6, (i & 1) === 0);
  }

  // Reserve format info strips + dark module.
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      fixed[8][i] = 1;
      fixed[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    fixed[8][size - 1 - i] = 1;
    fixed[size - 1 - i][8] = 1;
  }
  setFunc(size - 8, 8, true);

  // Place data + EC bits in standard upward/downward 2-column zigzag.
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (fixed[r][c]) continue;
        const bit = bitIndex < totalBits ? (codewords[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1 : 0;
        bitIndex++;
        grid[r][c] = bit;
      }
    }
    upward = !upward;
  }

  const writeFormat = (m, mask) => {
    const f = formatBits(mask);
    for (let i = 0; i < 6; i++) m[8][i] = (f >> (14 - i)) & 1;
    m[8][7] = (f >> 8) & 1;
    m[8][8] = (f >> 7) & 1;
    m[7][8] = (f >> 6) & 1;
    for (let i = 0; i < 6; i++) m[5 - i][8] = (f >> (5 - i)) & 1;
    for (let i = 0; i < 8; i++) m[8][size - 1 - i] = (f >> i) & 1;
    for (let i = 0; i < 7; i++) m[size - 7 + i][8] = (f >> (14 - i)) & 1;
  };

  // Pick the mask with the lowest penalty score (simplified N1 + N3 + balance).
  let best = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const fn = MASKS[mask];
    const m = grid.map((row, r) => row.map((v, c) => (fixed[r][c] ? v : v ^ (fn(r, c) ? 1 : 0))));
    writeFormat(m, mask);
    let score = 0;
    let dark = 0;
    for (let r = 0; r < size; r++) {
      let runH = 1;
      let runV = 1;
      for (let c = 0; c < size; c++) {
        dark += m[r][c];
        if (c > 0) {
          if (m[r][c] === m[r][c - 1]) {
            runH++;
            if (runH === 5) score += 3;
            else if (runH > 5) score += 1;
          } else runH = 1;
          if (m[c][r] === m[c - 1][r]) {
            runV++;
            if (runV === 5) score += 3;
            else if (runV > 5) score += 1;
          } else runV = 1;
        }
        if (r > 0 && c > 0 && m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) {
          score += 3;
        }
      }
    }
    const pct = Math.abs((dark * 100) / (size * size) - 50);
    score += Math.floor(pct / 5) * 10;
    if (score < bestScore) {
      bestScore = score;
      best = m;
    }
  }
  return { size, matrix: best };
}

/** Crisp black-on-white SVG markup for a QR code with a 3-module quiet zone. */
export function qrSvg(text) {
  const { size, matrix } = encodeMatrix(text);
  const quiet = 3;
  const full = size + quiet * 2;
  let d = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r][c]) d += `M${c + quiet},${r + quiet}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="QR Code"><rect width="${full}" height="${full}" fill="#fff"/><path d="${d}" fill="#0a0c10"/></svg>`;
}

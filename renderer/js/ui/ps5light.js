// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The PS5's background light, as its ShellUI draws it behind the login,
// setup and Settings screens: a dark room seen from above the floor, two
// spotlights throwing a cloudy pattern (a gobo) on the floor and turning
// slowly, a point light, and rays of light in the air falling from a lamp
// above the top-left corner. The background particles (ui/ps5particles.js)
// are added in the same pass, before the final gamma, as on the PS5.
//
// This is the PS5's "light_p" pixel shader rebuilt from its machine code, and
// its colours are the PS5's own table (see THEMES). It needs two small 8-bit
// textures: the PS5's are made from a firmware dump by scripts/ps5-light.js
// (Sony's, so they stay on this PC, out of git); without them it makes
// look-alikes of its own.
//
// Its theme 0 state 0, averaged over time, matches ui/lightbg.js's fit of a
// video of the PS5's Settings to 2.4 levels in 255 (rms). lightbg.js stays
// for machines without WebGL2.

import { rgb, customLight } from './designColors.js';
import { lightBackground, prepareLightBackground } from './lightbg.js';

/*
 * The colours, five themes of four states each, as the PS5 keeps them:
 * [volume light, floor light 1, (unused), floor light 2, point light, ambient,
 *  gamma, intensity, dither]. Theme 0 is the PS5's own, 1-4 the 30th
 * Anniversary PS1-PS4 themes. In a theme: state 0 normal, 1 with the scene
 * shown dimmer (BgSceneVisibility), 2-3 high contrast.
 */
const THEMES = [
  [[0.143728, 0.101556, 0.0914814], [0.562137, 0.191171, 0.258015], [0.490764, 0.140616, 0.0200432], [1.30181, 0.712101, 0.1379], [0.252055, 0.322996, 0.357724], [0, 0, 0.006], 0.454545, 1, 0.008],
  [[0.106029, 0.108743, 0.131155], [2.22108, 2.38284, 3.45149], [0.0706921, 0.0620771, 0.212309], [1.94374, 2.21375, 3.08759], [0.223412, 0.400931, 0.487805], [0.0189466, 0.0235001, 0.0431372], 0.607273, 0.532, 0.008],
  [[0.106029, 0.108743, 0.131155], [2.91198, 4.12963, 6.66642], [0.119403, 0.108259, 0.323686], [1.53379, 1.22619, 4.24556], [0.223412, 0.400931, 0.487805], [0.0439216, 0.0511557, 0.0823529], 0.560455, 0.346, 0.008],
  [[0.106029, 0.108743, 0.131155], [2.91198, 4.12963, 6.66642], [0.119403, 0.108259, 0.323686], [1.53379, 1.22619, 4.24556], [0.223412, 0.400931, 0.487805], [0.0439216, 0.0511557, 0.0823529], 0.560455, 0.346, 0.008],
  [[0.072, 0.07, 0.0731], [1, 1, 1], [0.119, 0.119, 0.119], [2, 1, 1.3], [0.06255, 0.0625, 0.06], [0.0375, 0.0375, 0.0376], 0.454545, 1, 0.008],
  [[0.072, 0.07, 0.0731], [1, 1, 1], [0.119, 0.119, 0.119], [2, 1, 1.3], [0.06255, 0.0625, 0.06], [0.0175, 0.0175, 0.0176], 0.454545, 0.52, 0.008],
  [[0.072, 0.07, 0.0731], [1, 1, 1], [0.119, 0.119, 0.119], [2, 1, 1.3], [0.06255, 0.0625, 0.06], [0.0175, 0.0175, 0.0176], 0.454545, 0.32, 0.008],
  [[0.072, 0.07, 0.0731], [1, 1, 1], [0.119, 0.119, 0.119], [2, 1, 1.3], [0.06255, 0.0625, 0.06], [0.0175, 0.0175, 0.0176], 0.454545, 0.27, 0.008],
  [[0.03, 0.03, 0.2915], [1, 1, 1], [0.119, 0.119, 0.119], [5, 5, 5], [0.2, 0.2, 0.4], [0, 0, 0], 0.454545, 0.8, 0.008],
  [[0.02, 0.02, 0.2], [1, 1, 1], [0.119, 0.119, 0.119], [5, 5, 5], [0.2, 0.2, 0.4], [0, 0, 0], 0.454545, 0.52, 0.008],
  [[0.02, 0.02, 0.2], [1, 1, 1], [0.119, 0.119, 0.119], [5, 5, 5], [0.2, 0.2, 0.4], [0, 0, 0], 0.454545, 0.32, 0.008],
  [[0.02, 0.02, 0.2], [1, 1, 1], [0.119, 0.119, 0.119], [5, 5, 5], [0.2, 0.2, 0.4], [0, 0, 0], 0.454545, 0.27, 0.008],
  [[0.065, 0.065, 0.07], [0.45, 0.45, 0.45], [0.119, 0.119, 0.119], [1.75, 1.75, 1.75], [0, 0, 0.01], [0, 0, 0], 0.454545, 1, 0.008],
  [[0.065, 0.065, 0.07], [0.55, 0.55, 0.55], [0.119, 0.119, 0.119], [1.75, 1.75, 1.75], [0, 0, 0.01], [0, 0, 0], 0.454545, 0.52, 0.008],
  [[0.065, 0.065, 0.07], [0.55, 0.55, 0.55], [0.119, 0.119, 0.119], [1.75, 1.75, 1.75], [0, 0, 0.01], [0, 0, 0], 0.454545, 0.32, 0.008],
  [[0.065, 0.065, 0.07], [0.55, 0.55, 0.55], [0.119, 0.119, 0.119], [1.75, 1.75, 1.75], [0, 0, 0.01], [0, 0, 0], 0.454545, 0.27, 0.008],
  [[0.1, 0.175, 0.3], [1, 2.75, 3], [0.119, 0.119, 0.119], [3, 7.15, 9], [0.15, 0.35, 1.1], [0.0195, 0.017, 0.08], 0.454545, 1, 0.008],
  [[0.05, 0.09, 0.15], [1, 2.75, 3], [0.119, 0.119, 0.119], [3, 7.15, 9], [0.15, 0.35, 1.1], [0.0125, 0.01, 0.05], 0.454545, 0.52, 0.008],
  [[0.05, 0.09, 0.15], [1, 2.75, 3], [0.119, 0.119, 0.119], [3, 7.15, 9], [0.15, 0.35, 1.1], [0.0125, 0.01, 0.05], 0.454545, 0.32, 0.008],
  [[0.05, 0.09, 0.15], [1, 2.75, 3], [0.119, 0.119, 0.119], [3, 7.15, 9], [0.15, 0.35, 1.1], [0.0125, 0.01, 0.05], 0.454545, 0.27, 0.008],
];

/** The table entry for a theme and state (see THEMES). */
export function lightEntry(theme = 0, { dim = false, highContrast = false } = {}) {
  return Math.min(THEMES.length / 4 - 1, Math.max(0, theme | 0)) * 4 + (dim ? 1 : 0) + (highContrast ? 2 : 0);
}

// The theme every light follows (System › Appearance: 0 the PS5's, 1-4 the
// PS1-PS4 designs), and the lights there are now.
let lightTheme = 0;
let customKey = '';
let palette = null;
export function particleColors() { return palette; }
export function fallbackColors() { return lightTheme === 5 ? THEMES[20] : null; }
const passes = new Set();

/** Slot 5 is built only when the custom palette changes. */
export function setLightTheme(theme, colors = null) {
  const key = colors ? colors.join('') : '';
  if (theme === lightTheme && key === customKey) return;
  customKey = key;
  if (colors) {
    theme = 5;
    for (let i = 0; i < 4; i++) THEMES[20 + i] = customLight(colors, THEMES[i]);
    palette = new Float32Array(colors.slice(2).flatMap(rgb));
  } else {
    theme = Math.min(4, Math.max(0, theme | 0));
    palette = null;
  }
  lightTheme = theme;
  for (const p of passes) p.setEntry(lightEntry(theme, p.mode));
}

/** The theme the lights follow now (0 the PS5, 1-4 legacy, 5 custom). */
export function currentLightTheme() {
  return lightTheme;
}

const VS = `#version 300 es
uniform float uAspect;  // (width / height) / (16 / 9)
out vec2 vUV;   // the PS5's coordinates: 0..1 across a 16:9 screen, (0, 0) top left
out vec2 vTex;  // this canvas's, for the particles' picture
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  vTex = p * 0.5 + 0.5;
  vUV = vec2(0.5 + (vTex.x - 0.5) * uAspect, 1.0 - vTex.y);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec2 vUV;
in vec2 vTex;
out vec4 outColor;
uniform sampler2D uFloor;
uniform sampler2D uVolume;
uniform sampler2D uP;
uniform vec4 uState;   // time, opacity, intensity, particles' alpha
uniform vec3 uCol[6];  // volume, floor 1, (unused), floor 2, point, ambient
uniform vec3 uGamma;   // gamma, intensity, dither
uniform float uSeed;

const float PI = 3.14159265;

// The PS5 samples its textures with a black border; the edge texel fades into it.
float border(vec2 t) {
  vec2 w = clamp(min(t, 1.0 - t) * 128.0 + 0.5, 0.0, 1.0);
  return w.x * w.y;
}

// A spotlight's gobo on the floor: the angle around its axis and the angle off it.
float gobo(float turn, float off) {
  vec2 t = 0.5 + vec2(cos(turn), sin(turn)) * (off / PI);
  float s = texture(uFloor, t).r * border(t);
  return s * s;
}

void main() {
  float u = vUV.x;
  float v = vUV.y;
  float time = uState.x;
  float spin = 0.24 * time;
  vec3 col = uCol[5];

  // Where this pixel's ray meets the floor.
  float dy = 0.04335658 * (u - 0.5) - 0.4653521 * (v - 0.5);
  float dx = 0.8272926 * (u - 0.5) + 0.02438807 * (v - 0.5);
  float b = 8.75 * dy - 1.25;
  float t = 42.75 / (sqrt(b * b + 42.75 * dy) - b);
  vec3 P = vec3(dx * t, dy * t, t);

  if (u < 1.2 * v) {
    // Floor light 1, its gobo turning with time.
    vec3 D = vec3(P.x + 2.642, P.y - 3.858, 11.63392 - P.z);
    float dd = dot(D, D);
    float d = dot(D, vec3(-0.4082483, -0.8164966, 0.4082483));
    float a1 = -0.4082483 * d - D.x;
    float b1 = -0.8164966 * d - D.y;
    float turn = atan(-0.4472136 * a1 - 0.8944272 * b1, 0.4472136 * b1 - 0.8944272 * a1) + spin;
    col += uCol[1] * (2.0 * gobo(turn, acos(clamp(d * inversesqrt(dd), -1.0, 1.0))) / dd);

    // Floor light 2, turning the other way, slower.
    vec3 E = vec3(P.x + 1.36454, P.y - 4.25408, 3.35236 - P.z);
    float ee = dot(E, E);
    float e = dot(E, vec3(-0.5998126, -0.7997501, 0.02499219));
    float a2 = 0.5998126 * e + E.x;
    float b2 = 0.7997501 * e + E.y;
    float turn2 = atan(-0.6 * a2 - 0.8 * b2, 0.6 * b2 - 0.8 * a2) - 0.7 * spin;
    col += uCol[3] * (gobo(turn2, acos(clamp(e * inversesqrt(ee), -1.0, 1.0))) / ee);
  }

  // The point light, and the rays in the air from the lamp above the corner.
  vec3 Q = vec3(P.x + 3.0, P.y + 0.15, 12.5 - P.z);
  col += uCol[4] / dot(Q, Q);
  float ra = 3.555556 * u - 0.427778;
  float rb = 2.0 * v + 0.45;
  vec2 rt = vec2(0.03819718 * time, atan(ra, rb) / PI + 0.45);
  float rays = texture(uVolume, rt).r * border(vec2(0.5, rt.y));
  col += uCol[0] * (rays * rays / (ra * ra + rb * rb + 0.01));
  col *= uState.z;

  // The particles, with a touch of colour fringing towards the edges.
  if (uState.w > 0.01) {
    vec2 o = 0.0015 * (vTex - 0.5);
    col += uState.w * vec3(texture(uP, vTex + o).r, texture(uP, vTex).g, texture(uP, vTex - o).b);
  }

  col = pow(abs(col), vec3(uGamma.x)) * (uGamma.y * uState.y);
  float n = uGamma.z * (2.0 * fract(sin(dot(vUV, vec2(12.9898, 78.233)) + uSeed) * 43758.55) - 1.0);
  outColor = vec4(col + n, uState.y);
}`;

/* ------------------------------------------------------------ textures */

const N = 128;
let textures = null;

function fetchR8(url) {
  return fetch(url)
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .then((b) => (b && b.byteLength === N * N ? new Uint8Array(b) : null))
    .catch(() => null);
}

/** The two textures: the PS5's if scripts/ps5-light.js made them, look-alikes otherwise. */
export function lightTextures() {
  if (!textures) {
    textures = Promise.all([fetchR8('media/ps5light/floor.r8'), fetchR8('media/ps5light/volume.r8')]).then(([floor, volume]) =>
      floor && volume ? { floor, volume, ps5: true } : { ...madeTextures(), ps5: false }
    );
  }
  return textures;
}

// Smooth value noise on a grid of `cells` (wrapping), summed over octaves.
function noiseField(seed, cellsX, cellsY, octaves) {
  let s = seed >>> 0;
  const rand = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const layers = [];
  for (let o = 0; o < octaves; o++) {
    const cx = cellsX << o;
    const cy = cellsY << o;
    layers.push({ cx, cy, g: Float32Array.from({ length: cx * cy }, rand) });
  }
  const fade = (t) => t * t * (3 - 2 * t);
  return (x, y) => {
    let sum = 0;
    let amp = 1;
    let norm = 0;
    for (const { cx, cy, g } of layers) {
      const fx = x * cx;
      const fy = y * cy;
      const ix = Math.floor(fx);
      const iy = Math.floor(fy);
      const tx = fade(fx - ix);
      const ty = fade(fy - iy);
      const at = (i, j) => g[(((j % cy) + cy) % cy) * cx + (((i % cx) + cx) % cx)];
      const top = at(ix, iy) + (at(ix + 1, iy) - at(ix, iy)) * tx;
      const bottom = at(ix, iy + 1) + (at(ix + 1, iy + 1) - at(ix, iy + 1)) * tx;
      sum += (top + (bottom - top) * ty) * amp;
      norm += amp;
      amp *= 0.5;
    }
    return sum / norm;
  };
}

// Without the PS5's: clouds over a round falloff (the gobo, which turns, so on
// average it is its falloff) and streaks over a band that wraps sideways (the
// rays, which scroll, so on average they are the band). The shader squares
// what it reads: the falloff and band are of that square, set to the PS5
// textures' averages (by radius and by row), so the light comes out as bright.
function madeTextures() {
  const floor = new Uint8Array(N * N);
  const volume = new Uint8Array(N * N);
  const clouds = noiseField(7, 4, 4, 4);
  const streaks = noiseField(11, 3, 12, 3);
  const byte = (sq) => Math.round(255 * Math.sqrt(Math.min(1, Math.max(0, sq))));
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const u = (x + 0.5) / N;
      const v = (y + 0.5) / N;
      const falloff = 0.85 * Math.exp(-((Math.hypot(u - 0.5, v - 0.5) / 0.17) ** 1.7));
      floor[y * N + x] = byte(falloff * (0.3 + 1.4 * clouds(u, v)));
      const band = 0.5 * Math.exp(-0.5 * ((v - 0.54) / 0.118) ** 2);
      volume[y * N + x] = byte(band * (0.3 + 1.4 * streaks(u, v + 0.08 * Math.sin(2 * Math.PI * u))));
    }
  }
  return { floor, volume };
}

/* ------------------------------------------------------------ the pass */

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`ps5light shader: ${gl.getShaderInfoLog(s)}`);
  return s;
}

function texR8(gl, data, wrapS) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, N, N, 0, gl.RED, gl.UNSIGNED_BYTE, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrapS);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

/**
 * The light, drawn into a WebGL2 context someone else owns (the particles'
 * canvas, or ps5LightBackground's). Draws nothing until its textures are in.
 */
export class Ps5LightPass {
  /** entry: a table entry of its own; by default the current theme's (and it follows the theme). */
  constructor(gl, { entry = null } = {}) {
    this.gl = gl;
    // Its state in the theme (dim, highContrast: see lightEntry()).
    this.mode = {};
    if (entry === null) {
      entry = lightEntry(lightTheme);
      passes.add(this);
    }
    const p = gl.createProgram();
    const v = compile(gl, gl.VERTEX_SHADER, VS);
    const f = compile(gl, gl.FRAGMENT_SHADER, FS);
    gl.attachShader(p, v);
    gl.attachShader(p, f);
    gl.linkProgram(p);
    gl.deleteShader(v);
    gl.deleteShader(f);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`ps5light link: ${gl.getProgramInfoLog(p)}`);
    this.prog = p;
    this.loc = {};
    for (const n of ['uAspect', 'uFloor', 'uVolume', 'uP', 'uState', 'uCol', 'uGamma', 'uSeed']) this.loc[n] = gl.getUniformLocation(p, n);
    this.vao = gl.createVertexArray();
    this.time = 0;
    this.ready = false;
    this.col = THEMES[entry].slice(0, 6).flat();
    this.gamma = THEMES[entry].slice(6);
    this.blend = null;
    lightTextures().then((t) => {
      if (this.gl !== gl || gl.isContextLost()) return;
      this.floor = texR8(gl, t.floor, gl.CLAMP_TO_EDGE);
      this.volume = texR8(gl, t.volume, gl.REPEAT);
      this.ready = true;
    });
  }

  /** Change to another table entry (lightEntry()); over 0.3 s unless `now`, as on the PS5. */
  setEntry(entry, now = false) {
    const to = [...THEMES[entry].slice(0, 6).flat(), ...THEMES[entry].slice(6)];
    if (now || this.still) {
      this.col = to.slice(0, 18);
      this.gamma = to.slice(18);
      this.blend = null;
    } else this.blend = { from: [...this.col, ...this.gamma], to, t: 0 };
    if (this.onEntry) this.onEntry();
  }

  /** Move time on by dt seconds. */
  update(dt) {
    this.time += dt;
    if (this.time > 3600) this.time -= 3600;
    const b = this.blend;
    if (b) {
      // A quartic ease-out over 0.3 s.
      b.t = Math.min(1, b.t + dt / 0.3);
      const k = 1 - (1 - b.t) ** 4;
      const mix = b.from.map((f, i) => f + (b.to[i] - f) * k);
      this.col = mix.slice(0, 18);
      this.gamma = mix.slice(18);
      if (b.t >= 1) this.blend = null;
    }
  }

  /**
   * Draw over the whole of the bound framebuffer (w x h). particles: a texture
   * of the same size to add in, at particleAlpha.
   */
  draw(w, h, { particles = null, particleAlpha = 0, intensity = 1, opacity = 1, still = false } = {}) {
    if (!this.ready) return false;
    const gl = this.gl;
    const L = this.loc;
    gl.useProgram(this.prog);
    gl.uniform1f(L.uAspect, w / h / (16 / 9));
    gl.uniform4f(L.uState, this.time, opacity, intensity, particles ? particleAlpha : 0);
    gl.uniform3fv(L.uCol, this.col);
    gl.uniform3f(L.uGamma, this.gamma[0], this.gamma[1], this.gamma[2]);
    gl.uniform1f(L.uSeed, still ? 0 : Math.random() * 100);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.floor);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.volume);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, particles || this.floor);
    gl.uniform1i(L.uFloor, 0);
    gl.uniform1i(L.uVolume, 1);
    gl.uniform1i(L.uP, 2);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    // Let go of the particles' picture: it is drawn into again next frame.
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    return true;
  }

  destroy() {
    passes.delete(this);
    const gl = this.gl;
    this.gl = null;
    if (!gl || gl.isContextLost()) return;
    gl.deleteProgram(this.prog);
    gl.deleteVertexArray(this.vao);
    if (this.floor) gl.deleteTexture(this.floor);
    if (this.volume) gl.deleteTexture(this.volume);
  }
}

/* ------------------------------------------------- the light on its own */

/** Settings' background: the PS5's light, or without WebGL2 the one worked out on the CPU. */
export function settingsLight() {
  return ps5LightBackground() || lightBackground(fallbackColors);
}

/**
 * The same light for screens that open over others (a game's achievements,
 * the file browser): one canvas, made the first time and kept (a WebGL
 * context each time would run out), moved into whichever is open.
 * use(parent) puts it there and starts it; release(parent) stops it if it is
 * still there.
 */
let shared = null;
export const overlayLight = {
  use(parent) {
    if (!shared) shared = settingsLight();
    parent.prepend(shared.el);
    shared.start();
    return shared.el;
  },
  release(parent) {
    if (shared && shared.el.parentElement === parent) shared.stop();
  },
};

/** In idle moments after start-up: fetch the textures (or, without WebGL2, work out the CPU light). */
export function prepareBackgroundLight() {
  if (typeof WebGL2RenderingContext !== 'undefined') lightTextures();
  else prepareLightBackground();
}

const FPS = 30; // it moves slowly: 30 frames a second look the same as 60

// WebKit allocates multiple full-size buffers for these soft, full-window
// effects. Limit their pixel area only. Text, artwork and UI stay native.
export function effectPixelRatio(box, dpr = window.devicePixelRatio || 1, linux = document.documentElement.classList.contains('linux')) {
  const scale = Math.min(dpr, 2);
  return linux && box.width > 0 && box.height > 0
    ? Math.min(scale, Math.sqrt(1920 * 1080 / (box.width * box.height)))
    : scale;
}

/**
 * The light on a canvas of its own (Settings), with the same face as
 * ui/lightbg.js's lightBackground(): { el, start(), stop() }. Null without WebGL2.
 */
export function ps5LightBackground({ className = 'set-bg', entry = null } = {}) {
  const el = document.createElement('canvas');
  el.className = className;
  const gl = el.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
  if (!gl) return null;
  let pass;
  try {
    pass = new Ps5LightPass(gl, { entry });
  } catch (e) {
    console.warn(e);
    return null;
  }
  let raf = 0;
  let timer = 0;
  let last = 0;
  let running = false;
  let paused = false;
  let box = null;
  const ro = new ResizeObserver(([e]) => (box = e.contentRect));
  ro.observe(el);

  const draw = (dt, still) => {
    if (gl.isContextLost()) return true;
    if (box) {
      const dpr = effectPixelRatio(box);
      const w = Math.max(2, Math.round(box.width * dpr));
      const h = Math.max(2, Math.round(box.height * dpr));
      box = null;
      if (el.width !== w || el.height !== h) {
        el.width = w;
        el.height = h;
      }
    }
    pass.update(dt);
    gl.viewport(0, 0, el.width, el.height);
    return pass.draw(el.width, el.height, { still });
  };

  const FRAME = 1000 / FPS;
  let due = 0;
  const frame = (now) => {
    raf = 0;
    if (!running || paused) return;
    if (now >= due) {
      due += FRAME;
      if (due < now) due = now + FRAME - 3;
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
      last = now;
      draw(dt, false);
    }
    const wait = due - performance.now() - 5;
    if (wait > 2) {
      timer = setTimeout(() => {
        timer = 0;
        if (running && !paused && !raf) raf = requestAnimationFrame(frame);
      }, wait);
    } else raf = requestAnimationFrame(frame);
  };

  const cancel = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    clearTimeout(timer);
    timer = 0;
  };

  const onVis = () => {
    paused = document.hidden;
    if (paused) cancel();
    else if (running && !raf && !timer) {
      last = 0;
      due = 0;
      raf = requestAnimationFrame(frame);
    }
  };
  document.addEventListener('visibilitychange', onVis);

  return {
    el,
    pass,
    /** Start (or keep) the light moving; a still picture with reduced motion. */
    start() {
      const still = document.body.classList.contains('reduce-motion');
      running = !still;
      paused = document.hidden;
      // A still picture changes theme at once, and is drawn again for it.
      pass.still = still;
      pass.onEntry = still ? () => this.start() : null;
      if (still) {
        cancel();
        // Its textures may still be on their way: try again until it draws.
        const once = () => {
          if (!running && !gl.isContextLost() && !draw(0, true)) raf = requestAnimationFrame(once);
          else raf = 0;
        };
        once();
      } else if (!paused && !raf && !timer) {
        last = 0;
        due = 0;
        raf = requestAnimationFrame(frame);
      }
    },
    stop() {
      running = false;
      pass.onEntry = null;
      cancel();
    },
    destroy() {
      this.stop();
      document.removeEventListener('visibilitychange', onVis);
      ro.disconnect();
      pass.destroy();
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    },
  };
}

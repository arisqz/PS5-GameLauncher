// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The PS5's cold boot, from its own background renderer: the shell's
// "coldboot" particle preset (a timeline in the eboot, decoded with the
// others; see ui/ps5particles.js). Over black, four huge out-of-focus blue
// discs drift in; at 6 s forty bokeh discs bloom out of the middle in the
// colours of the shell's large-particle map, then 2000 bronze flakes burst
// out of the dark at 6.5 s, slow down by 7.5 s and die away by 10.5 s, while
// the background light comes up between 7 and 8.5 s.
//
// It's drawn into the particle picture of the welcome screen's stage
// (Ps5Particles.setLayer), so the light, and the login particles that follow
// (released at 7.5 s), carry on from it without a cut.
//
// The flakes are the PS5's small particles (particle_c / particle_vv /
// particle_p, the same shaders as ui/ps5particles.js) with the preset's
// values. The discs are its "large particles" (large_particle_vv / _p, read
// from the RDNA2 code): flat-shaded discs in an orthographic view (the blue
// ones, an HSV colour) or in a 60 degree perspective from z = -1 (the bokeh,
// coloured from Particle0 where they stand on screen), with an edge that is
// sharp near a focus point and soft (up to 10-20% of the radius) away from it.
//
// The colour map is the PS5's own when scripts/ps5-boot.js has made it
// (media/ps5boot/particle0.png, gitignored); otherwise a look-alike of it.

import { SIM_VS, SIM_FS, DRAW_VS, DRAW_FS, program, STRIDE, FOV_Y } from './ps5particles.js';
import { currentLightTheme } from './ps5light.js';

/** Where the sequence starts: the first second is black on the PS5 too (its discs start at brightness 0). */
export const COLD_START = 1;

const lerp = (t, t0, t1, a, b) => (t <= t0 ? a : t >= t1 ? b : a + ((t - t0) / (t1 - t0)) * (b - a));

// Simulation groups: the two flake groups (cs 0/1), then the two disc groups (lcs 0/1).
const RV0 = { pos: [0, 0, 0], w: [0.707107, 0.707107, 0], inner: 0, outer: 1, strength: 10 };
const RV1 = { pos: [0, 0, 50], w: [0.639602, 0.639602, 0.426401], inner: 0, outer: 100, strength: -4000 };
const FLAKES = { life: [2, 4], blurPow: 0.5, clearEdge: 0.95, maxRot: 4, curlSize: [0.2, 0.2, 0.2], curlTimeRate: 0.01, curlInit: [0, 0, 0], rv: null };
const GROUPS = [
  { ...FLAKES, first: 1000, num: 400, min: [-1.5, -1.5, 9], max: [0, 0.95, 8], spawnAt: 6.5 },
  { ...FLAKES, first: 1400, num: 1600, min: [0, -1.5, 9], max: [2, 0.95, 8], spawnAt: 6.5 },
  { first: 0, num: 4, life: [8, 8], blurPow: 0, clearEdge: 0, maxAccel: 0.05, maxRot: 0, curlSize: [0, 0, 0], curlSpeed: 0.05, curlTimeRate: 0, curlInit: [0, 0, 0], rv: RV0, min: [-0.5, -1.2, 0.5], max: [1.2, 1.2, 0.8], spawnAt: 0 },
  { first: 100, num: 40, life: [2, 2], blurPow: 0, clearEdge: 0, maxAccel: 1000, maxRot: 0, curlSize: [1.6, 1.6, 1.6], curlSpeed: 1000, curlTimeRate: 0.06, curlInit: [0, 0, 0], rv: RV1, min: [-40, -30, 30], max: [40, 40, 40], spawnAt: 6 },
];

// Flakes drawn in two groups (vsps 0/1): slots 1000-1199 and 1200-2999.
const FLAKE_DRAW = [
  { first: 1000, num: 200, blurC: [-1, 0, 0], blurW: [0.948683, 0.316228, 0], blur: [0.6, 1.6, 1002, 1001], size: [0.002, 0.006, 0.04] },
  { first: 1200, num: 1800, blurC: [0, 0, 0], blurW: [0, 0, 1], blur: [3.8, 4.2, 10002, 10001], size: [0.002, 0.006, 0.05] },
];
// Their light: the second of the preset's three (the first and third are off). The spot fade is the cosine one.
const FLAKE_LIGHTS = new Float32Array([
  -0.3, 1.1, 0, 1, 0, -1, 0, 0, 0.5, 25, 30, 0, 0, 8, 0, 0,
  0.8, -1.3, -1, 1, 0, 0, 1, 1, 1.35, 45, 50, 0.1, 64, 64, 0, 0,
]);
const CAM_Z = 10;
// The large particles come out brighter (in linear light) through the decoded
// shader and the preset's numbers than the console shows them, measured
// against a recording of a real cold boot whose flakes and light match ours:
// the blue discs about six times, the bokeh about three. The missing factor
// isn't in the code read so far, so these are fitted.
const BLUE_GAIN = 0.16;
const BOKEH_GAIN = 0.33;

const LARGE_VS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 aPos;
layout(location = 1) in vec4 aVel;
layout(location = 2) in vec4 aFore;
layout(location = 3) in vec4 aRight;
layout(location = 4) in ivec4 aInfo;

uniform int uMode;      // 0: orthographic, 1: perspective
uniform float uAspect;
uniform vec2 uSize;     // size range (by the particle's id)
uniform vec3 uLens;     // fov (deg), near, far
uniform vec3 uEye;

out vec3 vCentre;       // x / aspect, y, view z
out vec4 vClip;         // the point's clip position (not divided)
out vec2 vCorner;
flat out float vSize;
flat out vec2 vLife;    // left, when first drawn

const vec2 CORNERS[6] = vec2[6](vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(1.0, 1.0));

void main() {
  vec2 c = CORNERS[gl_VertexID];
  uint r = (uint(aInfo.w) * 16807u) % 2147483647u;
  float size = uSize.x + 0.001 * float(r % 1000u) * (uSize.y - uSize.x);
  vec3 p = aPos.xyz;
  // The camera looks down +z with y up (the preset's), so its axes are the world's.
  vec3 view = uMode == 1 ? p - uEye : p;
  vec3 q = view + size * vec3(c, 0.0);
  vec4 clip;
  if (uMode == 1) {
    // As the PS5: x and y scaled by cot(fov / 2) / 2; depth from near to far.
    float k = 0.5 / tan(radians(uLens.x) * 0.5);
    float n = uLens.y, f = uLens.z;
    float zd = -f * n / (f - n) + q.z * (f + n) / (f - n);
    clip = vec4(k / uAspect * q.x, k * q.y, 2.0 * zd - q.z, q.z);
  } else {
    clip = vec4(q.x / uAspect, q.y, 0.0, 1.0);
  }
  gl_Position = clip;
  vCentre = vec3(p.x / uAspect, p.y, view.z);
  vClip = clip;
  vCorner = c;
  vSize = size;
  vLife = vec2(aVel.w, aRight.w);
}
`;

const LARGE_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
in vec3 vCentre;
in vec4 vClip;
in vec2 vCorner;
flat in float vSize;
flat in vec2 vLife;
out vec4 outColor;

uniform int uMode;
uniform float uAspect;
uniform vec2 uFocus;    // where the edge is sharpest
uniform vec3 uFocusFade; // distance where it starts to soften, where it's softest, the softest edge's inner radius
uniform vec2 uNearFar;
uniform vec3 uHsv;      // hue (radians), saturation, value
uniform float uAlpha;
uniform int uTextured;
uniform float uTexMix;
uniform sampler2D uTex0;
uniform sampler2D uTex1;

float ss(float t) { return t * t * (3.0 - 2.0 * t); }

vec3 hsv(vec3 c) {
  float h = (c.x - 6.2831853 * floor(c.x * 0.15915494)) * 0.95492966;
  float i = floor(h), f = h - i;
  float v = c.z, p = v * (1.0 - c.y), q = v * (1.0 - c.y * f), t = v * (1.0 - c.y * (1.0 - f));
  if (i < 1.0) return vec3(v, t, p);
  if (i < 2.0) return vec3(q, v, p);
  if (i < 3.0) return vec3(p, v, t);
  if (i < 4.0) return vec3(p, q, v);
  if (i < 5.0) return vec3(t, p, v);
  return vec3(v, p, q);
}

void main() {
  float len = length(vCorner);
  if (len >= 0.99) discard;
  // The edge: towards the rim (seen from the centre), how far is it from the focus?
  vec2 d = vec2((vClip.x - vCentre.x) * uAspect, vClip.y - vCentre.y);
  float dd = dot(d, d);
  float edge = 1.0;
  if (dd >= 1e-12) {
    vec2 rim = vCentre.xy + vSize * inversesqrt(dd) * vec2(d.x / uAspect, d.y);
    float s = ss(clamp((length(uFocus - rim) - uFocusFade.x) / (uFocusFade.y - uFocusFade.x), 0.0, 1.0));
    float k = min(0.9998, uFocusFade.z) - 0.9999;
    edge = ss(clamp((len - 1.0) / (s * k - 0.0001000166), 0.0, 1.0));
  }
  float near = 1.0;
  if (uMode == 0 && uNearFar.y > uNearFar.x) near = ss(clamp((vCentre.z - uNearFar.x) / (0.05 * (uNearFar.y - uNearFar.x)), 0.0, 1.0));
  float life = ss(clamp(vLife.x, 0.0, 1.0)) * ss(clamp(vLife.y - vLife.x, 0.0, 1.0));
  vec3 col = vec3(1.0);
  if (uTextured == 1) {
    vec2 uv = vec2(0.5 + vClip.x / 60.0, 0.5 - vClip.y / 100.0);
    col = mix(texture(uTex0, uv).rgb, texture(uTex1, uv).rgb, uTexMix);
  }
  float a = uAlpha * edge * life * near;
  // Added in, as the flakes are (alpha 0 keeps the picture additive).
  outColor = vec4(col * hsv(uHsv) * a, 0.0);
}
`;

/** A soft teal-and-blue map like the PS5's Particle0, while (or if) its own isn't there. */
function fallbackMap() {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 54;
  const g = c.getContext('2d');
  g.fillStyle = '#0d6f9c';
  g.fillRect(0, 0, 96, 54);
  for (const [x, y, r, col] of [
    [22, 30, 30, '#1f9fc6'],
    [50, 34, 24, '#45c6d6'],
    [66, 16, 18, '#9fdde6'],
    [80, 40, 26, '#1166aa'],
    [10, 8, 20, '#0a4f86'],
  ]) {
    const rg = g.createRadialGradient(x, y, 0, x, y, r);
    rg.addColorStop(0, col);
    rg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = rg;
    g.fillRect(0, 0, 96, 54);
  }
  return c;
}

export class ColdBootLayer {
  /** gl: the stage's WebGL2 context (its Ps5Particles'). */
  constructor(gl, { start = COLD_START } = {}) {
    this.gl = gl;
    this.t = 0;
    this.start = start;
    this.frame = 0;
    this.done = false;
    this.lightLevel = 0;
    this.waiters = [];
    this.spawned = GROUPS.map(() => false);
    // For a test page: it sets window.__coldBootLayer = null first to be handed the layer.
    if (window.__coldBootLayer === null) window.__coldBootLayer = this;
    this.sim = program(gl, SIM_VS, SIM_FS, ['oPos', 'oVel', 'oFore', 'oRight']);
    this.flakes = program(gl, DRAW_VS, DRAW_FS);
    this.large = program(gl, LARGE_VS, LARGE_FS);

    // Slots in draw order: flakes 1000-2999, then the blue discs, then the bokeh.
    const slots = [];
    GROUPS.forEach((g, i) => {
      for (let k = 0; k < g.num; k++) {
        const index = g.first + k;
        const draw = i < 2 ? (index < 1200 ? 0 : 1) : i;
        const place = i < 2 ? index - FLAKE_DRAW[draw].first : k;
        slots.push([i, draw, place, index]);
      }
    });
    slots.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
    this.n = slots.length;
    this.ranges = [0, 1, 2, 3].map((d) => {
      const first = slots.findIndex((s) => s[1] === d);
      return { first, count: slots.filter((s) => s[1] === d).length };
    });
    const info = new Int32Array(this.n * 4);
    slots.forEach((s, i) => info.set(s, i * 4));
    this.info = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.info);
    gl.bufferData(gl.ARRAY_BUFFER, info, gl.STATIC_DRAW);
    const zero = new Float32Array(this.n * 16);
    this.state = [0, 1].map(() => {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, zero, gl.DYNAMIC_COPY);
      return b;
    });
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.simVao = this.state.map((b) => {
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      this.attribs(b, 0, 0);
      return vao;
    });
    this.drawVao = gl.createVertexArray();
    this.tf = this.state.map((b) => {
      const tf = gl.createTransformFeedback();
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, b);
      return tf;
    });
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    gl.bindVertexArray(null);
    this.cur = 0;

    // The fixed simulation settings (maxAccel and curlSpeed follow the timeline).
    const p = this.sim;
    const flat = (fn) => new Float32Array([...GROUPS.flatMap(fn), ...new Array(4 * fn(GROUPS[0]).length).fill(0)]);
    gl.useProgram(p);
    gl.uniform3fv(p.u('uSpawnMin'), flat((g) => g.min));
    gl.uniform3fv(p.u('uSpawnMax'), flat((g) => g.max));
    gl.uniform4fv(p.u('uLife'), flat((g) => [g.life[0], g.life[1], g.blurPow, g.clearEdge]));
    gl.uniform3fv(p.u('uCurlSize'), flat((g) => g.curlSize));
    gl.uniform3fv(p.u('uCurlInit'), flat((g) => g.curlInit));
    gl.uniform3fv(p.u('uRvPos'), flat((g) => (g.rv ? g.rv.pos : [0, 0, 0])));
    gl.uniform3fv(p.u('uRvW'), flat((g) => (g.rv ? g.rv.w : [0, 0, 0])));
    gl.uniform4fv(p.u('uRv'), flat((g) => (g.rv ? [g.rv.inner, g.rv.outer, g.rv.strength, 1] : [0, 1, 0, 0])));
    gl.useProgram(null);

    // The colour maps: a look-alike until the PS5's own has loaded.
    this.tex = [0, 1].map(() => this.texture(fallbackMap()));
    this.loadMaps();
  }

  attribs(buf, first, divisor) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, STRIDE, first * STRIDE + i * 16);
      gl.vertexAttribDivisor(i, divisor);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.info);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribIPointer(4, 4, gl.INT, 16, first * 16);
    gl.vertexAttribDivisor(4, divisor);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  texture(source) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }

  async loadMaps() {
    try {
      const m = await fetch('media/ps5boot/manifest.json').then((r) => (r.ok ? r.json() : null));
      if (!m) return;
      await Promise.all(
        [m.particle0, m.particle1].map(async (file, i) => {
          if (!file || !this.gl) return;
          const img = new Image();
          img.src = `media/ps5boot/${file}`;
          await img.decode();
          if (!this.gl) return;
          this.gl.deleteTexture(this.tex[i]);
          this.tex[i] = this.texture(img);
        })
      );
    } catch {
      // The look-alike stays.
    }
  }

  /** Resolves once the timeline reaches t (seconds of the PS5's preset). */
  at(t) {
    if (this.t + this.start >= t || this.done) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ t, resolve }));
  }

  /** The preset's time now. */
  get time() {
    return this.start + this.t;
  }

  update(dt) {
    if (!this.gl || this.gl.isContextLost()) return;
    // The first frame catches up to the start (the discs were born at 0).
    if (this.frame === 0 && this.start > 0) {
      for (let t = 0; t < this.start - 1e-6; t += 1 / 30) this.simulate(t, Math.min(1 / 30, this.start - t));
    }
    const t = this.time + dt;
    this.t += dt;
    this.simulate(t, dt);
    // The light comes up in a straight line (in linear light) over 1.5 s from
    // 7 s: the BG's own ramp for the cold boot states (light +0xd4 = elapsed x
    // 2/3, FUN_000eabf0), which is what the recording shows.
    this.lightLevel = Math.min(1, Math.max(0, (t - 7) / 1.5));
    for (const w of this.waiters.filter((w) => t >= w.t)) w.resolve();
    this.waiters = this.waiters.filter((w) => t < w.t);
    // Every flake has lived out its life (born at 6.5, four seconds at most).
    if (t > 11) this.finish();
  }

  finish() {
    this.done = true;
    for (const w of this.waiters) w.resolve();
    this.waiters = [];
  }

  /** Counts drawn now, per draw group (flakes 0/1, blue discs, bokeh). */
  drawn(t) {
    return [t >= 6.5 ? 200 : 0, t >= 6.5 ? 1800 : 0, t < 8.5 ? 4 : 0, t >= 6 && t < 8.5 ? Math.trunc(lerp(t, 6, 7.5, 20, 40)) : 0];
  }

  simulate(t, dt) {
    const gl = this.gl;
    const p = this.sim;
    // Each group is born once, on the first frame of its moment (the PS5 lets
    // them respawn for a tenth of a second; they all live longer than that).
    let noRespawn = 0;
    GROUPS.forEach((g, i) => {
      if (!this.spawned[i] && t >= g.spawnAt) this.spawned[i] = true;
      else noRespawn |= 1 << i;
    });
    // The flakes slow to a drift between 7.25 and 7.5 s.
    const accel = lerp(t, 7.25, 7.5, 8.5, 0.01);
    const curl = t < 7.25 ? 6.2 : lerp(t, 7.25, 7.5, 1.2, 0.01);
    const motion = new Float32Array(32);
    GROUPS.forEach((g, i) => motion.set(i < 2 ? [accel, g.maxRot, curl, g.curlTimeRate] : [g.maxAccel, g.maxRot, g.curlSpeed, g.curlTimeRate], i * 4));
    const drawn = this.drawn(t);
    gl.useProgram(p);
    gl.uniform4fv(p.u('uMotion'), motion);
    gl.uniform1f(p.u('uTime'), t);
    gl.uniform1f(p.u('uDt'), dt);
    gl.uniform1ui(p.u('uFrame'), this.frame++);
    gl.uniform1i(p.u('uRespawn'), 1);
    gl.uniform1i(p.u('uNoRespawn'), noRespawn);
    gl.uniform1iv(p.u('uDrawn'), new Int32Array([...drawn, 0, 0, 0, 0]));
    const src = this.cur;
    const dst = 1 - src;
    gl.bindVertexArray(this.simVao[src]);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.tf[dst]);
    gl.enable(gl.RASTERIZER_DISCARD);
    gl.beginTransformFeedback(gl.POINTS);
    gl.drawArrays(gl.POINTS, 0, this.n);
    gl.endTransformFeedback();
    gl.disable(gl.RASTERIZER_DISCARD);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    gl.bindVertexArray(null);
    this.cur = dst;
  }

  /** Into the stage's particle picture (bound, additive blending on). */
  draw(W, H) {
    const gl = this.gl;
    if (!gl || gl.isContextLost() || this.frame === 0) return;
    const t = this.time;
    const drawn = this.drawn(t);
    gl.bindVertexArray(this.drawVao);

    // The discs.
    const L = this.large;
    gl.useProgram(L);
    gl.uniform1f(L.u('uAspect'), W / H);
    gl.uniform1i(L.u('uTex0'), 0);
    gl.uniform1i(L.u('uTex1'), 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[0]);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[1]);
    const discs = [
      // The blue ones: orthographic, HSV (3.8 rad, 1, 0 -> 0.02 -> 0.1), sharp towards the left edge.
      { mode: 0, size: [lerp(t, 0, 8, 1, 1.5), lerp(t, 0, 8, 1.4, 2.1)], focus: [-1, 0], fade: [0, 0.8, 0.9], hsv: [3.8, 1, t < 2.5 ? lerp(t, 0, 2.5, 0, 0.02) : lerp(t, 2.5, 7.5, 0.02, 0.1)], alpha: lerp(t, 6.5, 7, 0.6, 0) * BLUE_GAIN, textured: 0 },
      // The bokeh: perspective from z = -1, coloured from the map, shrinking away by 6.9 s.
      { mode: 1, size: [lerp(t, 6.5, 6.9, 15, 0), lerp(t, 6.5, 6.9, 30, 0)], focus: [0.25, 0], fade: [0, 20, 0.8], hsv: [0, 0, 1], alpha: (t < 7 ? lerp(t, 6, 6.5, 0, 0.1) : lerp(t, 7, 7.5, 0.1, 0)) * BOKEH_GAIN, textured: 1 },
    ];
    discs.forEach((d, i) => {
      const count = drawn[2 + i];
      if (!count || d.alpha <= 0) return;
      gl.uniform1i(L.u('uMode'), d.mode);
      gl.uniform2f(L.u('uSize'), d.size[0], d.size[1]);
      gl.uniform3f(L.u('uLens'), 60, 0.1, 100);
      gl.uniform3f(L.u('uEye'), 0, 0, -1);
      gl.uniform2f(L.u('uFocus'), d.focus[0], d.focus[1]);
      gl.uniform3f(L.u('uFocusFade'), d.fade[0], d.fade[1], d.fade[2]);
      gl.uniform2f(L.u('uNearFar'), 0, 0);
      gl.uniform3f(L.u('uHsv'), d.hsv[0], d.hsv[1], d.hsv[2]);
      gl.uniform1f(L.u('uAlpha'), d.alpha);
      gl.uniform1i(L.u('uTextured'), d.textured);
      gl.uniform1f(L.u('uTexMix'), 0);
      this.attribs(this.state[this.cur], this.ranges[2 + i].first, 1);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, Math.min(count, this.ranges[2 + i].count));
    });
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);

    // The flakes.
    const F = this.flakes;
    gl.useProgram(F);
    gl.uniform1f(F.u('uCamZ'), CAM_Z);
    gl.uniform2f(F.u('uProj'), (FOV_Y * H) / W, FOV_Y);
    gl.uniform1f(F.u('uMinR'), 2 / H);
    gl.uniform3f(F.u('uDarkW'), 0, 0, 1);
    gl.uniform4f(F.u('uDark'), 0, 1, 0, 0);
    gl.uniform4fv(F.u('uL'), FLAKE_LIGHTS);
    gl.uniform1i(F.u('uPattern'), currentLightTheme() > 0 ? 1 : 0);
    FLAKE_DRAW.forEach((d, i) => {
      const count = drawn[i];
      if (!count) return;
      gl.uniform4f(F.u('uBlur'), d.blur[0], d.blur[1], d.blur[2], d.blur[3]);
      gl.uniform3f(F.u('uBlurW'), d.blurW[0], d.blurW[1], d.blurW[2]);
      gl.uniform3f(F.u('uBlurC'), d.blurC[0], d.blurC[1], d.blurC[2]);
      gl.uniform3f(F.u('uSize'), d.size[0], d.size[1], d.size[2]);
      gl.uniform1i(F.u('uGroup'), i);
      this.attribs(this.state[this.cur], this.ranges[i].first, 1);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, Math.min(count, this.ranges[i].count));
    });
    gl.bindVertexArray(null);
  }

  destroy() {
    const gl = this.gl;
    if (!gl) return;
    this.finish();
    if (!gl.isContextLost()) {
      for (const b of [...this.state, this.info]) gl.deleteBuffer(b);
      for (const v of [...this.simVao, this.drawVao]) gl.deleteVertexArray(v);
      for (const tf of this.tf) gl.deleteTransformFeedback(tf);
      for (const tex of this.tex) gl.deleteTexture(tex);
      for (const p of [this.sim, this.flakes, this.large]) gl.deleteProgram(p);
    }
    this.gl = null;
  }
}

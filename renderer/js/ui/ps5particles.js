// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The PS5's background particles (the login and setup screens), rebuilt from
// the console's own renderer: the shell's background layer simulates 6000
// slots of "LightParticle" on the GPU and draws them as little flakes that
// tumble in a curl-noise flow and glint in two lights, the near ones out of
// focus as soft discs.
//
// Everything here follows the PS5's code (its particle_c / particle_vv /
// particle_p shaders, read from the RDNA2 machine code) and its own presets
// (bottom_camCal on the login screen, spread_expanded on the setup screens):
// the same spawn boxes, lives, noise, acceleration and turn limits, blur,
// sizes, lights and palette. Two things are ours: the simulation runs at the
// display's frame rate (not a fixed step), and a particle smaller than a pixel
// is drawn one pixel wide with its light spread over that pixel, so it doesn't
// flicker in and out at lower resolutions.
//
// WebGL2: the simulation is a vertex shader writing back through transform
// feedback, the drawing six vertices per particle. On their own they are added
// onto the page (the canvas is transparent; colour with alpha 0 composites
// additively). With the light ({ light: true }) they go as on the PS5: into a
// picture of their own (half floats), which the light's pass (ui/ps5light.js)
// adds in before its gamma, so the canvas then shows light and particles.

import { Ps5LightPass, currentLightTheme, particleColors, effectPixelRatio } from './ps5light.js';

const MAX_ID = 6000;
const FOV_Y = 1.207107; // 1 / tan(fovY / 2), the PS5's projection (fovY 79.3 deg)

// ---------------------------------------------------------------- presets

const RV = (y, x = 0) => ({ pos: [x, y, 0], w: [0, 1, 0], inner: 0, outer: 10, strength: 0.4 });

/** Simulation groups (spread_expanded). */
const SPREAD = [
  { num: 400, offset: 200, stride: 4, min: [1.75, -1.8, 6], max: [3.5, -0.4, 8], rv: RV(-1.1) },
  { num: 300, offset: 201, stride: 4, min: [0, -0.8, 6], max: [1.75, 0.2, 8], rv: RV(-0.3) },
  { num: 300, offset: 202, stride: 4, min: [-1.75, -0.85, 6], max: [0, -0.15, 8], rv: RV(-0.7) },
  { num: 500, offset: 203, stride: 4, min: [-3.5, -0.65, 6], max: [-1.75, 0.65, 8], rv: RV(0) },
  { num: 200, offset: 4500, stride: 1, min: [-6.5, -4, 3], max: [6.5, 4, 5] },
  { num: 10, offset: 0, stride: 1, life: [30, 60], min: [2.3, 1, 6], max: [1.8, 2, 8], rv: { pos: [2.1, 2.5, 0], w: [0.707107, 0.707107, 0], inner: 0, outer: 1, strength: 0.4 } },
  { num: 60, offset: 10, stride: 1, life: [3, 6], blurPow: 0.05, maxRot: 0.2, min: [2.8, -1.8, 6], max: [3.2, -1.5, 8] },
  { num: 50, offset: 70, stride: 1, life: [3, 6], blurPow: 0.05, maxRot: 0.2, min: [-3.2, -1.8, 6], max: [-2, -0.5, 8] },
];

/** bottom_camCal: the band lies lower and wider; the rest is spread_expanded. */
const BOTTOM = SPREAD.map((g, i) => {
  const o = [
    { min: [1.75, -1.4, 6], max: [5.5, -1.2, 8], rv: RV(-1.3) },
    { min: [0, -1.7, 6], max: [1.75, -1.5, 8], rv: RV(-1.6) },
    { min: [-1.75, -1.35, 6], max: [0, -0.85, 8], rv: RV(-1) },
    { min: [-5.5, -0.85, 6], max: [-1.75, -0.45, 8], rv: RV(-0.6) },
    {},
    { rv: { ...g.rv, inner: 0.1 } },
  ][i];
  return { ...g, ...o };
});

const CS_DEFAULTS = { life: [10, 20], blurPow: 0.2, clearEdge: 0.1, maxAccel: 0.006, maxRot: 0.35, curlSize: [0.2, 0.2, 0.2], curlSpeed: 0.006, curlTimeRate: 0.06, curlInit: [0.05, 0.05, 0.05], rv: null };

/**
 * Draw groups. 0-5 draw simulation groups 0-5; 6 draws 6 and 7 (index 10-169).
 * blur: the distance where the blur begins and where it is full (near the camera).
 */
const DRAW = [
  { num: 400, ramp: true, blur: [3.8, 1.8], size: [0.004, 0.012, 0.05], dark: true, diffuse: 0.10125 },
  { num: 300, ramp: true, blur: [3.8, 1.8], size: [0.006, 0.016, 0.038], dark: true, diffuse: 0.10125 },
  { num: 300, ramp: true, blur: [3.8, 1.8], size: [0.002, 0.01, 0.064], dark: true, diffuse: 0.10125 },
  { num: 500, ramp: true, blur: [3.8, 1.8], size: [0.002, 0.008, 0.038] },
  { num: 200, ramp: true, blur: [3.2, 2], size: [0.005, 0.01, 0.075] },
  { num: 10, blur: [6.2, 4.8], size: [0.002, 0.008, 0.053], spec: 153.6, power: 64, light1: false },
  { num: 160, blur: [6.2, 4.8], size: [0.002, 0.008, 0.111], spec: 10.6, power: 32, light1: false },
];

/** The camera dollies in over the first 5 s (linear keys). */
const CAMERA = [
  [0, 10.2],
  [3, 10.05],
  [4, 10.02],
  [5, 10],
];
const RAMP = 5; // s: the drawn count of groups 0-4 grows from 1 to all

// ---------------------------------------------------------------- shaders

/*
 * The simplex noise below (mod289, permute, taylorInvSqrt, grad4 and the 4D
 * lattice walk) is adapted from webgl-noise by Ian McEwan and Stefan
 * Gustavson (https://github.com/ashima/webgl-noise), under the MIT License:
 *
 * Copyright (C) 2011 Ashima Arts. Copyright (C) 2011-2016 Stefan Gustavson.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to
 * deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
 * sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */
const NOISE = /* glsl */ `
vec4 mod289(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
float mod289(float x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 permute(vec4 x) { return mod289(((x * 34.0) + 1.0) * x); }
float permute(float x) { return mod289(((x * 34.0) + 1.0) * x); }
vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
float taylorInvSqrt(float r) { return 1.79284291400159 - 0.85373472095314 * r; }

vec4 grad4(float j, vec4 ip) {
  vec4 p, s;
  p.xyz = floor(fract(vec3(j) * ip.xyz) * 7.0) * ip.z - 1.0;
  p.w = 1.5 - dot(abs(p.xyz), vec3(1.0));
  s = vec4(lessThan(p, vec4(0.0)));
  p.xyz = p.xyz + (s.xyz * 2.0 - 1.0) * s.www;
  return p;
}

// The spatial gradient of 4D simplex noise, the PS5's variant: kernel (0.5 - r^2)^3.
vec3 snoiseGrad(vec4 v) {
  const vec4 C = vec4(0.138196601125011, 0.276393202250021, 0.414589803375032, -0.447213595499958);
  vec4 i = floor(v + dot(v, vec4(0.309016994374947451)));
  vec4 x0 = v - i + dot(i, C.xxxx);
  vec4 i0;
  vec3 isX = step(x0.yzw, x0.xxx);
  vec3 isYZ = step(x0.zww, x0.yyz);
  i0.x = isX.x + isX.y + isX.z;
  i0.yzw = 1.0 - isX;
  i0.y += isYZ.x + isYZ.y;
  i0.zw += 1.0 - isYZ.xy;
  i0.z += isYZ.z;
  i0.w += 1.0 - isYZ.z;
  vec4 i3 = clamp(i0, 0.0, 1.0);
  vec4 i2 = clamp(i0 - 1.0, 0.0, 1.0);
  vec4 i1 = clamp(i0 - 2.0, 0.0, 1.0);
  vec4 x1 = x0 - i1 + C.xxxx;
  vec4 x2 = x0 - i2 + C.yyyy;
  vec4 x3 = x0 - i3 + C.zzzz;
  vec4 x4 = x0 + C.wwww;
  i = mod289(i);
  float j0 = permute(permute(permute(permute(i.w) + i.z) + i.y) + i.x);
  vec4 j1 = permute(permute(permute(permute(
    i.w + vec4(i1.w, i2.w, i3.w, 1.0)) + i.z + vec4(i1.z, i2.z, i3.z, 1.0))
    + i.y + vec4(i1.y, i2.y, i3.y, 1.0)) + i.x + vec4(i1.x, i2.x, i3.x, 1.0));
  vec4 ip = vec4(1.0 / 294.0, 1.0 / 49.0, 1.0 / 7.0, 0.0);
  vec4 p0 = grad4(j0, ip);
  vec4 p1 = grad4(j1.x, ip);
  vec4 p2 = grad4(j1.y, ip);
  vec4 p3 = grad4(j1.z, ip);
  vec4 p4 = grad4(j1.w, ip);
  vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
  p4 *= taylorInvSqrt(dot(p4, p4));
  vec3 m0 = max(0.5 - vec3(dot(x0, x0), dot(x1, x1), dot(x2, x2)), 0.0);
  vec2 m1 = max(0.5 - vec2(dot(x3, x3), dot(x4, x4)), 0.0);
  vec3 g0 = vec3(dot(p0, x0), dot(p1, x1), dot(p2, x2));
  vec2 g1 = vec2(dot(p3, x3), dot(p4, x4));
  vec3 m02 = m0 * m0; vec2 m12 = m1 * m1;
  vec3 m03 = m02 * m0; vec2 m13 = m12 * m1;
  vec3 t0 = -6.0 * m02 * g0; vec2 t1 = -6.0 * m12 * g1;
  vec4 g = t0.x * x0 + t0.y * x1 + t0.z * x2 + t1.x * x3 + t1.y * x4
         + m03.x * p0 + m03.y * p1 + m03.z * p2 + m13.x * p3 + m13.y * p4;
  return g.xyz;
}

// Curl of three noise potentials (offset copies of one field), 3 octaves; the
// persistence comes from the particle's id, time is the 4th dimension.
vec3 curlNoise(vec3 p, float w, float pers, vec3 o0, vec3 o1, vec3 o2) {
  vec3 a = vec3(0.0), b = vec3(0.0), c = vec3(0.0);
  float lp = log2(pers);
  for (int k = 0; k < 3; k++) {
    float f = exp2(float(k));
    float amp = 24.5 * exp2(float(k) * lp) * f;
    a += amp * snoiseGrad(vec4(f * (p + o0), w));
    b += amp * snoiseGrad(vec4(f * (p + o1), w));
    c += amp * snoiseGrad(vec4(f * (p + o2), w));
  }
  return vec3(c.y - b.z, a.z - c.x, b.x - a.y);
}
`;

const SIM_VS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 aPos;   // xyz, blurBoundary
layout(location = 1) in vec4 aVel;   // xyz, life left
layout(location = 2) in vec4 aFore;  // xyz, life at birth
layout(location = 3) in vec4 aRight; // xyz, life when first drawn (-1: not yet)
layout(location = 4) in ivec4 aInfo; // simulation group, draw group, place in the draw group, slot
out vec4 oPos;
out vec4 oVel;
out vec4 oFore;
out vec4 oRight;

uniform float uTime;
uniform float uDt;
uniform uint uFrame;
uniform int uRespawn;
uniform int uNoRespawn;  // groups (bits) that stay dead now
uniform vec3 uSpawnMin[8];
uniform vec3 uSpawnMax[8];
uniform vec4 uLife[8];   // min, max, blur boundary power, clear edge
uniform vec4 uMotion[8]; // max acceleration, max rotation speed, curl speed, curl time rate
uniform vec3 uCurlSize[8];
uniform vec3 uCurlInit[8];
uniform vec3 uRvPos[8];
uniform vec3 uRvW[8];
uniform vec4 uRv[8];     // inner, outer, strength, on
uniform int uDrawn[8];

${NOISE}

const vec3 O1 = vec3(123.4, 129845.6, -1239.1);
const vec3 O2 = vec3(-9519.0, 9051.0, -123.0);
const vec3 R0 = vec3(20.0);
const vec3 R1 = vec3(143.4, 129865.6, -1219.1);
const vec3 R2 = vec3(-9499.0, 9071.0, -103.0);

uint seed;
float rnd() { seed = (seed * 16807u) % 2147483647u; return float(seed % 1000u); }

void main() {
  int g = aInfo.x;
  vec3 pos = aPos.xyz;
  float edge = aPos.w;
  vec3 vel = aVel.xyz;
  float life = aVel.w;
  vec3 fore = aFore.xyz;
  float born = aFore.w;
  vec3 right = aRight.xyz;
  float shown = aRight.w;
  float slot = float(aInfo.w);
  float pers = 0.5 * slot / ${MAX_ID}.0 + 0.5;
  vec4 mo = uMotion[g];

  // Life: counts down to half a second, then fades out over that half second.
  if (life > 0.5) life = max(life - uDt, 0.5);
  else life -= uDt;

  if (life <= 0.0) {
    if (uRespawn == 0 || ((uNoRespawn >> g) & 1) != 0) {
      oPos = vec4(100000.0, 100000.0, 100000.0, edge);
      oVel = vec4(0.0);
      oFore = vec4(fore, 0.0);
      oRight = vec4(right, shown);
      return;
    }
    // Born again: a life, a random orientation, a place in the spawn box
    // moved along the flow.
    seed = uint(${MAX_ID}) * uFrame + uint(aInfo.w);
    float r = rnd();
    life = uLife[g].x + 0.001 * r * (uLife[g].y - uLife[g].x);
    born = life;
    vec3 a;
    a.x = rnd(); a.y = rnd(); a.z = rnd();
    a = normalize(a * 0.002 - 1.0);
    vec3 q;
    q.x = rnd(); q.y = rnd(); q.z = rnd();
    q = q * 0.002 - 1.0;
    fore = a;
    right = normalize(cross(a, q));
    vel = vec3(0.0);
    shown = -1.0;
    float t = slot / ${MAX_ID}.0;
    float ce = uLife[g].w, pw = uLife[g].z;
    float f = t > ce ? pow(abs((t - ce) / (1.0 - ce)), pw) * (1.0 - ce) + ce : ce - ce * pow(abs(1.0 - t / ce), pw);
    edge = 0.8 * f * f + 0.2;
    vec3 s;
    s.x = rnd(); s.y = rnd(); s.z = rnd();
    s = uSpawnMin[g] + 0.001 * s * (uSpawnMax[g] - uSpawnMin[g]);
    float w = uTime + rnd() * mo.w;
    pos = s + uCurlInit[g] * curlNoise(s * uCurlSize[g], w, pers, vec3(0.0), O1, O2);
  }

  // Pull towards the rendezvous point (per axis), stronger further away.
  vec3 force = vec3(0.0);
  vec4 rv = uRv[g];
  if (rv.w > 0.5) {
    vec3 d = uRvPos[g] - pos;
    float dist = length(d);
    if (dist >= 1e-6) {
      float t = clamp((dist - rv.x) / (rv.y - rv.x), 0.0, 1.0);
      force = uRvW[g] * d * (t * t * (3.0 - 2.0 * t)) * rv.z / dist;
    }
  }
  // Steer towards the flow, with limited acceleration.
  vec3 target = force + mo.z * curlNoise(pos * uCurlSize[g], uTime * mo.w, pers, vec3(0.0), O1, O2);
  vec3 dv = target - vel;
  float m = uDt * mo.x;
  vel = dot(dv, dv) >= m * m ? vel + normalize(dv) * m : target;

  // Tumble: turn towards a finer flow, with a limited turn rate.
  vec3 nf = fore + mo.z * curlNoise(20.0 * pos, uTime * mo.w, pers, R0, R1, R2);
  float mr = uDt * mo.y;
  vec3 f0 = normalize(fore);
  vec3 tn = normalize(nf);
  vec3 newFore = f0;
  if (dot(tn, tn) > 1e-12) {
    tn = normalize(tn);
    if (dot(f0, tn) < 0.0) tn = -tn;
    vec3 d = tn - f0;
    if (dot(d, d) > mr * mr) tn = normalize(f0 + normalize(d) * mr);
    if (dot(f0, tn) < 0.0) tn = -tn;
    newFore = tn;
  }
  vec3 axis = cross(newFore, newFore - fore);
  vec3 r0 = normalize(right);
  vec3 newRight = r0;
  if (dot(axis, axis) > 1e-12) {
    vec3 c = normalize(axis);
    if (dot(r0, c) < 0.0) c = -c;
    vec3 d = c - r0;
    if (dot(d, d) > mr * mr) c = normalize(r0 + normalize(d) * mr);
    if (dot(r0, c) < 0.0) c = -c;
    newRight = c;
  }

  pos += uDt * vel;
  if (shown < 0.0 && aInfo.z < uDrawn[aInfo.y]) shown = life;
  oPos = vec4(pos, edge);
  oVel = vec4(vel, life);
  oFore = vec4(newFore, born);
  oRight = vec4(newRight, shown);
}
`;

const SIM_FS = /* glsl */ `#version 300 es
precision mediump float;
out vec4 o;
void main() { o = vec4(0.0); }
`;

const DRAW_VS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 aPos;
layout(location = 1) in vec4 aVel;
layout(location = 2) in vec4 aFore;
layout(location = 3) in vec4 aRight;
layout(location = 4) in ivec4 aInfo;

uniform vec4 uBlur; // begin, end (full), again start, again end
uniform vec3 uBlurW;
uniform vec3 uBlurC; // the blur's centre (blendBlur.center)
uniform vec3 uSize; // sharp min, sharp max, blurred
uniform float uCamZ;
uniform vec2 uProj;
uniform float uMinR; // smallest radius drawn (clip units)

out vec4 vPos;   // centre, blur
out vec3 vInter; // this point of the flake
out vec4 vUV;    // corner, axis scales
out vec3 vN;
out vec3 vView;  // for the darkening by distance
flat out int vId;
flat out vec4 vLife; // left, first drawn, blur boundary, gain

const vec2 CORNERS[6] = vec2[6](vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0), vec2(1.0, 1.0));
float ss(float t) { return t * t * (3.0 - 2.0 * t); }

void main() {
  vec2 uv = CORNERS[gl_VertexID];
  vec3 p = aPos.xyz;
  vec3 view = vec3(-p.x, p.y, uCamZ - p.z);
  float d = dot(uBlurW, view - uBlurC);
  float blur = ss(clamp((d - uBlur.x) / (uBlur.y - uBlur.x), 0.0, 1.0)) + ss(clamp((d - uBlur.w) / (uBlur.z - uBlur.w), 0.0, 1.0));
  float sharpStep = ss(clamp((d - uBlur.x) / (0.01 * (uBlur.y - uBlur.x)), 0.0, 1.0)) + ss(clamp((d - uBlur.w) / (0.01 * (uBlur.z - uBlur.w)), 0.0, 1.0));
  uint r = (uint(aInfo.w) * 16807u) % 2147483647u;
  float s0 = uSize.x + 0.001 * float(r % 1000u) * (uSize.y - uSize.x);
  float size = s0 + blur * (uSize.z - s0);
  // In focus: the flake's own axes. Out of focus: a disc facing the camera.
  vec3 F = aFore.xyz * s0;
  vec3 R = aRight.xyz * s0;
  vec2 mr = mix(R.xy, vec2(F.y, -F.x), sharpStep);
  float fl = length(F.xy) + 1e-6;
  float rl = length(mr) + 1e-6;
  float sf = max(size, fl) / fl;
  float sr = max(size, rl) / rl;
  vec2 off = uv.x * F.xy * sf + uv.y * mr * sr;
  float zo = (1.0 - blur) * (uv.x * F.z + uv.y * R.z);
  float w = uCamZ - p.z + zo;
  float gain = 1.0;
  float rad = size * uProj.y / max(uCamZ - p.z, 0.01);
  if (rad < uMinR) {
    off *= uMinR / rad;
    gain = (rad * rad) / (uMinR * uMinR);
  }
  gl_Position = vec4(uProj.x * (off.x - p.x), uProj.y * (p.y + off.y), 1.002002 * w - 0.1001, w);
  vPos = vec4(p, blur);
  vInter = vec3(p.xy + off, p.z + zo);
  vUV = vec4(uv, sf, sr);
  vN = normalize(cross(aRight.xyz, aFore.xyz));
  vView = view;
  vId = aInfo.w;
  vLife = vec4(aVel.w, aRight.w, aPos.w, gain);
}
`;

const DRAW_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
in vec4 vPos;
in vec3 vInter;
in vec4 vUV;
in vec3 vN;
in vec3 vView;
flat in int vId;
flat in vec4 vLife;
out vec4 outColor;

uniform vec4 uL[8];   // per light: pos + cosine mix, dir + on, (diffuse, fade begin, fade end, ambient), (specular, power)
uniform vec4 uDark;   // begin, end, intensity, on
uniform vec3 uDarkW;
uniform int uGroup;
uniform int uPattern;
uniform vec3 uCustom[3];

const vec3 PS[4] = vec3[4](vec3(0.913725, 0.329412, 0.435294), vec3(0.788235, 0.498039, 0.701961), vec3(0.0, 0.627451, 0.533333), vec3(0.345098, 0.501961, 0.756863));
const vec3 WARM[3] = vec3[3](vec3(0.693767, 0.459286, 0.204934), vec3(0.420054, 0.187302, 0.075132), vec3(0.501961, 0.329412, 0.211765));
float ss(float t) { return t * t * (3.0 - 2.0 * t); }

void main() {
  vec2 uv = vUV.xy;
  float r = length(uv);
  if (r >= 0.99) discard;
  vec3 pos = vPos.xyz;
  float blur = vPos.w;
  float s10 = ss(clamp(10.0 * blur, 0.0, 1.0));
  vec3 P = mix(vInter, pos, s10);
  vec3 N = vN;
  float ib = 1.0 / ((1.0 + blur) * (1.0 + blur));
  vec3 V = vec3(0.0, 0.0, -3.0) - pos;
  float diffuse = 0.0, ambient = 0.0, spec = 0.0;
  for (int i = 0; i < 2; i++) {
    vec4 a = uL[i * 4], b = uL[i * 4 + 1], c = uL[i * 4 + 2], e = uL[i * 4 + 3];
    if (b.w < 0.5) continue;
    vec3 D = a.xyz - P;
    float dd = dot(D, D);
    vec3 L = D * inversesqrt(dd);
    float nl = dot(N, L);
    float dl = dot(b.xyz, L);
    vec3 I = normalize(pos - a.xyz);
    vec3 R = I + 2.0 * nl * N;
    float perp = sqrt(dd * (1.0 - dl * dl));
    float q = (1.0 - a.w) * perp - a.w * dl;
    float spot = min(1.0, ss(clamp((q - c.z) / (c.y - c.z), 0.0, 1.0)));
    float rv = dot(R, V) * inversesqrt(dot(V, V) * dot(R, R));
    diffuse += c.x * abs(nl) * ib * spot;
    ambient += c.w * ib;
    spec += e.x * pow(abs(rv), e.y) * ib * spot;
  }
  int k3 = vId % 3;
  vec3 col = uPattern == 2 ? uCustom[k3] : uPattern == 1 ? PS[vId % 4] : (uGroup == 6 && k3 == 2 ? vec3(0.420054, 0.2549, 0.142295) : WARM[k3]);
  // The disc's edge: the flake's outline when sharp, the soft boundary when blurred.
  vec2 dir = r < 1e-6 ? vec2(0.0) : uv / r;
  float eSharp = inversesqrt(dot(abs(vUV.zw) * dir, abs(vUV.zw) * dir) + 1e-6);
  float e = min(0.98, eSharp + (vLife.z - eSharp) * s10);
  float edge = pow(ss(clamp((r - 0.99) / (e - 0.99), 0.0, 1.0)), 1.0 + blur);
  float dark = 1.0;
  if (uDark.w > 0.5) dark = ss(clamp((dot(uDarkW, vView) - uDark.x) / (uDark.y - uDark.x), 0.0, 1.0)) * (uDark.z - 1.0) + 1.0;
  float fadeOut = ss(clamp(2.0 * vLife.x, 0.0, 1.0));
  float fadeIn = ss(clamp(2.0 * (vLife.y - vLife.x), 0.0, 1.0));
  vec3 rgb = col * ((diffuse + ambient + spec) * edge * dark * fadeOut * fadeIn * vLife.w);
  outColor = vec4(rgb, 0.0);
}
`;

// ---------------------------------------------------------------- GL plumbing

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`ps5particles shader: ${gl.getShaderInfoLog(s)}`);
  return s;
}

export function setParticleColors(gl, program) {
  const palette = particleColors();
  gl.uniform1i(program.u('uPattern'), palette ? 2 : currentLightTheme() > 0 ? 1 : 0);
  if (palette) gl.uniform3fv(program.u('uCustom[0]'), palette);
}

function program(gl, vs, fs, feedback = null) {
  const p = gl.createProgram();
  const v = compile(gl, gl.VERTEX_SHADER, vs);
  const f = compile(gl, gl.FRAGMENT_SHADER, fs);
  gl.attachShader(p, v);
  gl.attachShader(p, f);
  if (feedback) gl.transformFeedbackVaryings(p, feedback, gl.INTERLEAVED_ATTRIBS);
  gl.linkProgram(p);
  gl.deleteShader(v);
  gl.deleteShader(f);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`ps5particles link: ${gl.getProgramInfoLog(p)}`);
  const locs = new Map();
  p.u = (name) => {
    if (!locs.has(name)) locs.set(name, gl.getUniformLocation(p, name));
    return locs.get(name);
  };
  return p;
}

/** Slots in draw order: by draw group, then by place in it. */
function layout() {
  const out = [];
  SPREAD.forEach((g, cs) => {
    for (let tid = 0; tid < g.num; tid++) {
      const index = g.offset + g.stride * tid;
      const draw = cs < 6 ? cs : 6;
      const place = cs < 6 ? tid : index - 10;
      out.push([cs, draw, place, index]);
    }
  });
  out.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
  const ranges = DRAW.map(() => ({ first: 0, count: 0 }));
  out.forEach((s, i) => {
    const r = ranges[s[1]];
    if (!r.count) r.first = i;
    r.count++;
  });
  return { slots: out, ranges };
}

const STRIDE = 64; // 16 floats of state per particle

// For the cold boot's own particles (ui/coldboot.js), drawn in with these.
export { SIM_VS, SIM_FS, DRAW_VS, DRAW_FS, program, STRIDE, FOV_Y };

export class Ps5Particles {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {'bottom'|'spread'} preset
   * @param {{ light?: boolean }} [o] light: draw the PS5's background light too, with the particles in it.
   */
  constructor(canvas, preset = 'bottom', { light = false } = {}) {
    this.canvas = canvas;
    this.preset = preset;
    this.raf = 0;
    this.respawn = true;
    this.fadeAt = Infinity;
    this.alpha = 1; // the particles' strength in the light
    this.alphaFade = null;
    // The cold boot (ui/coldboot.js): its particles drawn in with these, and
    // the light's strength; these wait (held) until it lets them start.
    this.layer = null;
    this.held = false;
    this.ok = false;
    this.light = null;
    const gl = canvas.getContext('webgl2', { alpha: !light, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
    if (!gl) {
      console.warn('ps5particles: no WebGL2, no particles');
      return;
    }
    this.gl = gl;
    try {
      this.build();
      if (light) {
        this.light = new Ps5LightPass(gl);
        // Their own picture: half floats where the GPU can draw into them.
        this.halfFloat = !!gl.getExtension('EXT_color_buffer_float');
        this.fbo = gl.createFramebuffer();
        this.target = null;
      }
      this.ok = true;
    } catch (e) {
      console.warn(e);
      this.light = null;
    }
  }

  build() {
    const gl = this.gl;
    this.sim = program(gl, SIM_VS, SIM_FS, ['oPos', 'oVel', 'oFore', 'oRight']);
    this.draw = program(gl, DRAW_VS, DRAW_FS);
    const { slots, ranges } = layout();
    this.n = slots.length;
    this.ranges = ranges;
    const info = new Int32Array(this.n * 4);
    slots.forEach((s, i) => info.set(s, i * 4));
    this.info = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.info);
    gl.bufferData(gl.ARRAY_BUFFER, info, gl.STATIC_DRAW);
    const zero = new Float32Array(this.n * 16); // all dead: born on the first frame
    this.state = [0, 1].map(() => {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, zero, gl.DYNAMIC_COPY);
      return b;
    });
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    // One vertex array per state buffer for the simulation, one for drawing.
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
    this.frame = 0;
    this.drawnBuf = new Int32Array(DRAW.length + 1);
    this.setPreset(this.preset);
  }

  /** Points the particle attributes at a buffer, from slot `first` on (divisor 1 when drawing). */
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

  /**
   * Another set of particles drawn in with these (the cold boot's): each
   * frame layer.update(dt), then layer.draw(W, H) into the same picture, and
   * the light at layer.lightLevel (0-1). Dropped once layer.done.
   */
  setLayer(layer) {
    this.layer = layer;
  }

  /** Hold this preset's particles back (none drawn) until release(), which starts their intro then. */
  hold() {
    this.held = true;
  }

  release() {
    if (!this.held) return;
    this.held = false;
    this.time = 0;
  }

  /** The simulation's settings. Particles keep going; new ones follow the new preset. */
  setPreset(name) {
    this.preset = name;
    if (!this.gl) return;
    const gl = this.gl;
    const p = this.sim;
    const groups = (name === 'spread' ? SPREAD : BOTTOM).map((g) => ({ ...CS_DEFAULTS, ...g }));
    const flat = (fn) => new Float32Array(groups.flatMap(fn));
    gl.useProgram(p);
    gl.uniform3fv(p.u('uSpawnMin'), flat((g) => g.min));
    gl.uniform3fv(p.u('uSpawnMax'), flat((g) => g.max));
    gl.uniform4fv(p.u('uLife'), flat((g) => [g.life[0], g.life[1], g.blurPow, g.clearEdge]));
    gl.uniform4fv(p.u('uMotion'), flat((g) => [g.maxAccel, g.maxRot, g.curlSpeed, g.curlTimeRate]));
    gl.uniform3fv(p.u('uCurlSize'), flat((g) => g.curlSize));
    gl.uniform3fv(p.u('uCurlInit'), flat((g) => g.curlInit));
    gl.uniform3fv(p.u('uRvPos'), flat((g) => (g.rv ? g.rv.pos : [0, 0, 0])));
    gl.uniform3fv(p.u('uRvW'), flat((g) => (g.rv ? g.rv.w : [0, 0, 0])));
    gl.uniform4fv(p.u('uRv'), flat((g) => (g.rv ? [g.rv.inner, g.rv.outer, g.rv.strength, 1] : [0, 1, 0, 0])));
    // The light's spot fade mixes distance and cosine: bottom_camCal uses the cosine.
    this.cosine = name === 'spread' ? 0 : 1;
    this.setDrawUniforms();
  }

  setDrawUniforms() {
    if (!this.draw) return;
    this.groupUniforms = DRAW.map((d, i) => {
      const L = new Float32Array(32);
      L.set([-0.3, 1.1, 10, this.cosine || 0, 0, -1, 0, 1, 0, 60, 80, 0, d.spec ?? 76.8, d.power ?? 256, 0, 0], 0);
      L.set([0.8, -1.3, -1, this.cosine || 0, 0, 0, 1, d.light1 === false ? 0 : 1, d.diffuse || 0, 45, 50, 0, 2.4, 16, 0, 0], 16);
      return { L, dark: d.dark ? [1, 5.5, 0, 1] : [0, 1, 0, 0], group: i };
    });
  }

  /**
   * Stop new particles; the ones there live out their lives (the fadeout
   * presets). With the light, `seconds` also fades them out of it.
   */
  fadeOut(seconds = 0) {
    this.fadeAt = Math.min(this.fadeAt, (this.time || 0) + 0.1);
    if (seconds > 0 && !this.alphaFade) this.alphaFade = { at: this.time || 0, s: seconds };
  }

  /** The particles' own picture, the canvas's size (made again when that changes). */
  particleTarget(w, h) {
    const gl = this.gl;
    if (this.target && this.target.w === w && this.target.h === h) return this.target.tex;
    if (this.target) gl.deleteTexture(this.target.tex);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (this.halfFloat) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!complete && this.halfFloat) {
      // Half floats it says it can draw into, but can't here: 8 bits a channel then.
      this.halfFloat = false;
      gl.deleteTexture(tex);
      this.target = null;
      return this.particleTarget(w, h);
    }
    this.target = { tex, w, h };
    return tex;
  }

  start() {
    if (!this.ok || this.running) return;
    this.running = true;
    // The canvas's size, as it changes (not read every frame: that would make
    // the page lay out each frame while the welcome screen animates).
    this.box = null;
    this.ro = new ResizeObserver(([e]) => (this.box = e.contentRect));
    this.ro.observe(this.canvas);
    this.last = performance.now();
    // Started again after stop(): on from where they were (Home's Explore
    // shows and hides them); the first start begins the intro (camera, ramp).
    if (this.time === undefined) this.time = 0;
    // 60 frames a second, the PS5's own: on a 144 or 360 Hz screen every refresh
    // was a whole draw (and a frame of the page's own), 360 a second. In between
    // it waits off the frame loop, so the page isn't woken each refresh for nothing.
    const FRAME = 1000 / 60;
    let due = 0;
    const loop = (now) => {
      this.raf = 0;
      if (!this.running) return;
      if (now >= due) {
        due += FRAME;
        if (due < now) due = now + FRAME - 3; // (behind, or the first: from now on)
        const dt = Math.min(0.1, Math.max(0, (now - this.last) / 1000));
        this.last = now;
        this.step(dt);
      }
      const wait = due - performance.now() - 5;
      if (wait > 2) {
        this.timer = setTimeout(() => {
          this.timer = 0;
          if (this.running && !this.raf) this.raf = requestAnimationFrame(loop);
        }, wait);
      } else this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  resize() {
    if (!this.box) return;
    const dpr = effectPixelRatio(this.box);
    const w = Math.max(2, Math.round(this.box.width * dpr));
    const h = Math.max(2, Math.round(this.box.height * dpr));
    this.box = null;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  camera(t) {
    if (t >= CAMERA[CAMERA.length - 1][0]) return CAMERA[CAMERA.length - 1][1];
    for (let i = 1; i < CAMERA.length; i++) {
      const [t1, z1] = CAMERA[i];
      const [t0, z0] = CAMERA[i - 1];
      if (t <= t1) return z0 + ((t - t0) / (t1 - t0)) * (z1 - z0);
    }
    return 10;
  }

  step(dt) {
    const gl = this.gl;
    if (gl.isContextLost()) return;
    const layer = this.layer;
    if (layer) {
      layer.update(dt);
      if (layer.done) {
        layer.destroy();
        this.layer = null;
      }
    }
    if (!this.held) this.time += dt;
    const t = this.time;
    const held = this.held;
    const lightLevel = this.layer ? this.layer.lightLevel : 1;
    if (t >= this.fadeAt) this.respawn = false;
    if (this.alphaFade) {
      const f = Math.min(1, (t - this.alphaFade.at) / this.alphaFade.s);
      this.alpha = (1 - f) * (1 - f);
    }
    this.resize();
    const W = this.canvas.width;
    const H = this.canvas.height;
    // Faded out of the light: only the light is left to draw.
    if (this.light && this.alpha <= 0) return this.drawLight(dt, W, H, null, lightLevel);
    const k = Math.min(1, t / RAMP);
    const drawn = DRAW.map((d, i) => (held ? 0 : Math.min(this.ranges[i].count, d.ramp ? Math.trunc(1 + k * (d.num - 1)) : d.num)));
    if (!held) this.simulate(t, dt, drawn);

    // Draw: onto the canvas, or with the light into their own picture.
    const target = this.light ? this.particleTarget(W, H) : null;
    if (target) gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    if (!held) this.drawParticles(t, W, H, drawn);
    if (this.layer) this.layer.draw(W, H);
    gl.disable(gl.BLEND);
    if (target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.drawLight(dt, W, H, target, lightLevel);
    }
  }

  /** Simulate: state[cur] -> state[1 - cur]. */
  simulate(t, dt, drawn) {
    const gl = this.gl;
    const src = this.cur;
    const dst = 1 - src;
    gl.useProgram(this.sim);
    gl.uniform1f(this.sim.u('uTime'), t);
    gl.uniform1f(this.sim.u('uDt'), dt);
    gl.uniform1ui(this.sim.u('uFrame'), this.frame++);
    gl.uniform1i(this.sim.u('uRespawn'), this.respawn ? 1 : 0);
    for (let i = 0; i < drawn.length; i++) this.drawnBuf[i] = drawn[i];
    this.drawnBuf[drawn.length] = 0;
    gl.uniform1iv(this.sim.u('uDrawn'), this.drawnBuf);
    gl.bindVertexArray(this.simVao[src]);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.tf[dst]);
    gl.enable(gl.RASTERIZER_DISCARD);
    gl.beginTransformFeedback(gl.POINTS);
    gl.drawArrays(gl.POINTS, 0, this.n);
    gl.endTransformFeedback();
    gl.disable(gl.RASTERIZER_DISCARD);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    this.cur = dst;
  }

  /** This preset's particles, added into the bound picture. */
  drawParticles(t, W, H, drawn) {
    const gl = this.gl;
    const p = this.draw;
    gl.useProgram(p);
    gl.uniform1f(p.u('uCamZ'), this.camera(t));
    gl.uniform2f(p.u('uProj'), (FOV_Y * H) / W, FOV_Y);
    gl.uniform1f(p.u('uMinR'), 2 / H); // one pixel
    gl.uniform3f(p.u('uBlurW'), 0, 0, 1);
    gl.uniform3f(p.u('uDarkW'), 0, 0, 1);
    // The shader's colorPatternFlag: the four PlayStation symbol colours
    // instead of the bronze ones. The PS5 sets it with the 30th Anniversary
    // designs (its login screen's particles take the symbols' colours).
    setParticleColors(gl, p);
    gl.bindVertexArray(this.drawVao);
    DRAW.forEach((d, i) => {
      const count = drawn[i];
      if (!count) return;
      const u = this.groupUniforms[i];
      gl.uniform4f(p.u('uBlur'), d.blur[0], d.blur[1], 15.5, 15);
      gl.uniform3f(p.u('uSize'), d.size[0], d.size[1], d.size[2]);
      gl.uniform4fv(p.u('uL'), u.L);
      gl.uniform4f(p.u('uDark'), u.dark[0], u.dark[1], u.dark[2], u.dark[3]);
      gl.uniform1i(p.u('uGroup'), i);
      this.attribs(this.state[this.cur], this.ranges[i].first, 1);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
    });
    gl.bindVertexArray(null);
  }

  /** The light pass onto the canvas, adding the particles' picture if given. */
  drawLight(dt, W, H, particles, intensity = 1) {
    const gl = this.gl;
    this.light.update(dt);
    gl.viewport(0, 0, W, H);
    this.light.draw(W, H, { particles, particleAlpha: this.alpha, intensity });
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    clearTimeout(this.timer);
    this.timer = 0;
    if (this.ro) this.ro.disconnect();
    this.ro = null;
    if (this.target && this.gl && !this.gl.isContextLost()) {
      this.gl.deleteTexture(this.target.tex);
      this.target = null;
    }
  }

  destroy() {
    this.stop();
    const gl = this.gl;
    if (!gl) return;
    if (this.fbo && !gl.isContextLost()) gl.deleteFramebuffer(this.fbo);
    this.fbo = null;
    if (this.layer) this.layer.destroy();
    this.layer = null;
    if (this.light) this.light.destroy();
    this.light = null;
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
    this.gl = null;
    this.ok = false;
  }
}

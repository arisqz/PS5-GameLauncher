// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The PS5's background ripple, as its BG layer draws it (ShellUIBackgroundLayer
// in the ShellUI eboot: the ripple_p and game_splash_p pixel shaders and the
// code that drives them, decoded; see docs/ps5-parity.md › Ripple).
//
// One picture gives way to the next in a wide, soft circle out of a point (what
// was pressed). As the circle passes, the old picture is pushed in (zoomed and
// bent like a fish-eye) and the new one grows into place from a little smaller;
// both are stirred by a noise that is strongest at the start (for the new one)
// and the end (for the old one). After a game's launch ripple its splash slowly
// zooms in by 5 % over 12 s.
//
// The noise is the shader's own (value noise with a sin hash): its exact
// pattern depends on the GPU's sin precision, so it differs from the PS5's
// pixel for pixel, as it would between any two GPUs.

const VS = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
uniform sampler2D uOld;
uniform sampler2D uNew;
uniform vec2 uRes;
uniform vec2 uOrigin;
uniform float uOpacity;
uniform float uP;
uniform float uPP;
uniform float uSmooth;
uniform float uRatio;
uniform float uScale;
uniform float uSwirl;
uniform float uFish;
uniform vec2 uStandIn;
uniform float uSplash;
uniform float uBgScale;
out vec4 fragColor;

float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.55); }

// Value noise (quintic) with its derivatives.
vec3 noised(vec2 x) {
  vec2 i = floor(x);
  vec2 f = fract(x);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  float k1 = b - a;
  float k2 = c - a;
  float k4 = a - b - c + d;
  return vec3(a + k1 * u.x + k2 * u.y + k4 * u.x * u.y, du * (vec2(k1, k2) + k4 * u.yx));
}

// Three octaves (x3 each, weights 0.5, 0.475, 0.45125), damped by the slope so far.
float fbm(vec2 p) {
  float a = 0.0;
  float w = 0.5;
  vec2 d = vec2(0.0);
  for (int i = 0; i < 3; i++) {
    vec3 n = noised(p);
    d += n.yz;
    a += w * n.x / (1.0 + dot(d, d));
    w *= 0.95;
    p *= 3.0;
  }
  return a;
}

void main() {
  vec2 uv = vec2(gl_FragCoord.x / uRes.x, 1.0 - gl_FragCoord.y / uRes.y);
  if (uSplash > 0.5) {
    // game_splash_p: the launch picture, zoomed about the middle.
    fragColor = vec4(texture(uNew, 0.5 + (uv - 0.5) * uBgScale).rgb, 1.0) * uOpacity;
    return;
  }
  vec2 d = uv - uOrigin;
  vec2 da = vec2(d.x, d.y / uRatio);
  // How far the new picture has come in: a smooth ring growing out of the origin.
  float m = 1.0 - smoothstep(0.0, 1.0, 1.0 + (1.41421356 * length(da) - uP * (1.0 + uSmooth)) / uSmooth);
  float w = smoothstep(0.0, 1.0, 1.05 * m);
  // The stir: noise along the distance, then a noise of the direction scaled by it.
  vec2 n = -da * (2.0 / (length(vec2(0.5) - uOrigin) + 0.7));
  float dn = length(n);
  float f1 = fbm(vec2(dn + 1.0 / (200.0 * dn + 0.0001) - 0.5 * uP));
  float f2 = 0.5 * fbm(n * f1);
  vec2 o = -d * f2 * m;
  // The old picture: pushed in by the scale factor and a fish-eye, stirred as it goes.
  vec2 s = da * (1.0 - uScale * uP);
  float r = length(s);
  float R = 1.8 * r / (1.8 * (1.0 + uP * uFish) - uP * uFish * r);
  vec2 dir = r > 0.0 ? s / r : vec2(0.0);
  vec2 uv0 = vec2(uOrigin.x + dir.x * R + o.x * uPP * uSwirl, (uOrigin.y / uRatio + dir.y * R + o.y * uPP * uSwirl) * uRatio);
  // The new picture: from a little smaller to its size, stirred less as it lands
  // (by its own blue: darker parts move less).
  vec2 b = uOrigin + d * (1.0 + uScale / (1.0 - uScale) * (1.0 - uP));
  float bl = clamp(texture(uNew, b).b, 0.4, 0.8);
  vec2 uv1 = b + uSwirl * o * (1.0 - uPP) * bl;
  vec4 c0 = texture(uOld, uv0);
  vec4 c1 = texture(uNew, uv1);
  // A 1x1 stand-in counts with its alpha (transparent: what's behind shows).
  float a0 = uStandIn.x > 0.5 ? c0.a : 1.0;
  float a1 = uStandIn.y > 0.5 ? c1.a : 1.0;
  fragColor = vec4(mix(c0.rgb, c1.rgb, w), mix(a0, a1, w)) * uOpacity;
}`;

/** The degrees (BackgroundTransitionDegree) and their rows in the eboot: smoothness, scaleFactor, swirlFactor, fishEye. */
export const DEGREE = { crossFade: 0, subtle: 1, normal: 2, strong: 3 };
const ROWS = [
  [8, 0, 0, 0],
  [6, 0.0125, 0.025, 0.025],
  [4, 0.025, 0.05, 0.05],
  [2, 0.05, 0.1, 0.1],
];

/**
 * How long a ripple takes (ms). kind 'game': LaunchingGame (366.67 ms a
 * degree); 'image': CustomImageRipple / RippleBack (166.67 ms a degree).
 */
export function rippleDuration(degree, kind = 'game') {
  return degree * (kind === 'game' ? 366.66668 : 166.66667) + 300;
}

/** The progress the shader gets for time t (0..1): 1 - 0.2q - 0.65q^3 - 0.15q^4, q = (1 - t)^2. */
export function rippleProgress(t) {
  const q = (1 - t) * (1 - t);
  const q2 = q * q;
  return Math.max(0, 1 - 0.2 * q - 0.65 * q * q2 - 0.15 * q2 * q2);
}

/** How far the new picture is in (0..1) at distance d (in screen widths) from the origin. */
export function rippleWeight(d, P, degree) {
  const s = ROWS[degree][0];
  const ss = (x) => {
    const c = Math.min(1, Math.max(0, x));
    return c * c * (3 - 2 * c);
  };
  return ss(1.05 * (1 - ss(1 + (Math.SQRT2 * d - P * (1 + s)) / s)));
}

/** The splash's zoom: 1 / (1 + 0.05 easeInOutQuad(t / 12 s)), t from the ripple's end. */
function bgScale(ms) {
  const x = Math.min(1, ms / 12000);
  const e = x < 0.5 ? 2 * x * x : 1 - ((2 - 2 * x) * (2 - 2 * x)) / 2;
  return 1 / (1 + 0.05 * e);
}

/** The animation speed setting (--spd: durations are multiplied by it). */
export const rippleSpeed = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--spd')) || 1;

let support = null;
/** WebGL2 is there (else the callers fall back to their CSS waves). */
export function rippleSupported() {
  if (support === null) {
    try {
      const gl = document.createElement('canvas').getContext('webgl2');
      support = !!gl;
      if (gl) {
        const lose = gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      }
    } catch {
      support = false;
    }
  }
  return support;
}

/** A canvas of w x h with draw(ctx) on it. */
export function layer(w, h, draw) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  const ctx = c.getContext('2d');
  draw(ctx, c.width, c.height);
  return c;
}

/** Draw a picture as object-fit: cover into the box (pos: object-position as fractions). */
export function drawCover(ctx, src, box, posX = 0.5, posY = 0.5) {
  const sw = src.naturalWidth || src.videoWidth || src.width;
  const sh = src.naturalHeight || src.videoHeight || src.height;
  if (!sw || !sh) return;
  const k = Math.max(box.w / sw, box.h / sh);
  const w = sw * k;
  const h = sh * k;
  ctx.drawImage(src, box.x + (box.w - w) * posX, box.y + (box.h - h) * posY, w, h);
}

/**
 * Load a picture (null if it can't be). timeout: the BG layer waits 680 ms
 * for a transition's picture before it gives up on it.
 */
export function loadImage(url, timeout = 680) {
  if (!url) return Promise.resolve(null);
  const src = window.appUrl ? window.appUrl(url) : url;
  const deadline = performance.now() + timeout;
  const attempt = (u) =>
    new Promise((resolve) => {
      const rem = deadline - performance.now();
      if (rem <= 0) return resolve(null);
      const img = new Image();
      img.decoding = 'async';
      // (The art's folder allows it: a WebGL texture can't come from a tainted canvas.)
      if (!u.startsWith('data:')) img.crossOrigin = 'anonymous';
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(v);
      };
      const t = setTimeout(() => finish(img.complete && img.naturalWidth ? img : null), rem);
      img.src = u;
      img.decode().then(
        () => finish(img),
        () => finish(img.complete && img.naturalWidth ? img : null)
      );
    });
  return attempt(src).then((img) => {
    if (img) return img;
    const alt = window.appFallbackUrl ? window.appFallbackUrl(src) : null;
    return alt ? attempt(alt) : null;
  });
}

export class Ripple {
  /** canvas: sized to its box (device pixels). */
  constructor(canvas) {
    this.canvas = canvas;
    const r = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round((r.width || window.innerWidth) * dpr));
    canvas.height = Math.max(1, Math.round((r.height || window.innerHeight) * dpr));
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
    this.gl = gl;
    this.raf = 0;
    this.rate = 1;
    if (!gl) return;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    const vs = sh(gl.VERTEX_SHADER, VS);
    const fs = sh(gl.FRAGMENT_SHADER, FS);
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    gl.useProgram(p);
    this.u = {};
    for (const n of ['uOld', 'uNew', 'uRes', 'uOrigin', 'uOpacity', 'uP', 'uPP', 'uSmooth', 'uRatio', 'uScale', 'uSwirl', 'uFish', 'uStandIn', 'uSplash', 'uBgScale']) this.u[n] = gl.getUniformLocation(p, n);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(p, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.uniform1i(this.u.uOld, 0);
    gl.uniform1i(this.u.uNew, 1);
    this.tex = [gl.createTexture(), gl.createTexture()];
    this.standIn = [true, true];
    this.set(0, null);
    this.set(1, null);
    this.origin = [0.5, 0.5];
    this.degree = DEGREE.normal;
  }

  get ok() {
    return !!this.gl;
  }

  /** A full-screen picture (canvas / img / video, already framed) for 0 old or 1 new; null: transparent (what's behind shows). */
  set(i, src) {
    const gl = this.gl;
    if (!gl) return;
    gl.activeTexture(gl.TEXTURE0 + i);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[i]);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if (src) {
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      } catch {
        // (A picture it may not read: what's behind shows instead.)
        src = null;
      }
    }
    if (!src) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.standIn[i] = !src;
  }

  /** One frame: progress P (rippleProgress), or the splash with its zoom. */
  draw(P, { splash = false, scale = 1, opacity = 1 } = {}) {
    const gl = this.gl;
    if (!gl) return;
    const [smooth, sf, sw, fe] = ROWS[this.degree];
    const u = this.u;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.uniform2f(u.uRes, this.canvas.width, this.canvas.height);
    gl.uniform2f(u.uOrigin, this.origin[0], this.origin[1]);
    gl.uniform1f(u.uOpacity, opacity);
    gl.uniform1f(u.uP, P);
    gl.uniform1f(u.uPP, Math.pow(Math.max(0, P), 2.2));
    gl.uniform1f(u.uSmooth, smooth);
    gl.uniform1f(u.uRatio, this.canvas.width / this.canvas.height);
    gl.uniform1f(u.uScale, sf);
    gl.uniform1f(u.uSwirl, sw);
    gl.uniform1f(u.uFish, fe);
    gl.uniform2f(u.uStandIn, this.standIn[0] ? 1 : 0, this.standIn[1] ? 1 : 0);
    gl.uniform1f(u.uSplash, splash ? 1 : 0);
    gl.uniform1f(u.uBgScale, scale);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[0]);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[1]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * Play it. origin: fractions of the canvas; degree: DEGREE; kind: see
   * rippleDuration. splash: then the launch splash's slow zoom (12 s, then it
   * holds). onFrame(P): each frame (P = the shader's progress). Resolves when
   * the ripple is over (the splash goes on until stop()).
   */
  play({ origin = [0.5, 0.5], degree = DEGREE.normal, kind = 'game', splash = false, onFrame = null } = {}) {
    this.stop();
    this.origin = origin;
    this.degree = degree;
    const dur = rippleDuration(degree, kind) * rippleSpeed();
    return new Promise((resolve) => {
      if (!this.gl) return resolve();
      let last = performance.now();
      // (The BG layer counts frames: elapsed starts at one frame's time.)
      let t = 1000 / 60;
      let splashT = -1;
      const tick = (now) => {
        const dt = Math.max(0, Math.min(100, now - last)) * this.rate;
        last = now;
        if (splashT < 0) {
          const p = Math.min(1, t / dur);
          const P = rippleProgress(p);
          this.draw(P);
          if (onFrame) onFrame(P);
          if (p >= 1) {
            resolve();
            if (!splash) return (this.raf = 0);
            splashT = 1000 / 60;
          } else t += dt;
        } else {
          this.draw(1, { splash: true, scale: bgScale(splashT) });
          if (splashT >= 12000) return (this.raf = 0);
          splashT += dt;
        }
        // Keep the short ripple at display rate. The slow 12 s zoom only
        // needs about 60 draws/s, even while a game starts on a 360 Hz PC.
        if (splashT < 0) this.raf = requestAnimationFrame(tick);
        else this.splashTimer = setTimeout(() => {
          this.raf = requestAnimationFrame(tick);
        }, 15);
      };
      this.raf = requestAnimationFrame(tick);
      this.done = resolve;
    });
  }

  /** The ripple's end was asked for early (EndTransition): it runs at twice the speed. */
  hurry() {
    this.rate = 2;
  }

  stop() {
    clearTimeout(this.splashTimer);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.rate = 1;
    if (this.done) this.done();
    this.done = null;
  }

  destroy() {
    this.stop();
    const gl = this.gl;
    if (gl) {
      this.tex.forEach((t) => gl.deleteTexture(t));
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    }
    this.gl = null;
  }
}

/** A CSS mask that keeps what the ripple hasn't reached yet (for things over the old picture). */
export function rippleMask(origin, P, degree, w, h) {
  const ox = origin[0] * w;
  const oy = origin[1] * h;
  const far = Math.hypot(Math.max(ox, w - ox), Math.max(oy, h - oy));
  const stops = [];
  for (let i = 0; i <= 16; i++) {
    const px = (far * i) / 16;
    const a = 1 - rippleWeight(px / w, P, degree);
    stops.push(`rgba(0,0,0,${a.toFixed(3)}) ${px.toFixed(1)}px`);
  }
  return `radial-gradient(circle at ${ox.toFixed(1)}px ${oy.toFixed(1)}px, ${stops.join(', ')})`;
}

// SPDX-License-Identifier: AGPL-3.0-only
// One palette shared by the picker, background light and both particle passes.
export const DEFAULT_COLORS = ['#101527', '#94BDFF', '#FC9AAA', '#72DFC6', '#81AEFF'];

export function designColors(settings) {
  return DEFAULT_COLORS.map((fallback, i) => {
    const value = settings?.designColors?.[i];
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toUpperCase() : fallback;
  });
}

export function rgb(hex) {
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
}

export function hsv(hex) {
  const [r,g,b] = rgb(hex);
  const v = Math.max(r,g,b);
  const d = v - Math.min(r,g,b);
  const sector = !d ? 0 : v === r ? (g-b)/d : v === g ? 2+(b-r)/d : 4+(r-g)/d;
  return [(sector * 60 + 360) % 360, v ? 100*d/v : 0, v*100];
}

export function toHex([h,s,v]) {
  const channel = (n) => {
    const k = (n + h / 60) % 6;
    const c = v/100 * (1 - s/100 * Math.max(0, Math.min(k, 4-k, 1)));
    return Math.round(c * 255).toString(16).padStart(2, '0');
  };
  return ('#' + channel(5) + channel(3) + channel(1)).toUpperCase();
}

export function customLight(colors, base) {
  const bg = rgb(colors[0]);
  const beam = rgb(colors[1]);
  // The chosen hue is shared by the shaft, the point source and both floor
  // projections. Keep the console's dim/high-contrast exposure and dither.
  const source = base.slice(0, 5).map((part) => beam.map(c => c ** 2.2 * Math.max(...part)));
  // Reserve headroom for white menu text on bright backgrounds.
  const scale = Math.min(1, 0.38 / Math.max(...bg));
  return [...source, bg.map(c => (c * scale) ** 2.2), ...base.slice(6)];
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// The PS5's Explore (Welcome Hub) backgrounds, when this copy has them:
// scripts/ps5-backgrounds.js makes media/ps5/ from a PS5 firmware dump (Sony's
// pictures: they stay on the PC they were made on, out of git).

let list = null;
let loaded = [];

/** The backgrounds ({ id, label, image | video, poster, thumb }), [] without them. */
export function exploreBackgrounds() {
  if (!list) {
    list = fetch('media/ps5/manifest.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => (loaded = (m && m.explore) || []))
      .catch(() => []);
  }
  return list;
}
exploreBackgrounds();

/** Those loaded so far (Settings builds its list from them). */
export function exploreBackgroundList() {
  return loaded;
}

/** The chosen background's files ({ url, video, poster }), or null for the theme's own. */
export function exploreBackground(id) {
  const b = id && loaded.find((x) => x.id === id);
  if (!b) return null;
  if (b.video) return { url: `media/ps5/${b.video}`, video: true, poster: b.poster ? `media/ps5/${b.poster}` : null };
  return { url: `media/ps5/${b.image}`, video: false, poster: null };
}

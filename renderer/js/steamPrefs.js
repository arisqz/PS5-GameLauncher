// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Aris — https://github.com/arisqz/PS5-GameLauncher

// What the Steam Store screen leaves out: the store preferences of the user's
// Steam account (mature content, excluded tags, ignored games), as Steam's own
// store reads them (store.steampowered.com/dynamicstore/userdata). Reading them
// takes a sign-in on Steam's page (steamStorePrefs.js); without one, Steam's own
// choice for visitors applies.
//
// Only plain functions here, so they can be tested without the launcher.

/** Steam's content descriptors 3 (adult only) and 4 (frequent nudity): hidden for visitors. */
export const VISITOR = Object.freeze({ descriptors: [3, 4], tags: [], ignored: [] });

const ids = (list, key) => [
  ...new Set(
    (Array.isArray(list) ? list : [])
      .map((x) => Number(x && typeof x === 'object' ? x[key] : x))
      .filter((n) => Number.isInteger(n) && n > 0)
  ),
];

/** Steam's answer as saved in the settings; null when it isn't one. */
export function parseUserData(data) {
  if (!data || !Array.isArray(data.rgExcludedContentDescriptorIDs)) return null;
  const ignored = data.rgIgnoredApps; // { appid: reason }, or [] when there are none
  return {
    descriptors: ids(data.rgExcludedContentDescriptorIDs, 'content_descriptorid'),
    tags: ids(data.rgExcludedTags, 'tagid'),
    ignored: ids(Array.isArray(ignored) ? ignored : Object.keys(ignored || {}), 'appid'),
  };
}

/** The preferences in use: the account's, else a visitor's. */
export const prefsOf = (saved) => (saved && Array.isArray(saved.descriptors) ? { ...VISITOR, ...saved } : VISITOR);

/** The same preferences give the same text (when they were read doesn't count). */
export const prefsKey = ({ descriptors, tags, ignored }) => JSON.stringify([descriptors, tags, ignored]);

/** A list's filters (IStoreQueryService) with what Steam can leave out itself. */
export function withPrefs(filters, prefs) {
  const out = { ...filters };
  if (prefs.descriptors.length) out.content_descriptors_excluded = prefs.descriptors;
  if (prefs.tags.length) out.tagids_exclude = prefs.tags;
  return out;
}

/** The items these preferences let through (the lists Steam doesn't filter, and ignored games). */
export function allowedItems(items, prefs) {
  const descriptors = new Set(prefs.descriptors);
  const tags = new Set(prefs.tags);
  const ignored = new Set(prefs.ignored.map(String));
  return (items || []).filter(
    (it) => !ignored.has(String(it.appid)) && !(it.descriptors || []).some((d) => descriptors.has(d)) && !(it.tags || []).some((x) => tags.has(x))
  );
}

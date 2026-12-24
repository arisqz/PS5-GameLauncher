// SPDX-License-Identifier: AGPL-3.0-only
// Never remove shared artwork or library entries on a launcher user change.
export function steamFilter(settings, view = {}) {
  const account = settings.profileSteamId64;
  const known = new Set(view.known);
  const others = new Set(view.others);
  const owned = new Set(view.owned);
  const expired = new Set(view.expired);
  const linked = account && view.accounts?.some(a => a.id === account);
  return g => {
    if (g.source !== 'steam') return true;
    const id = String(g.steamAppId);
    if (owned.has(id)) return true;
    if (settings.filterExpiredSteam && g.installed === false && expired.has(Number(id))) return false;
    if (!account) return true;
    if (!linked) return false;
    if (known.has(id) || g.steamLastOwner === account) return true;
    if (view.owned || others.has(id) || (g.steamLastOwner && g.steamLastOwner !== '0')) return false;
    // Keep new purchases and shared games whose owner isn't recorded yet.
    return true;
  };
}

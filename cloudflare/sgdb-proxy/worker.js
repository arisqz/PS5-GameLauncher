// SteamGridDB pass-through for PS5 Game Launcher.
//
// Lets the launcher read SteamGridDB without every user making an API key:
// the key lives here as a Worker secret (SGDB_KEY) and never ships with the
// app. Only the read-only endpoints the launcher uses are forwarded, so the
// key can't be used for anything else through this Worker.
//
//   GET /api/v2/search/autocomplete/<term>
//   GET /api/v2/games/steam/<appid>
//   GET /api/v2/{grids|heroes|logos|icons}/game/<gameId>?types=…&dimensions=…&page=…
//   GET /api/v2/{grids|heroes|logos|icons}/<assetId>
//
// Image files come straight from SteamGridDB's CDN and need no key, so they
// never pass through here.

const UPSTREAM = 'https://www.steamgriddb.com/api/v2';

const ROUTES = [
  /^\/search\/autocomplete\/[^/]{1,1000}$/,
  /^\/games\/steam\/\d{1,10}$/,
  /^\/(grids|heroes|logos|icons)\/game\/\d{1,10}$/,
  /^\/(grids|heroes|logos|icons)\/\d{1,10}$/,
];

const PARAMS = new Set(['types', 'dimensions', 'styles', 'mimes', 'nsfw', 'humor', 'epilepsy', 'page', 'limit']);
const PARAM_VALUE = /^[\w,.\-]{0,200}$/;

// How long SteamGridDB answers stay cached at Cloudflare. The cache only
// works when the Worker runs on your own domain (on *.workers.dev it is
// skipped and every request goes to SteamGridDB).
const CACHE_SECONDS = 24 * 60 * 60;

function reply(status, error, extra = {}) {
  return new Response(JSON.stringify({ success: false, errors: [error] }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

// The upstream path and a normalised query string, or null if the request
// isn't one the launcher makes.
export function route(url) {
  if (!url.pathname.startsWith('/api/v2/')) return null;
  const path = url.pathname.slice('/api/v2'.length);
  if (!ROUTES.some((r) => r.test(path))) return null;
  if (path.startsWith('/search/autocomplete/')) {
    let term;
    try {
      term = decodeURIComponent(path.slice('/search/autocomplete/'.length));
    } catch {
      return null;
    }
    if (!term.trim() || [...term].length > 200) return null;
  }
  const query = [];
  for (const [k, v] of url.searchParams) {
    if (!PARAMS.has(k) || !PARAM_VALUE.test(v)) return null;
    query.push([k, v]);
  }
  if (query.length > PARAMS.size) return null;
  query.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  // Values are plain [\w,.-] (checked above), so they go on as they are.
  const qs = query.length ? '?' + query.map(([k, v]) => `${k}=${v}`).join('&') : '';
  return { path, qs };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/health') {
      return new Response('ok', { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
    }
    if (request.method !== 'GET') return reply(405, 'Only GET requests are supported.', { allow: 'GET' });
    if (!(request.headers.get('user-agent') || '').includes('PS5GameLauncher/')) return reply(403, 'This service is only for PS5 Game Launcher.');
    const r = route(url);
    if (!r) return reply(404, 'Not found.');
    if (!env.SGDB_KEY) return reply(503, 'The artwork service is not set up yet.');

    // Per-address limit (Workers rate limiting binding, see wrangler.toml).
    if (env.LIMITER) {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      try {
        const { success } = await env.LIMITER.limit({ key: ip });
        if (!success) return reply(429, 'Too many requests. Please wait a moment.', { 'retry-after': '10' });
      } catch {
        // A limiter hiccup shouldn't take artwork down.
      }
    }

    const cache = typeof caches !== 'undefined' ? caches.default : null;
    const cacheKey = new Request(url.origin + '/api/v2' + r.path + r.qs, { method: 'GET' });
    if (cache) {
      const hit = await cache.match(cacheKey).catch(() => null);
      if (hit) return hit;
    }

    let res;
    try {
      res = await fetch(UPSTREAM + r.path + r.qs, {
        headers: { authorization: 'Bearer ' + env.SGDB_KEY, accept: 'application/json', 'user-agent': 'PS5GameLauncher-proxy/1.0' },
      });
    } catch {
      return reply(502, 'SteamGridDB could not be reached.');
    }
    // A rejected key is this Worker's problem, not the user's.
    if (res.status === 401 || res.status === 403) return reply(503, 'The artwork service is not set up correctly.');
    if (res.status === 429) return reply(429, 'SteamGridDB is busy. Please wait a moment.', { 'retry-after': res.headers.get('retry-after') || '10' });

    const body = await res.text();
    const out = new Response(body, {
      status: res.status,
      headers: {
        'content-type': res.headers.get('content-type') || 'application/json; charset=utf-8',
        'cache-control': res.ok ? `public, max-age=${CACHE_SECONDS}` : 'no-store',
      },
    });
    if (cache && res.ok) ctx.waitUntil(cache.put(cacheKey, out.clone()).catch(() => {}));
    return out;
  },
};

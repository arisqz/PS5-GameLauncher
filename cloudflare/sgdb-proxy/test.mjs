// Offline checks for worker.js: `node test.mjs` (no Cloudflare account needed).
// SteamGridDB, the edge cache and the rate limiter are all faked.
import assert from 'node:assert/strict';
import worker, { route } from './worker.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) PS5GameLauncher/1.0';
const calls = [];
let upstream = () => new Response(JSON.stringify({ success: true, data: [{ id: 1 }] }), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), auth: init?.headers?.authorization });
  return upstream(String(url));
};
const store = new Map();
globalThis.caches = {
  default: {
    match: async (req) => store.get(req.url)?.clone(),
    put: async (req, res) => void store.set(req.url, res),
  },
};
const waits = [];
const ctx = { waitUntil: (p) => waits.push(p) };
let allowed = true;
const env = { SGDB_KEY: 'secret-key', LIMITER: { limit: async () => ({ success: allowed }) } };
const get = (path, { ua = UA, method = 'GET', e = env } = {}) =>
  worker.fetch(new Request('https://proxy.example' + path, { method, headers: { 'user-agent': ua, 'cf-connecting-ip': '1.2.3.4' } }), e, ctx);
const json = async (r) => JSON.parse(await r.text());

// Routes the launcher uses go through, with the key added and the query sorted.
{
  const r = await get('/api/v2/grids/game/123?types=static&page=0&dimensions=512x512,1024x1024');
  assert.equal(r.status, 200);
  assert.deepEqual(await json(r), { success: true, data: [{ id: 1 }] });
  assert.equal(calls.at(-1).url, 'https://www.steamgriddb.com/api/v2/grids/game/123?dimensions=512x512,1024x1024&page=0&types=static');
  assert.equal(calls.at(-1).auth, 'Bearer secret-key');
  await Promise.all(waits);
}
for (const p of ['/api/v2/search/autocomplete/Portal%202', '/api/v2/games/steam/620', '/api/v2/heroes/game/5?types=static', '/api/v2/logos/77', '/api/v2/icons/game/9']) {
  assert.equal((await get(p)).status, 200, p);
}
// Unicode search terms (encoded) are fine.
assert.equal((await get('/api/v2/search/autocomplete/' + encodeURIComponent('ポケモン レジェンズ'))).status, 200);

// Cached answer: same request (any query order) doesn't reach SteamGridDB again.
{
  const n = calls.length;
  const r = await get('/api/v2/grids/game/123?dimensions=512x512,1024x1024&page=0&types=static');
  assert.equal(r.status, 200);
  assert.equal(calls.length, n);
}

// Anything else is refused before SteamGridDB is called.
{
  const n = calls.length;
  for (const p of [
    '/',
    '/api/v2/',
    '/api/v2/grids',
    '/api/v2/grids/game/abc',
    '/api/v2/grids/game/1/extra',
    '/api/v2/delete/grids/1',
    '/api/v2/grids/game/1?evil=1',
    '/api/v2/grids/game/1?types=static%26x',
    '/api/v2/search/autocomplete/%E0%A4%A',
    '/api/v2/search/autocomplete/' + 'a'.repeat(201),
    '/api/v2/search/autocomplete/%20',
    '/other',
  ]) {
    const r = await get(p);
    assert.ok(p === '/' ? r.status === 200 : r.status === 404, p + ' -> ' + r.status);
  }
  assert.equal((await get('/api/v2/logos/1', { ua: 'curl/8' })).status, 403);
  assert.equal((await get('/api/v2/logos/1', { method: 'POST' })).status, 405);
  assert.equal(calls.length, n);
}

// No key set up yet.
assert.equal((await get('/api/v2/logos/2', { e: {} })).status, 503);

// Rate limited.
allowed = false;
{
  const r = await get('/api/v2/logos/3');
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '10');
}
allowed = true;

// SteamGridDB answers: rejected key -> 503 (never 401), busy -> 429, not found passes through uncached.
upstream = () => new Response('{"success":false}', { status: 401 });
assert.equal((await get('/api/v2/logos/4')).status, 503);
upstream = () => new Response('{"success":false}', { status: 429, headers: { 'retry-after': '30' } });
{
  const r = await get('/api/v2/logos/5');
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '30');
}
upstream = () => new Response('{"success":false,"errors":["Game not found"]}', { status: 404, headers: { 'content-type': 'application/json' } });
{
  const r = await get('/api/v2/games/steam/999999');
  assert.equal(r.status, 404);
  assert.equal(r.headers.get('cache-control'), 'no-store');
}
upstream = () => {
  throw new Error('offline');
};
assert.equal((await get('/api/v2/logos/6')).status, 502);

// route() itself.
assert.equal(route(new URL('https://x/api/v2/games/steam/620?')).qs, '');
assert.equal(route(new URL('https://x/api/v2/games/steam/620')).path, '/games/steam/620');

console.log('worker.js: all checks passed');

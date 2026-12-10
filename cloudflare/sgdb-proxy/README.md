# SteamGridDB Worker

A small Cloudflare Worker that lets the launcher use SteamGridDB without every user creating an API key. Your own SteamGridDB key is stored in Cloudflare as a secret, so it never ships with the app or goes into git. The Worker forwards only the read-only requests the launcher makes: search, the Steam ID lookup, and listing grids, heroes, logos and icons. Everything else is refused.

The images themselves download straight from SteamGridDB's CDN, which needs no key, so they never go through the Worker.

## Setup (about 5 minutes)

You need a free Cloudflare account and your SteamGridDB API key (steamgriddb.com › Preferences › API).

1. Sign in to Cloudflare from this folder. A browser window opens.

   ```powershell
   npx wrangler login
   ```

2. Deploy the Worker. Wrangler prints its address, something like `https://ps5-launcher-sgdb.<your-subdomain>.workers.dev`.

   ```powershell
   npx wrangler deploy
   ```

3. Store your SteamGridDB key as a secret. Paste the key when asked.

   ```powershell
   npx wrangler secret put SGDB_KEY
   ```

4. Check it works. This should print JSON with `"success":true`:

   ```powershell
   curl.exe -A "PS5GameLauncher/1.0" https://ps5-launcher-sgdb.<your-subdomain>.workers.dev/api/v2/games/steam/620
   ```

5. Put the address (without a trailing slash) into `PROXY` in `src-tauri/src/sgdb.rs` and rebuild the launcher. For a quick try without rebuilding, set the `PS5L_SGDB_PROXY` environment variable to the address before starting the launcher.

### Without the command line

In the Cloudflare dashboard: Workers & Pages › Create › Create Worker, name it, Deploy, then Edit code and paste in `worker.js`. Then go to Settings › Variables and Secrets, add a secret named `SGDB_KEY` holding your key, and deploy again. The rate limit in `wrangler.toml` only applies when you deploy with wrangler. Without it the Worker runs fine but has no per-address limit.

## Things to know

- **The address is public.** Anyone who finds it can use it, but only for the same read-only requests, and the Worker refuses requests without the launcher's user agent. It can't change anything on your SteamGridDB account. If it's ever abused, delete the Worker or replace the secret with a new key (`npx wrangler secret put SGDB_KEY` again).
- **Limits.** The free Workers plan allows 100,000 requests a day. A full artwork refresh costs about 6 requests per game. Past the daily limit, requests fail until the next day (UTC); nothing is charged. Users who added their own key in the launcher don't use the Worker at all.
- **Rate limit.** Each address gets 600 requests a minute (`wrangler.toml`). When it's hit, the launcher waits and tries again.
- **Caching.** Answers are cached for a day, but Cloudflare's cache only works when the Worker runs on your own domain (Settings › Domains & Routes › Add › Custom domain). On `workers.dev` every request goes to SteamGridDB, which is fine for a small number of users.
- **Logs.** `npx wrangler tail` shows live requests if something looks wrong.

## Testing

`node test.mjs` checks the Worker offline, with SteamGridDB, the cache and the limiter faked. No Cloudflare account is needed.

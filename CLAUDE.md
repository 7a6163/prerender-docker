# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Docker packaging of the upstream `prerender` service (headless Chromium renderer for crawlers) with Redis/Valkey caching plus a custom request-deduplication layer. Application code is `server.js` (middleware chain) and `url-normalize.js` (tracking-parameter stripping).

## Commands

```bash
docker compose up -d --build       # run service (prerender + valkey) on :3000
docker compose logs -f prerender   # logs; "Started Chrome" = ready
curl http://localhost:3000/render?url=http://example.com
docker compose exec valkey valkey-cli del 'example.com'   # invalidate cache; DELETE /render is NOT routed upstream

npm test                  # unit + integration (node:test runner)
npm run test:unit         # needs Redis reachable at REDIS_URL
npm run test:integration  # needs the service running on PRERENDER_URL (default localhost:3000)
npm run test:scenarios    # drives docker compose itself: recreates the prerender container per suite, one file at a time
npm run test:coverage     # in-process coverage (url-normalize.js only - see below)
node --test test/unit/redis-lock.test.js     # single file
node --test --test-name-pattern="cache" 'test/unit/**/*.test.js' 'test/integration/**/*.test.js'   # single test by name
```

Never glob `test/**` for ad-hoc runs: it pulls in `test/scenarios`, which recreate containers and must run with `--test-concurrency=1`.

Tests use Node's built-in runner (`node:test` + `node:assert` + `fetch`): no devDependencies, no build step, no linter. `server.js` has **no in-process coverage**: requiring it starts Chrome, so its lock, wait, limit and cooldown logic are covered behaviourally: happy paths by `test/integration`, and the `503`/`404`/`429`/client-disconnect/timeout paths by `test/scenarios`, which recreate the container with the environment each one needs. Anything only reachable with different startup configuration belongs in `scenarios`. Test globs must stay quoted in `package.json` (`node --test <dir>` treats a directory as a module to load). Integration tests render public `httpbin.org`/`example.org`, so they fail offline and fail against a service with `ALLOWED_DOMAINS` set. Unit tests need Redis reachable, which `compose.yml` does not publish.

CI (`.github/workflows/test.yml`) runs only unit tests, coverage, `npm audit --omit=dev` and `docker build`. Integration and scenarios stay out of CI on purpose; run `npm test && npm run test:scenarios` with the stack up before a release.

`PRERENDER_URL` and `REDIS_URL` steer the tests. Runtime config is documented in `.env.example` / `compose.yml` / README.

## Why a render takes as long as it does

Upstream decides a page is rendered when nothing has been in flight for `WAIT_AFTER_LAST_REQUEST`. Chat widgets, video embeds and payment iframes never reach that state, so a page carrying one costs the full `PAGE_LOAD_TIMEOUT` every time, and a *blocking* script that hangs can stop the page's own JavaScript from running. `BLOCK_HOSTS` exists for this; `LOG_REQUESTS=true` plus the awk in README's "Pages that never finish loading" names the offenders. For a never-ending request to the page's own origin, the fix is `window.prerenderReady` in the page. Suspect this before suspecting CPU: the symptom is `page timed out` in the log.

A timed-out render returns partial HTML. `compose.yml` sets `TIMEOUT_STATUS_CODE=503` so it is not cached (upstream default `200` caches the shell for `PAGE_TTL`), and `TIMEOUT_COOLDOWN` stops the URL being re-rendered on every hit.

## Architecture

Request flow through `server.js` middleware, in registration order (order is load-bearing):

1. **Domain filter** (`whitelist` when `ALLOWED_DOMAINS` is set, otherwise the empty `blacklist`): must stay first, so a refused URL never takes a lock, a render slot or a cache lookup. The whitelist plugin `404`s *everything* when `ALLOWED_DOMAINS` is empty, hence the conditional.
2. **URL canonicalisation** (`url-normalize.js`): strips tracking query parameters and rewrites `req.prerender.url`. Must run before dedup, because lock key, cache key and render all derive from that URL. `STRIP_QUERY_PARAMS` unset = built-in list; empty = strip nothing (hence not a `||` fallback).
3. **Dedup middleware** (`requestReceived`):
   - cache key exists in Redis → `next()` immediately, no lock;
   - `prerender:timeout:<key>` exists → `503` + `Retry-After` (timeout cooldown);
   - else `SET lockKey <reqId> NX EX LOCK_TTL`. The winner checks `currentRenders >= MAX_CONCURRENT_RENDERS` *after* taking the lock (releasing it and returning `503` if over), so the limit only rejects requests that would start a new render. Gating earlier made duplicates 503 instead of waiting, which switched dedup off under load;
   - losers poll cache+lock in one pipelined round trip every 200ms and `next()` into the cache plugin once it is filled, so they get 200 rather than 429. They stop early if the lock disappears with the cache still empty, if the client disconnects (`req.destroyed`, polled, because `close` fires on healthy requests too), and after `MAX_WAIT_MS` (deliberately far below `LOCK_TTL`) return `429` + `Retry-After: 5`;
   - any Redis error falls through to `next()` (fail-open).
4. `sendPrerenderHeader` (the `X-Prerender: 1` loop guard `nginx.conf.example` relies on) → `httpHeaders` → `removeScriptTags` → `browserForceRestart` (needed because waiters in the dedup loop keep upstream's idle-restart from ever firing).
5. `prerender-redis-cache-ng`: serves/stores the rendered HTML. **Must stay last.** `pageLoaded` hooks fire in registration order, so anything after it changes the response without changing what was cached (script tags, `prerender-status-code` meta). Its `requestReceived` cache read still short-circuits before rendering.

The same middleware's `beforeSend` records the timeout cooldown key when `req.prerender.tab.prerender.timedout`, then releases the lock via a Lua compare-and-delete against the token stored at acquire time, so a render that outlived `LOCK_TTL` cannot delete the next request's lock. It decrements `currentRenders` *before* the Redis call, so a throw cannot leak the slot. The cache write happens in `pageLoaded`, before `beforeSend`, which is why "lock gone, cache empty" reliably means the render failed.

Things that bite:

- **Cache key duplication.** Dedup computes the key as `url.replace(/^https?:\/\//, '')` to match `prerender-redis-cache-ng`'s protocol-agnostic scheme; lock and timeout keys derive from it. If the library changes its key format, the cache-hit shortcut and waiting path silently stop working.
- **"Key exists" means cache hit.** An entry the plugin cannot decode (e.g. zstd entries read by a pre-5.26.0 image) bypasses both dedup and `MAX_CONCURRENT_RENDERS`. Rolling back below 5.26.0, or mixing versions on one Redis, needs `flushdb` (README, "Rolling back").
- **`currentRenders` is per-process.** The lock is cluster-wide; the concurrency limit is not. Real limit = `MAX_CONCURRENT_RENDERS × replicas`.
- **Locks only release in `beforeSend`.** A request that dies before that holds the lock until `LOCK_TTL` expires. Keep `LOCK_TTL` above `PAGE_LOAD_TIMEOUT`.
- **`chromeFlags` replaces upstream's defaults entirely**, so `--remote-debugging-port=9222` must stay in `server.js`.
- **The Dockerfile copies source files by name** (`server.js`, `url-normalize.js`). A new source file needs adding to that `COPY` line or it breaks only inside the container.

## Versioning / release

Versions are this image's own (still `5.x` so published `:5` tags keep resolving); upstream `prerender` stopped at 5.21.6 and is pinned exactly in `package.json`. Bump `package.json` and `CHANGELOG.md` *before* tagging: the `v5.25.0` tag was once cut one commit early and its image reports the wrong version. Pushing a `v*.*.*` tag triggers `.github/workflows/docker-build-and-push.yml` (linux/amd64+arm64 to GHCR and Docker Hub).

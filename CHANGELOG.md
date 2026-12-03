# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [5.27.2] - 2026-12-03

### Fixed
- Every `http://` URL rendered as a `307` since 5.27.0. Chromium 158 upgrades http navigations to https by itself, and upstream returns that internal redirect as the page's status. The `--disable-features=HttpsUpgrades` flag no longer does anything, so the image now turns the upgrade off with a Chromium policy (`HttpsUpgradesEnabled: false`, `HttpsOnlyMode: disallowed`). In production only already-cached pages were being served

## [5.27.1] - 2026-12-03

### Security
- Dependency advisories published after 5.26.0 shipped, and the reason the 5.27.0 `Test` run failed `npm audit`: `proxy-addr` 2.0.8 (critical, GHSA-jqcg-44mw-7w3h), `body-parser` 1.20.9, `compression` 1.8.2, `ws` 7.5.14 (high) and `qs` 6.17.1 (moderate). The `ws`, `qs` and `body-parser` override floors are raised so the lockfile cannot fall back below them

### Changed
- `srsltid`, `ldtag_cl`, `gad_source` and `gad_campaignid` are stripped by default. In a day of production logs they were the four most common query parameters on renders - Google Merchant's `srsltid` alone was 113 of 1,516 - so each one was a separate render and cache entry for a page already cached

## [5.27.0] - 2026-12-03

### Changed
- The image now ships Chromium 158 (the README said 152). Chromium is unpinned and comes from Alpine's repository at build time, so every release picks up the browser's security fixes; the README no longer names a fixed version

### Security
- `nginx.conf.example` adds a `default_server` that drops unknown `Host` headers. The render URL is built from `$host`, and the only server block was the default for every Host, so a crawler user agent with `Host: 169.254.169.254` (or any internal name) made this service fetch it from the public internet whenever `ALLOWED_DOMAINS` was unset
- Caller-supplied render options (`javascript`, `renderType`, `userAgent`, `followRedirects`, `width`, `height`, `fullpage`) are ignored. The cache key is the URL alone, so anything that could reach port 3000 could store an altered page - injected script output, or a PNG - and have it served to every crawler for `PAGE_TTL`
- `nginx.conf.example` rate-limits renders per client address (`limit_req`, 5r/s, burst 20, `429`): anyone can claim a crawler user agent, and each distinct URL costs a render and a cache entry that can evict real pages

## [5.26.0] - 2026-09-18

### Changed
- Upgraded `prerender-redis-cache-ng` to 2.0.0, which compresses cache entries with zstd instead of gzip. On a page from the site this serves, the stored payload went from 18,660 bytes under gzip to 17,758 under zstd, and decompression on a cache hit is roughly half the cost. **No flush and no migration**: verified by hand-writing a gzip-era entry and a pre-compression plain-JSON entry into Redis and confirming 2.0.0 serves both, because the read path sniffs magic bytes for all three eras. The plugin now requires Node >= 22.15.0, where `node:zlib` gained zstd; the image is on 26
- **Rolling back from this version needs a cache flush.** 5.25.x cannot read zstd, and because deduplication treats an existing key as a cache hit and skips the lock, an unreadable entry makes every request for that URL render on its own, outside `MAX_CONCURRENT_RENDERS`. Same for 5.25.x and 5.26.x replicas sharing one Redis during a rolling update. `valkey-cli flushdb` before rolling back; see README, "Rolling back". (Note added after release - the original entry claimed no flush was ever needed, which is only true going forward)

## [5.25.1] - 2026-09-11

### Fixed
- `package.json` reports 5.25.1. The `v5.25.0` tag was cut one commit before the version bump, so the published `5.25.0` image carries the 5.25.0 code while reporting `5.24.0` - which breaks the deployment check of asking the container what it is. The tag is left where it is rather than moved, because its image is already published

### Changed
- README documents `window.prerenderReady`, which is the only way out for a page whose never-ending request goes to its own origin - `BLOCK_HOSTS` cannot help there. Once the page sets the flag, upstream captures a second later without waiting for network idle. Measured on a page holding a request that never finishes: 15.16s without the signal, 1.60s with it

## [5.25.0] - 2026-09-11

### Added
- `TIMEOUT_STATUS_CODE=503` in `compose.yml`: a render that hits `PAGE_LOAD_TIMEOUT` returns whatever the page had reached, and with upstream's default status of `200` that partial capture is cached for `PAGE_TTL` and served to every crawler after it - seen in production as an empty `og:title` and an `og:image` truncated to `https:`, from HTML serialised while the page was still writing it. `503` is not a cacheable status, so the capture is discarded and the crawler is told to come back
- `TIMEOUT_COOLDOWN` (default 60s): a URL whose render just timed out is refused with `503` and `Retry-After` instead of being rendered again. `TIMEOUT_STATUS_CODE=503` stopped the partial capture being cached, but that also removed the only thing throttling the next attempt - every crawler hit would have taken a render slot for the whole `PAGE_LOAD_TIMEOUT` and starved the URLs that render fine
- `.github/workflows/test.yml`: unit tests, coverage, `npm audit --omit=dev` and `docker build` on every push and pull request. The integration and scenario tiers stay out of CI on purpose - one needs the public internet, the other recreates containers
- `test/scenarios/timeout-cooldown.test.js`, covering the timeout path end to end: a 5xx that is not cacheable, `Retry-After`, nothing written to the cache, and a retry refused in under a second instead of paying another `PAGE_LOAD_TIMEOUT`

### Fixed
- The concurrency `503` now carries `Retry-After`, which only the `429` did. `nginx.conf.example` claimed both had it
- `BLOCK_HOSTS` accepts a pasted URL, not just a hostname: the log recipe that finds the offenders prints URLs, and Chrome silently ignores a malformed resolver rule - so the mistake would have looked like the setting doing nothing. The recipe now prints hostnames, aggregated, so one widget with a cache-buster in its poll URL is one line rather than many
- `test:watch` and the single-test example in `CLAUDE.md` no longer match `test/scenarios`, which recreated containers three times in parallel on every file save
- Scenario suites pass `--no-deps`, so recreating the prerender container no longer restarts valkey. Wiping the keyspace made the "no lock was taken" and "nothing was cached" assertions pass whether or not the code was correct
- `restoreDefaults()` waits for Chrome, instead of returning while the container is still booting and leaving the next suite to fail on connection refused
- The scenario helper encodes the target URL, so a test URL with more than one query parameter is no longer truncated at the first `&`

## [5.24.0] - 2026-09-10

### Added
- `BLOCK_HOSTS`: hosts Chrome must not reach, mapped to `127.0.0.1` in the browser so their connections are refused instead of hanging. A page counts as rendered once nothing has been in flight for `WAIT_AFTER_LAST_REQUEST`, and chat widgets, video embeds and payment iframes never allow that - one of them on the page means every render burns the whole `PAGE_LOAD_TIMEOUT`, and a blocking script that hangs can stop the page's own JavaScript running, so the cached HTML is a shell. Measured against a host that accepts connections and never answers: 8.20s and missing content unblocked, 0.78s and correct content blocked
- `test/scenarios`: a test tier that drives `docker compose` itself, so the paths reachable only with different startup configuration are covered automatically instead of by hand. It asserts that `MAX_CONCURRENT_RENDERS` refuses a new URL with `503` while still serving a duplicate of a render already in flight, that `ALLOWED_DOMAINS` `404`s an unlisted host without taking a lock or writing a cache entry, that a waiting request gives up after `MAX_WAIT_MS` rather than `LOCK_TTL`, and that it stops polling when its client disconnects. Each suite recreates the prerender container with a temporary override and restores `compose.yml`'s environment afterwards; Redis is reached through `valkey-cli` in the container, so valkey is never reconfigured or exposed

## [5.23.0] - 2026-09-10

### Added
- `ALLOWED_DOMAINS`: comma-separated hostnames this service may render; everything else gets a `404` before any lock, render slot or cache lookup is spent. Unset keeps the previous permissive behaviour, because upstream's whitelist plugin `404`s everything when the list is empty - which would take a service down rather than secure it. Startup now warns when it is unset
- `prerender.sendPrerenderHeader()`: sends `X-Prerender: 1` with the page requests this service makes, which is the second loop guard in `nginx.conf.example` (without it that map never fires and loop protection rests entirely on the user agent carrying "Prerender")
- `prerender.browserForceRestart()`: recycles Chrome hourly. Upstream's other restart path only fires when no request is in flight, and requests parked in the dedup wait loop keep that set non-empty, so on a busy service Chrome was never recycled and simply grew into `mem_limit`
- `STRIP_QUERY_PARAMS`: tracking parameters are removed from the URL before it becomes a lock key, a cache key and a render. The same page arriving with different click ids was that many renders and that many cache entries, and one shared link on Facebook or LINE is enough to start it. Defaults to a built-in list (`utm_*`, `gclid`, `fbclid`, `igshid`, `ttclid`, `msclkid`, `mc_cid`, ...); set it to empty to disable. Names match case-insensitively, and parameter order and fragments (including `#!` routes) are preserved

### Changed
- Upgraded `ioredis` to 6.0.0, which requires Node 20+ and defaults to RESP3. Every call this service makes was checked against valkey 9.1.0 under RESP3 first and returns exactly what it did under RESP2: `SET NX` gives `"OK"`/`null`, `EXISTS` gives `1`/`0`, `EVAL` gives a number, and `pipeline().exec()` still gives `[[null, value], ...]` - the shape the wait loop destructures
- Port 3000 is published on `127.0.0.1` instead of every interface. The endpoint renders whatever URL it is handed, so anything that could reach it could read internal HTTP services through it and have the result cached for `PAGE_TTL` (demonstrated against a container with no published ports)
- The domain filter now runs first in the plugin chain. It sat after deduplication and the cache, so a rejected URL still took a lock and a render slot, and a rejected URL that was already cached was served before the filter could refuse it
- Valkey runs with `--maxmemory 1gb --maxmemory-policy allkeys-lru` and its own `mem_limit`. Cache entries are whole rendered pages (~2MB for a large article) kept for `PAGE_TTL`, and the default unbounded/`noeviction` pair ends with writes failing, which stops the cache being written at all - the exact state `MAX_WAIT_MS` exists to bound
- Valkey has a healthcheck and `prerender` waits for it, instead of starting alongside it and serving the first requests through the dedup layer's fail-open path
- Valkey is started with `valkey-server` rather than the `redis-server` compatibility symlink
- Upgraded `prerender-redis-cache-ng` to 1.2.0, which gzips cache entries. On a real page from the site this serves, one entry went from 163,896 bytes of Redis memory to 20,560 - and to 14,416 once the plugin ordering fix below stopped the script tags being stored too. Reads detect gzip by its magic bytes, so entries written by earlier versions stay readable and age out through their TTL. `PAGE_COMPRESS=0` stores plain JSON

### Fixed
- The cache plugin is now registered last, so cached entries are what actually gets sent. It sat before `removeScriptTags` and `httpHeaders`, whose `pageLoaded` hooks run in registration order, so entries were stored with the script tags still in them and with the status code read from the response rather than from `<meta name="prerender-status-code">`. A crawler got script-free HTML from the render that filled the cache and script-laden HTML from every hit after it — measured on a real page: 0 script tags versus 38, and 77KB versus 126KB

## [5.22.1] - 2026-09-10

### Changed
- Upgraded `prerender-redis-cache-ng` to 1.1.0: its Redis client now reconnects indefinitely instead of giving up after 10 attempts (which left the process permanently cacheless, so every deduplicated request waited out `MAX_WAIT_MS` and then 429'd), bodyless responses such as 204/301/410 are cached instead of throwing in `pageLoaded`, and pattern invalidation deletes per `SCAN` batch with `UNLINK`. The cache key format is unchanged, which matters because `server.js` derives its lock key from the same normalisation

## [5.22.0] - 2026-09-10

### Added
- `nginx.conf.example`: a working crawler-detecting front end, with the user-agent list generated from `prerender-node` 3.8.3 (107 crawlers, including GPTBot/ClaudeBot/PerplexityBot), asset paths excluded from rendering, the render-loop guard, Docker-aware upstream resolution and timeouts matched to `MAX_WAIT_MS` + `PAGE_LOAD_TIMEOUT`
- Request deduplication with Redis-based distributed locking
- Concurrent rendering limit with configurable `MAX_CONCURRENT_RENDERS`
- Environment variable configuration support
- Duplicate concurrent requests for the same URL wait for the render already in flight and are served its cached output (200), configurable via `MAX_WAIT_MS` (default 8s). A `429` with `Retry-After` is returned only if that render fails or outlasts the wait
- Lock timeout configuration via `LOCK_TTL` environment variable
- Real-time rendering progress logging
- Test suite on Node's built-in runner (unit + integration)
- `DISABLE_IMAGES` environment variable to skip image loading (measured no effect on real pages; see README)

### Changed
- Removed `package.test.json` and the `test:load` script (duplicate/dead)
- Removed the `forwardHeaders: true` option, which prerender 5.21.6 does not read (the crawler's headers were never reaching the rendered page)
- Pinned patched transitive dependencies via `overrides` (`ws` 7.5.13, `path-to-regexp` 0.1.13, `qs` 6.16.0, `body-parser` 1.20.8, `uuid` 14.0.2), clearing every `npm audit` finding
- Upgraded to Node.js 26-alpine base image
- Image installs from `package-lock.json` with `npm ci --omit=dev` instead of an unpinned `npm install --no-package-lock`, and copies dependency manifests before `server.js` so editing the server no longer invalidates the install layer
- Replaced Mocha/Chai/axios with Node's built-in test runner (`node:test` + `node:assert` + `fetch`), removing all five devDependencies (`mocha`, `chai`, `axios`, `autocannon`, `sinon`). `sinon` and `autocannon` were never imported by any test. This takes `npm audit` from 14 findings (7 high) to 0 (with the dependency overrides below), and the lockfile from 225 packages to 104
- Enhanced Redis cache with request deduplication
- Improved error handling with Redis fallback
- **Performance optimization**: Cache-hit requests now skip lock acquisition (2-4ms response time)
- Trimmed `PAGE_DONE_CHECK_INTERVAL` to 100ms and `WAIT_AFTER_LAST_REQUEST` to 300ms in `compose.yml` (upstream defaults are 500ms; 100ms was measured to save ~400ms per render but risks capturing a page mid-load)
- Added `mem_limit` sized for `MAX_CONCURRENT_RENDERS=10` (~300MB idle + ~90MB per concurrent render)
- Replaced unverified performance claims in README with measured numbers; documented that `DISABLE_IMAGES` has no measurable effect and that `DELETE` cache invalidation never worked (upstream registers no DELETE route)

### Fixed
- Render slot counter no longer leaks when Redis fails during lock release (previously drifted up until every request returned 503)
- Lock key now uses the protocol-agnostic cache key, so `http://` and `https://` variants of a URL no longer render twice
- Invalid `MAX_CONCURRENT_RENDERS` / `LOCK_TTL` values now fall back to defaults instead of silently disabling the limit
- Locks now carry the holder's request id and are released with a Lua compare-and-delete, so a render that outlives `LOCK_TTL` can no longer release the lock a later request has taken (which freed the URL for a third render and made the second one's waiters give up with 429)
- `MAX_CONCURRENT_RENDERS` no longer rejects requests that could wait for an in-flight render of the same URL, which disabled deduplication under load - the limit is now checked only after the lock is won
- Waiting requests stop polling when the client disconnects, instead of polling to the timeout and writing to a dead socket
- Waiting requests check cache and lock in one pipelined Redis round trip, and check before sleeping rather than after (was a fixed 200ms penalty on every deduplicated request)
- Prevented duplicate rendering of the same URL by concurrent requests
- Added resource protection against excessive concurrent renders
- **Cache optimization**: Eliminated unnecessary lock checks for cached content, preventing false 429 responses

## [5.21.6] - Previous Release

### Features
- Redis-backed prerender cache using prerender-redis-cache-ng
- Protocol-agnostic caching (HTTP and HTTPS share same cache)
- Chrome 142 with optimized flags for Docker
- Docker Compose setup with Valkey/Redis
- Multi-architecture support (amd64, arm64)

### Configuration
- `REDIS_URL`: Redis connection URL
- `PAGE_TTL`: Cache expiration time (default: 7 days)

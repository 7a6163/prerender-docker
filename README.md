# Containerization of the Prerender Service

This repository contains the configuration and setup to containerize the Prerender service using Docker. The service leverages **prerender** with **Redis-backed caching** (prerender-redis-cache-ng) to efficiently render JavaScript content for web crawlers.

## Features

- 🚀 **High Performance**: Chromium from Alpine's repository (current at each image build) with flags tuned for Docker
- 💾 **Redis Cache**: Persistent caching with Valkey/Redis (cache hits are ~1000x faster than a render)
- 🔄 **Protocol-Agnostic**: HTTP and HTTPS URLs share the same cache
- 🛡️ **Certificate Handling**: Configured to handle SSL certificate issues
- 🐳 **Production Ready**: Docker Compose setup with Valkey included

## Prerequisites

- Docker and Docker Compose installed on your system
- Download from [here](https://www.docker.com/)

## Quick Start

### Using Docker Compose (Recommended)

```bash
# Clone the repository
git clone https://github.com/7a6163/prerender-docker
cd prerender-docker

# Start services (Prerender + Valkey/Redis)
docker-compose up -d

# Test the service
curl http://localhost:3000/render?url=http://example.com
```

### Using Docker Image Only

Pull and run the image:

```bash
docker pull ghcr.io/7a6163/prerender
docker run -p 3000:3000 -e REDIS_URL=redis://your-redis-host:6379 ghcr.io/7a6163/prerender
```

**Note:** Without Redis, caching will not work. Use Docker Compose or provide a Redis instance.

## Usage

To use the Prerender service, access it on localhost at port 3000:

```bash
# First request (will render and cache)
curl http://localhost:3000/render?url=http://example.com

# Second request (served from cache, ~2ms)
curl http://localhost:3000/render?url=http://example.com
```

## Configuration

### Environment Variables

- `REDIS_URL`: Redis connection URL (default: `redis://localhost:6379`)
- `PAGE_TTL`: Cache expiration time in seconds (default: `86400` = 1 day, set to `0` for no expiration)
- `PAGE_COMPRESS`: Compress cache entries (default: on; set to `0`/`false`/`off`/`no` to store plain JSON). **Upgrading** never needs a cache flush: the read path sniffs magic bytes for zstd, gzip and plain JSON, so entries from older versions stay readable. **Rolling back below 5.26.0 does** - see Rolling back
- `MAX_CONCURRENT_RENDERS`: Maximum concurrent rendering processes (default: `10`)
- `LOCK_TTL`: Lock timeout in seconds for preventing duplicate renders (default: `30`; keep it above `PAGE_LOAD_TIMEOUT`, which defaults to 20s)
- `MAX_WAIT_MS`: How long a duplicate request waits for the in-flight render before returning `429` (default: `8000`)
- `ALLOWED_DOMAINS`: Comma-separated hostnames this service may render; everything else gets `404` (default: unset, meaning any URL is rendered - see Security)
- `STRIP_QUERY_PARAMS`: Query parameters removed before the URL becomes a lock, a cache key and a render (default: a built-in tracking-parameter list; set to empty to strip nothing)
- `BROWSER_FORCE_RESTART_PERIOD`: How often Chrome is recycled regardless of in-flight requests, in milliseconds (upstream default: `3600000`)
- `BLOCK_HOSTS`: Comma-separated hosts Chrome must not reach (default: none) - see Pages that never finish loading
- `TIMEOUT_STATUS_CODE`: Status code for a render that hit `PAGE_LOAD_TIMEOUT` (`compose.yml` sets `503`; unset means `200`, which caches the partial capture)
- `DISABLE_IMAGES`: Disable image loading (default: `false`). Measured no effect on real pages - see below
- `WAIT_AFTER_LAST_REQUEST`: Milliseconds to wait after the last network request before capturing (upstream default: `500`; `compose.yml` sets `300`)
- `PAGE_DONE_CHECK_INTERVAL`: Page-done polling interval in milliseconds (upstream default: `500`; `compose.yml` sets `100`)

### Rolling back

Compatibility only runs forward. 5.26.0 writes zstd; 5.25.x and earlier
(`prerender-redis-cache-ng` 1.x) cannot read it. Worse than a cache miss: this
service's deduplication treats "the key exists" as a cache hit and skips the
lock, so a key that exists but cannot be decoded bypasses both deduplication
and `MAX_CONCURRENT_RENDERS`. Every request for such a URL starts its own
render. Measured against a 5.25.1 container with one zstd entry: three
concurrent requests, three `Cache hit, skipping lock` lines, three renders -
where a readable entry costs zero renders and an absent one costs one.

So before rolling back below 5.26.0, or running 5.25.x and 5.26.x replicas
against the same Redis during a rolling update:

```bash
docker compose exec valkey valkey-cli flushdb
```

`PAGE_COMPRESS=0` on 5.26.0 makes new writes plain JSON, which every version
reads, but it does not rewrite entries that are already zstd - those still
need the flush.

### Security

This service renders whatever URL it is given, so anything that can reach port
3000 can use it to fetch arbitrary hosts - including internal services that are
not otherwise reachable - and have the result cached for `PAGE_TTL`. Two
settings keep that closed:

- `compose.yml` publishes the port on `127.0.0.1` only. If your front end is a
  container, put it on this compose network and drop the `ports` block entirely.
- `ALLOWED_DOMAINS=example.com,www.example.com` restricts rendering to your own
  hostnames; everything else gets a `404` before a lock, a render slot or a
  cache lookup is spent. Startup warns when it is unset.

The front end can reopen what the port binding closes. `nginx.conf.example`
builds the render URL from `$host`, the client's own `Host` header, so its
`default_server` catch-all is load-bearing: without it a crawler user agent plus
`Host: 169.254.169.254` has this service fetch cloud metadata, or any internal
host, from the public internet. Set `ALLOWED_DOMAINS` even behind nginx.

Render options upstream accepts on `/render` (`javascript`, `renderType`,
`userAgent`, `followRedirects`, `width`, `height`, `fullpage`) are ignored: the
cache key is the URL alone, so honouring them would store one caller's variant
for every crawler.

Note that `prerender.blacklist()` - which this service used on its own before -
does nothing at all unless `BLACKLISTED_DOMAINS` is set, so it was never a
restriction.

### URL Canonicalisation

The lock, the cache entry and the render are all per-URL, so the same page
arriving with different click ids is that many renders and that many cache
entries - one shared link on Facebook or LINE is enough to start it. Tracking
parameters are stripped before any of that: `?id=7&fbclid=abc&utm_source=fb`
becomes `?id=7`, and the two URLs share one render and one cache entry.

The default list covers `utm_*`, `gclid`/`gbraid`/`wbraid`, `fbclid`, `igshid`,
`ttclid`, `twclid`, `msclkid`, `yclid`, `li_fat_id`, `mc_cid`/`mc_eid`,
`mkt_tok`, `_hsenc` and similar. Override it with `STRIP_QUERY_PARAMS`, or set
that to empty to disable stripping. Parameter names are matched
case-insensitively; parameter order and fragments (including `#!` routes) are
preserved.

### Concurrency Control

The service implements intelligent request deduplication and concurrency management:

- **Per-URL Locking**: Only one request renders a specific URL at a time. Concurrent requests for the same URL wait for that render to finish and are then served from the cache, so crawlers get a `200` instead of an error
- **Protocol-Agnostic Locking**: `http://` and `https://` variants of a URL share one lock, matching the shared cache key
- **Global Concurrency Limit**: `MAX_CONCURRENT_RENDERS` caps renders across all URLs. It applies only to requests that would start a new render - a request that can wait for an in-flight render of the same URL is never rejected by it, or deduplication would switch off under exactly the load that motivates it. Requests that would exceed the limit receive `503`
- **Give-up Path**: A waiting request gives up with `429` and `Retry-After: 5` after `MAX_WAIT_MS` (default 8s), or as soon as the in-flight render fails without writing the cache. It also stops polling if the client disconnects

**Example:**
```
10 concurrent requests for https://example.com/product/123
  ↓
Request 1: Renders (1-2s) → Caches → Returns 200
Request 2-10: Wait (polling the cache every 200ms)
  ↓
Request 1 finishes and fills the cache
  ↓
Request 2-10: Served from cache (50ms) → 200 (one render total)
```

### Performance Optimization

#### What actually costs time

Measured on this setup (Wikipedia `/wiki/Cat`, repeated runs):

| Setting | Render time |
|---|---|
| Cache hit | **0.002-0.003s** |
| Cold render, defaults | 2.9-3.7s |
| Cold render, `DISABLE_IMAGES=true` | 2.9-3.4s (no measurable change) |
| Cold render, `WAIT_AFTER_LAST_REQUEST=100` + `PAGE_DONE_CHECK_INTERVAL=100` | **2.3-2.7s** |

`compose.yml` settles on `WAIT_AFTER_LAST_REQUEST=300` rather than the 100 that
was measured. A page whose JavaScript chains a request more than the grace
period after the previous one settles gets captured mid-load, still returns
`200`, and is therefore cached for `PAGE_TTL` - a week by default - with nothing
detecting it. The measurement above is one page; the failure mode is per-site,
so buy the last 200ms only after checking your own pages.

Two things follow:

- **Cache hit rate dominates everything else.** A hit is ~1000x faster than a
  render, so anything that improves hit rate beats anything that speeds up
  rendering.
- **`DISABLE_IMAGES` does not help.** It blocks image decoding, but the time
  goes to the upstream site's response and the page's own JavaScript. It is
  left `false` in `compose.yml`. Try it on your own pages before believing any
  number, including this one.

Trimming the two fixed waits saves ~400ms per render with no truncated
content (verified: same page, 1.93MB of HTML either way).

#### Pages that never finish loading

A page is considered rendered once no request has been in flight for
`WAIT_AFTER_LAST_REQUEST`. Some things on a page never allow that: a support
chat widget long-polls, a YouTube embed holds its connection open, a payment
iframe sits there. With one of those present, **every** render burns the whole
`PAGE_LOAD_TIMEOUT` and returns whatever the page had reached by then - and if
the offender is a blocking `<script>`, the page's own JavaScript may not have
run at all, so the cached HTML is missing the content.

Find them by turning on upstream's request log:

```yaml
- LOG_REQUESTS=true
```

then render one page and list requests that started but never finished:

```bash
docker compose logs prerender --since 3m --no-log-prefix \
  | awk '{split($4,u,"/"); h=u[3]} $2=="+"{c[h]++} $2=="-"{c[h]--} \
         END{for(h in c) if(c[h]>0) print c[h], h}'
```

That prints hostnames, aggregated - a widget whose long-poll URL carries a
cache-buster would otherwise appear once per request. `BLOCK_HOSTS` wants
hostnames, though a pasted URL is tolerated.

Feed those hosts to `BLOCK_HOSTS`, which maps them to `127.0.0.1` inside Chrome
so the connection is refused at once. None of it is content a crawler wants.

Some of them cannot be blocked. A long-poll to *your own* origin looks exactly
like the page's real data requests, and blocking that host would block the page
itself. For those, tell the renderer when the page is done instead of letting it
guess: upstream checks `window.prerenderReady`, and once the page has set it to
`true` the capture happens after `prerenderReadyDelay` (1s) **without waiting
for the network to be idle** (`prerender/lib/browsers/chrome.js`, the
`shouldWaitForPrerenderReady` branch).

Two lines in the page:

```html
<!-- in index.html, before the app boots: makes the renderer wait for the signal -->
<script>window.prerenderReady = false;</script>
```
```js
// in the app, once the content and the meta tags are in place
window.prerenderReady = true;
```

Measured on a page holding a request that never finishes:

| | Render time |
|---|---|
| No signal | 15.16s - the whole `PAGE_LOAD_TIMEOUT` |
| `window.prerenderReady` | **1.60s** |

It also fixes half-written captures at the root: the page picks the moment, so
the snapshot cannot land between the app setting `og:title` and `og:image`. Note
that a page which sets the flag to `false` and never to `true` - a JavaScript
error on the way - waits out `PAGE_LOAD_TIMEOUT` and then returns `503`; the
cool-down keeps that from being retried on every hit.

**Until a page finishes loading, a timed-out render is worse than a slow one.** It
returns whatever the page had reached - which can be a shell, or HTML caught
mid-write with a truncated attribute - and with the default status of `200` that
gets cached for `PAGE_TTL` and served to every crawler after it. `compose.yml`
sets `TIMEOUT_STATUS_CODE=503` so the partial capture is discarded instead:

| | Timed-out render returns | Cached? |
|---|---|---|
| Default | `200` with partial HTML | yes, for `PAGE_TTL` |
| `TIMEOUT_STATUS_CODE=503` | `503` | no - `503` is not a cacheable status |

Measured against a page holding one script from a host that accepts the
connection and never answers:

| | Render time | Content |
|---|---|---|
| Not blocked | 8.20s (the full `PAGE_LOAD_TIMEOUT`) | missing - the page's JS never ran |
| Blocked | **0.78s** | correct |

#### Memory

Idle is ~300MB once Chrome has settled, plus ~90MB per concurrent render
(measured: 5 concurrent renders peaked at 767MB). `MAX_CONCURRENT_RENDERS=10`
therefore implies a ceiling around 1.2GB, which is what `mem_limit` in
`compose.yml` is sized for.

### Redis Cache

The service uses **prerender-redis-cache-ng** for caching:

- **Cache Keys**: Protocol-agnostic (HTTP and HTTPS share same cache)
  - Example: Both `http://example.com` and `https://example.com` use key `example.com`
- **Cache Invalidation**: The upstream `prerender` server only registers `GET`
  and `POST` routes (`app.get('*')` / `app.post('*')` in `prerender/lib/index.js`),
  so a `DELETE /render?url=...` returns `Cannot DELETE /render` and never reaches
  the cache plugin. Invalidate directly in Redis instead:

  ```bash
  # Clear single URL (note: keys have no protocol prefix)
  docker compose exec valkey redis-cli del 'example.com/path'

  # Clear a pattern
  docker compose exec valkey redis-cli --scan --pattern 'example.com/*' \
    | xargs -r docker compose exec -T valkey redis-cli del
  ```

### Chrome Flags

Configured with flags optimized for Docker. Chromium is not pinned: each image build installs Alpine's current package (158 as of 5.27.0), so a new release picks up browser security fixes:
- `--no-sandbox`: Required for Docker
- `--disable-dev-shm-usage`: Avoid Docker's small /dev/shm
- `--disable-features=AutoupgradeMixedContent`: Prevent upgrading mixed content

The http-to-https navigation upgrade is off through a Chromium policy in the `Dockerfile`, not a flag. Without it every `http://` URL renders as a `307`.

Passing `chromeFlags` replaces upstream's default list entirely, so
`--remote-debugging-port=9222` has to stay in `server.js`.

## Architecture

```
Web Crawler → nginx (detects crawlers) → Prerender Service (Port 3000) → Chromium
                                                   ↓
                                            Redis Cache (Valkey)
```

The service renders whatever URL it is given; deciding *which* requests are
crawlers and should be rendered belongs to the layer in front of it.
`nginx.conf.example` is a working front end for that: the crawler list is
generated from `prerender-node` (the only part of upstream still maintained,
and the list that keeps up with LLM crawlers such as GPTBot, ClaudeBot and
PerplexityBot), assets are excluded from rendering, and the timeouts match this
service's `MAX_WAIT_MS` and `PAGE_LOAD_TIMEOUT`.

Two entries in it are load-bearing:

- `"~*Prerender" 0` must stay first in the user-agent map. This service's own
  Chromium requests pages as `<chrome ua> Prerender (+https://github.com/prerender/prerender)`,
  so without it the render fetches the page, nginx sees a crawler again, and the
  request loops until `MAX_CONCURRENT_RENDERS` is exhausted.
- The URL is passed in path form (`rewrite .* /$scheme://$host$request_uri?`),
  not as `/render?url=...`. Building the query form by hand breaks on the first
  `&` in the original query string.

Verified end to end with nginx in front of this service: a Googlebot,
ClaudeBot, GPTBot or facebookexternalhit user agent receives JavaScript-rendered
HTML, a browser user agent receives the raw SPA shell, the service's own user
agent is not re-rendered, and `data.json` is served by nginx without reaching
the renderer.

## Performance

**Cache Performance** (measured, see Performance Optimization above):
- First request (no cache): 1.1-3.7s depending on the page
- Second request (cached): 0.002-0.003s
- Cache hits are ~1000x faster, and cost no Chrome memory at all

## Docker Compose Services

The `compose.yml` includes:

1. **prerender**: The main Prerender service
   - Node.js 26-alpine
   - Chromium (Alpine package, current at build time)
   - Port: 3000

2. **valkey**: Redis-compatible cache
   - Valkey 9-alpine (Redis fork)
   - Port: 6379
   - Persistent storage with AOF

## Development

```bash
# Build locally
docker-compose build

# View logs
docker-compose logs -f prerender

# Stop services
docker-compose down
```

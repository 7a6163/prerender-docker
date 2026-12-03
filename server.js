'use strict';

const prerender = require('prerender');
const redisCache = require('prerender-redis-cache-ng');
const Redis = require('ioredis');
const { strippedParams, stripQueryParams } = require('./url-normalize');

// Build Chrome flags based on configuration
const chromeFlags = [
    '--no-sandbox',
    '--headless',
    '--disable-gpu',
    '--remote-debugging-port=9222',
    '--hide-scrollbars',
    '--disable-dev-shm-usage',
    '--disable-features=AutoupgradeMixedContent,HttpsUpgrades'
];

// Optionally disable images for faster rendering
const DISABLE_IMAGES = process.env.DISABLE_IMAGES === 'true';
if (DISABLE_IMAGES) {
    chromeFlags.push('--blink-settings=imagesEnabled=false');
    console.log('[Prerender Config] Images disabled for faster rendering');
}

// Hosts Chrome must not reach. A page is considered rendered when no request
// has been in flight for WAIT_AFTER_LAST_REQUEST, and some embeds never let
// that happen: a chat widget long-polls, a video player keeps its connection,
// a payment iframe sits there. One of those on the page means every render
// burns the whole PAGE_LOAD_TIMEOUT and returns whatever it had by then.
//
// Resolved to 127.0.0.1 inside Chrome only, so the connection is refused at
// once instead of hanging. None of it is content a crawler wants.
// Entries may be pasted straight out of the request log, which prints whole
// URLs. Chrome silently ignores a malformed rule, so a URL here would block
// nothing and the only symptom would be renders that still time out.
const toHost = (entry) => {
    if (!entry.includes('://')) return entry;
    try {
        return new URL(entry).host;
    } catch {
        return entry;
    }
};

const BLOCK_HOSTS = (process.env.BLOCK_HOSTS || '')
    .split(',')
    .map((entry) => toHost(entry.trim()))
    .filter(Boolean);

if (BLOCK_HOSTS.length) {
    chromeFlags.push(`--host-resolver-rules=${BLOCK_HOSTS.map((host) => `MAP ${host} 127.0.0.1`).join(',')}`);
    console.log(`[Prerender Config] BLOCK_HOSTS: ${BLOCK_HOSTS.join(', ')}`);
}

// forwardHeaders is deliberately absent: prerender 5.21.6 never reads it, so
// passing it only suggests the crawler's headers reach the page. They do not.
const server = prerender({
    chromeFlags,
    chromeLocation: '/usr/bin/chromium-browser'
});

// Redis client for distributed locking
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');

// Configuration from environment variables
const MAX_CONCURRENT_RENDERS = parseInt(process.env.MAX_CONCURRENT_RENDERS, 10) || 10;
const LOCK_TTL = parseInt(process.env.LOCK_TTL, 10) || 30;
const WAIT_INTERVAL = 200; // how often a waiting request re-checks the cache
const MAX_WAIT_MS = parseInt(process.env.MAX_WAIT_MS, 10) || 8000;
// How long a URL whose render timed out is refused without trying again. A
// page that hangs cannot be cached (TIMEOUT_STATUS_CODE is not a cacheable
// status), so without this every crawler hit would re-render it, hold a render
// slot for the whole PAGE_LOAD_TIMEOUT and starve the URLs that do work.
const TIMEOUT_COOLDOWN = parseInt(process.env.TIMEOUT_COOLDOWN, 10) || 60;

// Track current rendering count
let currentRenders = 0;

// Release a lock only if this request still holds it. A render that outlives
// LOCK_TTL lets the next request take the lock, and an unconditional DEL would
// release that one - freeing the URL for a third render while the second is
// still going, and leaving its waiters to see "lock gone, cache empty" and 429.
const RELEASE_LOCK = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`;

console.log(`[Prerender Config] MAX_CONCURRENT_RENDERS: ${MAX_CONCURRENT_RENDERS}`);
console.log(`[Prerender Config] LOCK_TTL: ${LOCK_TTL}s`);
console.log(`[Prerender Config] MAX_WAIT_MS: ${MAX_WAIT_MS}ms`);
console.log(`[Prerender Config] TIMEOUT_COOLDOWN: ${TIMEOUT_COOLDOWN}s`);

// Domain filter first, before anything else in the chain: a URL we will not
// serve should not take a lock, spend a render slot, or even be looked up in
// the cache. Registering the whitelist unconditionally would 404 everything
// when ALLOWED_DOMAINS is unset, which takes the service down rather than
// securing it - so an unset list keeps the (empty, permissive) blacklist.
server.use(process.env.ALLOWED_DOMAINS ? prerender.whitelist() : prerender.blacklist());

if (process.env.ALLOWED_DOMAINS) {
    console.log(`[Prerender Config] ALLOWED_DOMAINS: ${process.env.ALLOWED_DOMAINS}`);
} else {
    console.warn('[Prerender Config] ALLOWED_DOMAINS is unset: this service will render ANY URL it is given. Set it, and do not expose port 3000 beyond your own front end.');
}

// Canonicalise the URL before anything downstream derives a key from it: the
// lock, the cache entry and the render are all per-URL, so one page arriving
// with a dozen different click ids would otherwise be a dozen renders.
const STRIPPED_PARAMS = strippedParams(process.env.STRIP_QUERY_PARAMS);
console.log(`[Prerender Config] STRIP_QUERY_PARAMS: ${STRIPPED_PARAMS.length} parameters`);

server.use({
    requestReceived: (req, res, next) => {
        const canonical = stripQueryParams(req.prerender.url, STRIPPED_PARAMS);

        if (canonical !== req.prerender.url) {
            console.log(`[Prerender] Stripped tracking parameters: ${req.prerender.url} -> ${canonical}`);
            req.prerender.url = canonical;
        }

        // Upstream honours javascript/renderType/userAgent/followRedirects/...
        // from the query or a POST body, but the cache key is the URL alone, so
        // one caller's variant would be stored and served to every crawler
        Object.assign(req.prerender, {
            renderType: 'html', javascript: undefined, userAgent: undefined,
            followRedirects: undefined, fullpage: false, width: undefined, height: undefined
        });

        next();
    }
});

// Request deduplication middleware
server.use({
    requestReceived: async function(req, res, next) {
        const url = req.prerender.url;
        const cacheKey = url.replace(/^https?:\/\//, ''); // Same format as prerender-redis-cache-ng
        const lockKey = `prerender:lock:${cacheKey}`; // Same granularity as the cache: http/https share a lock
        const timeoutKey = `prerender:timeout:${cacheKey}`;

        try {
            // Check if cached (skip lock if cache exists)
            if (await redis.exists(cacheKey)) {
                console.log(`[Prerender] Cache hit, skipping lock: ${url}`);
                next(); // Let cache middleware handle it
                return;
            }

            // A URL that just timed out is refused without a second attempt: the
            // page will hang again, and each attempt costs a render slot for the
            // whole PAGE_LOAD_TIMEOUT
            if (await redis.exists(timeoutKey)) {
                console.log(`[Prerender] Render timed out recently, refusing for now: ${url}`);
                res.setHeader('Retry-After', String(TIMEOUT_COOLDOWN));
                res.send(503, `Rendering this page timed out. Please retry after ${TIMEOUT_COOLDOWN} seconds.`);
                return;
            }

            // Try to acquire lock (NX = only set if not exists). The value is this
            // request's id so the holder can be identified at release time.
            const lockToken = req.prerender.reqId;
            const lockAcquired = await redis.set(lockKey, lockToken, 'EX', LOCK_TTL, 'NX');

            if (lockAcquired) {
                // Only a request that would start a new render is subject to the
                // concurrency limit. Checking it earlier rejected duplicates of
                // URLs already being rendered, which switched deduplication off
                // exactly when load made it worth having.
                if (currentRenders >= MAX_CONCURRENT_RENDERS) {
                    await redis.eval(RELEASE_LOCK, 1, lockKey, lockToken);
                    console.log(`[Prerender] Max concurrent renders reached (${currentRenders}/${MAX_CONCURRENT_RENDERS}), rejecting: ${url}`);
                    res.setHeader('Retry-After', '5');
                    res.send(503, `Service busy. Currently rendering ${currentRenders} pages. Please retry in a few seconds.`);
                    return;
                }

                // Lock acquired successfully, proceed with rendering
                currentRenders++;
                console.log(`[Prerender] Lock acquired (${currentRenders}/${MAX_CONCURRENT_RENDERS}), rendering: ${url}`);
                req.prerender.lockKey = lockKey;
                req.prerender.lockToken = lockToken;
                next();
                return;
            }

            // Someone else is already rendering this URL. Wait for their result and
            // serve it from the cache - crawlers throttle themselves when given a 429.
            // The cache is written (pageLoaded) before the lock is released (beforeSend),
            // so a missing lock means that render failed and nothing is coming.
            //
            // Capped by MAX_WAIT_MS rather than the lock's lifetime: nothing here can
            // tell a slow render from a holder that will never write the cache, and a
            // client waiting out a 30s lock is worse than one told to come back. The
            // cache plugin's own Redis client reconnects indefinitely as of
            // prerender-redis-cache-ng 1.1.0, so a stuck cache is no longer permanent,
            // but it can still outlast any single request.
            // ponytail: 200ms polling, switch to Redis pub/sub if waiters pile up
            console.log(`[Prerender] Already rendering, waiting for cache: ${url}`);

            for (let waited = 0; waited < MAX_WAIT_MS; waited += WAIT_INTERVAL) {
                const [[, cached], [, locked]] = await redis.pipeline().exists(cacheKey).exists(lockKey).exec();

                if (cached) {
                    console.log(`[Prerender] Cache filled while waiting (${waited}ms): ${url}`);
                    next(); // Let cache middleware serve it
                    return;
                }

                if (!locked) break; // Holder gave up without caching

                // Nothing to send a response to, so stop polling for one. Checked
                // rather than listened for: only the real req reaches a plugin, and
                // its 'close' also fires on healthy requests.
                if (req.destroyed || req.socket?.destroyed) {
                    console.log(`[Prerender] Client left while waiting (${waited}ms): ${url}`);
                    res.send(499, 'Client closed request while waiting for an in-flight render.');
                    return;
                }

                await new Promise(resolve => setTimeout(resolve, WAIT_INTERVAL));
            }

            console.log(`[Prerender] Gave up waiting for the in-flight render: ${url}`);
            res.setHeader('Retry-After', '5');
            res.send(429, 'Page is being rendered by another request. Please retry after 5 seconds.');
        } catch (err) {
            console.error(`[Prerender] Redis error for ${url}:`, err.message);
            // On Redis error, allow the request to proceed
            next();
        }
    },

    beforeSend: async function(req, res, next) {
        const url = req.prerender.url;

        // A page that never reaches network idle returns whatever it had at
        // PAGE_LOAD_TIMEOUT. With TIMEOUT_STATUS_CODE set that capture is not
        // cached, which is right - but it also means nothing throttles the next
        // attempt, so the timeout itself is recorded instead.
        if (req.prerender.tab?.prerender?.timedout) {
            const timeoutKey = `prerender:timeout:${url.replace(/^https?:\/\//, '')}`;
            res.setHeader('Retry-After', String(TIMEOUT_COOLDOWN));
            try {
                await redis.set(timeoutKey, Date.now(), 'EX', TIMEOUT_COOLDOWN);
                console.log(`[Prerender] Render timed out, refusing this URL for ${TIMEOUT_COOLDOWN}s: ${url}`);
            } catch (err) {
                console.error(`[Prerender] Failed to record the timeout for ${url}:`, err.message);
            }
        }

        // Release lock if this request holds it. Decrement first: a Redis failure here
        // must not leak the render slot, or the counter drifts up until every
        // request gets a 503.
        if (req.prerender.lockKey) {
            currentRenders--;
            console.log(`[Prerender] Lock released (${currentRenders}/${MAX_CONCURRENT_RENDERS}): ${url}`);
            try {
                const released = await redis.eval(RELEASE_LOCK, 1, req.prerender.lockKey, req.prerender.lockToken);
                if (!released) {
                    console.log(`[Prerender] Lock had expired and been taken by another request, left alone: ${url}`);
                }
            } catch (err) {
                console.error(`[Prerender] Failed to release lock for ${url}:`, err.message);
            }
        }

        next();
    }
});

// Sends X-Prerender: 1 with the page requests this service makes, which is the
// second loop guard in nginx.conf.example - without it that map never fires and
// loop protection rests entirely on the user agent carrying "Prerender".
server.use(prerender.sendPrerenderHeader());

server.use(prerender.httpHeaders());
server.use(prerender.removeScriptTags());

// Restarts Chrome hourly (BROWSER_FORCE_RESTART_PERIOD). Upstream's other
// restart path only fires when no request is in flight, and requests parked in
// the dedup wait loop keep that set non-empty, so on a busy service Chrome
// would never be recycled - it would just grow into mem_limit.
server.use(prerender.browserForceRestart());

// Registered last on purpose. pageLoaded hooks fire in registration order, so
// the cache has to be the final one or it stores something other than what
// gets sent: with it earlier, entries kept the script tags removeScriptTags
// had yet to strip and the status code httpHeaders had yet to read from
// <meta name="prerender-status-code">. A cache hit then served different HTML
// than the render that filled it. Its requestReceived (the cache read) still
// runs before any rendering starts, because the render only begins once every
// requestReceived hook has finished.
server.use(redisCache);

server.start();

/**
 * Universal Multi-Brand Catalog API Client
 * Automatic key discovery & dynamic tenant encryption.
 * Zero external dependencies (uses native Node.js crypto, https & http).
 */

const https = require('https');
const http = require('http');
const dns = require('dns');
const net = require('net');
const zlib = require('zlib');
const { URL } = require('url');
const {
    recordCacheHit,
    recordCacheMiss,
    recordOutboundMetric,
    updateUpstreamConcurrency
} = require('./perf_monitor');

const MAX_CONCURRENT_UPSTREAM = Math.max(4, Number(process.env.MAX_CONCURRENT_UPSTREAM || 24));
const MAX_UPSTREAM_QUEUE = Math.max(20, Number(process.env.MAX_UPSTREAM_QUEUE || 120));
let activeUpstreamRequests = 0;
const upstreamWaitQueue = [];

function acquireUpstreamSlot() {
    if (activeUpstreamRequests < MAX_CONCURRENT_UPSTREAM) {
        activeUpstreamRequests++;
        updateUpstreamConcurrency(activeUpstreamRequests, upstreamWaitQueue.length);
        return Promise.resolve();
    }
    if (upstreamWaitQueue.length >= MAX_UPSTREAM_QUEUE) {
        const busyErr = new Error('Upstream service temporarily unavailable. Please try again shortly.');
        busyErr.statusCode = 503;
        busyErr.isTransientError = true;
        return Promise.reject(busyErr);
    }
    return new Promise((resolve) => {
        upstreamWaitQueue.push(resolve);
        updateUpstreamConcurrency(activeUpstreamRequests, upstreamWaitQueue.length);
    });
}

function releaseUpstreamSlot() {
    if (upstreamWaitQueue.length > 0) {
        const nextResolve = upstreamWaitQueue.shift();
        updateUpstreamConcurrency(activeUpstreamRequests, upstreamWaitQueue.length);
        nextResolve();
        return;
    }
    if (activeUpstreamRequests > 0) {
        activeUpstreamRequests--;
    }
    updateUpstreamConcurrency(activeUpstreamRequests, upstreamWaitQueue.length);
}

// Persistent upstream HTTP/HTTPS connection pools eliminate repeated TCP + TLS handshakes
const upstreamHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: 64,
    maxFreeSockets: 16
});

const upstreamHttpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: 64,
    maxFreeSockets: 16
});

function decodeResponseBuffer(rawBuf, contentEncoding = '') {
    const enc = String(contentEncoding || '').toLowerCase();
    try {
        if (enc.includes('gzip')) {
            return zlib.gunzipSync(rawBuf);
        }
        if (enc.includes('deflate')) {
            return zlib.inflateSync(rawBuf);
        }
        if (enc.includes('br') && typeof zlib.brotliDecompressSync === 'function') {
            return zlib.brotliDecompressSync(rawBuf);
        }
    } catch {
        // Fall back to raw buffer if upstream mislabels encoding
    }
    return rawBuf;
}

/**
 * Shared bounded TTL + in-flight coalescing cache helper for catalog & discovery services.
 */
function createTtlCache({ ttlMs = 60000, maxSize = 200, metricName = 'catalog' } = {}) {
    const entries = new Map();
    const inFlight = new Map();

    async function getOrLoad(key, loaderFn, { bypassCache = false } = {}) {
        const disabled = bypassCache || process.env.DISABLE_CATALOG_CACHE === '1';
        if (!disabled) {
            const hit = entries.get(key);
            if (hit && (Date.now() - hit.at < ttlMs)) {
                recordCacheHit(metricName);
                return hit.value;
            }
            if (inFlight.has(key)) {
                recordCacheHit(metricName);
                return inFlight.get(key);
            }
        }
        recordCacheMiss(metricName);

        const flight = Promise.resolve()
            .then(() => loaderFn())
            .then((val) => {
                if (!disabled) {
                    if (entries.size >= maxSize) {
                        const oldestKey = entries.keys().next().value;
                        entries.delete(oldestKey);
                    }
                    entries.set(key, { value: val, at: Date.now() });
                }
                return val;
            })
            .finally(() => {
                inFlight.delete(key);
            });

        if (!disabled) {
            inFlight.set(key, flight);
        }
        return flight;
    }

    function clear(prefix = '') {
        if (!prefix) {
            entries.clear();
            return;
        }
        for (const k of entries.keys()) {
            if (k.startsWith(prefix)) entries.delete(k);
        }
    }

    return { getOrLoad, clear, entries };
}

if (typeof dns.setDefaultResultOrder === 'function') {
    dns.setDefaultResultOrder('ipv4first');
}

const fallbackDnsResolver = new dns.Resolver();
fallbackDnsResolver.setServers(['1.1.1.1', '8.8.8.8']);

const dnsCache = new Map();
const DNS_CACHE_TTL_MS = 5 * 60 * 1000;

function formatLookupResult(address, family, options, callback) {
    if (options && options.all) {
        return callback(null, [{ address, family }]);
    }
    return callback(null, address, family);
}

/**
 * IPv4-first DNS lookup with public DNS fallback to avoid Node Happy Eyeballs
 * `onlookupall EAI_AGAIN` / broken IPv6 failures on Cloud VMs and containers.
 */
function resilientLookup(hostname, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }

    const cleanHost = String(hostname || '').replace(/^\[|\]$/g, '');
    const ipVer = net.isIP(cleanHost);
    if (ipVer) {
        return formatLookupResult(cleanHost, ipVer, options, callback);
    }

    const cached = dnsCache.get(cleanHost);
    if (cached && (Date.now() - cached.at < DNS_CACHE_TTL_MS)) {
        return formatLookupResult(cached.address, 4, options, callback);
    }

    dns.lookup(cleanHost, { family: 4 }, (err, address) => {
        if (!err && address) {
            if (dnsCache.size >= 500) dnsCache.delete(dnsCache.keys().next().value);
            dnsCache.set(cleanHost, { address, at: Date.now() });
            return formatLookupResult(address, 4, options, callback);
        }

        // Fall back to direct IPv4 A-record query if OS getaddrinfo hit EAI_AGAIN
        fallbackDnsResolver.resolve4(cleanHost, (rErr, addresses) => {
            if (!rErr && Array.isArray(addresses) && addresses.length > 0) {
                const firstIp = addresses[0];
                if (dnsCache.size >= 500) dnsCache.delete(dnsCache.keys().next().value);
                dnsCache.set(cleanHost, { address: firstIp, at: Date.now() });
                return formatLookupResult(firstIp, 4, options, callback);
            }
            return dns.lookup(cleanHost, options || {}, callback);
        });
    });
}

// Global cache for store configs: Map<origin, { hostname, origin, keyString, lastDiscovered }>
// Bounded with FIFO eviction to prevent memory exhaustion (DoS)
const MAX_STORE_CACHE_SIZE = 500;
const FALLBACK_CACHE_TTL_MS = 15 * 1000;
const storeCache = new Map();
const fallbackStoreCache = new Map();
const inFlightConfigDiscovery = new Map();

function setStoreCache(cacheKey, config) {
    if (storeCache.size >= MAX_STORE_CACHE_SIZE) {
        const oldestKey = storeCache.keys().next().value;
        storeCache.delete(oldestKey);
    }
    storeCache.set(cacheKey, config);
}

function setFallbackStoreCache(cacheKey, config) {
    if (fallbackStoreCache.size >= 200) {
        const oldestKey = fallbackStoreCache.keys().next().value;
        fallbackStoreCache.delete(oldestKey);
    }
    fallbackStoreCache.set(cacheKey, config);
}

// Default fallback key (used widely across Cartpe/Selloship v4)
const DEFAULT_KEY_STRING = 'a3fb7a9f4c8e1d0c5b2a6f9e7d4c8b0a1ffb9c411223344556677889900aabbccddeeffe2d';

// CDN base URLs
const CDN = {
    CATEGORY_IMG: 'https://cdn.cartpe.in/images/category_image_sm/',
    PRODUCT_LG: 'https://cdn.cartpe.in/images/gallery_lg/',
    PRODUCT_MD: 'https://cdn.cartpe.in/images/gallery_md/',
    PRODUCT_SM: 'https://cdn.cartpe.in/images/gallery_sm/',
    BANNER: 'https://cdn.cartpe.in/images/banner/',
    LOGO: 'https://cdn.cartpe.in/images/store_logo_sm/'
};

function isPrivateOrBlockedHost(hostname) {
    if (!hostname) return true;
    const lower = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
    if (lower === 'localhost' || lower === '0.0.0.0' || lower === '::1' || lower === '::') return true;
    if (lower === '169.254.169.254' || lower.startsWith('169.254.')) return true;
    const m = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (m) {
        const o = m.slice(1).map(Number);
        if (o.some(v => v < 0 || v > 255)) return true;
        if (o[0] === 127 || o[0] === 10 || o[0] === 0) return true;
        if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
        if (o[0] === 192 && o[1] === 168) return true;
        if (o[0] === 169 && o[1] === 254) return true;
    }
    return false;
}

/**
 * Fetches raw text from a URL (handles HTTP/HTTPS and 30x redirects with SSRF & status guards).
 */
function fetchTextOnce(targetUrl, redirectDepth = 0) {
    return new Promise((resolve, reject) => {
        if (redirectDepth > 5) {
            return reject(new Error('Too many upstream redirects'));
        }
        let parsed;
        try {
            parsed = new URL(targetUrl);
        } catch {
            return reject(new Error('Invalid target URL'));
        }
        const allowTestHttp = process.env.NODE_ENV === 'test' || process.env.ALLOW_INSECURE_HTTP === '1';
        if (!['https:', 'http:'].includes(parsed.protocol) || (!allowTestHttp && parsed.protocol !== 'https:')) {
            return reject(new Error('Disallowed target protocol'));
        }
        if (!allowTestHttp && isPrivateOrBlockedHost(parsed.hostname)) {
            return reject(new Error('Disallowed internal host'));
        }

        const isHttps = parsed.protocol === 'https:';
        const client = isHttps ? https : http;
        const req = client.get(parsed, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
                'Accept-Encoding': 'gzip, deflate, br'
            },
            agent: isHttps ? upstreamHttpsAgent : upstreamHttpAgent,
            lookup: resilientLookup,
            autoSelectFamily: false,
            timeout: 8000
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = new URL(res.headers.location, parsed).toString();
                res.resume();
                return resolve(fetchText(nextUrl, redirectDepth + 1));
            }
            if (res.statusCode >= 400) {
                res.resume();
                const statusErr = new Error(`Upstream returned HTTP ${res.statusCode}`);
                statusErr.statusCode = res.statusCode >= 500 ? 503 : res.statusCode;
                return reject(statusErr);
            }
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const decoded = decodeResponseBuffer(Buffer.concat(chunks), res.headers['content-encoding']);
                resolve(decoded.toString('utf8'));
            });
        });
        req.on('timeout', () => {
            const tErr = new Error('Timeout fetching upstream bundle');
            tErr.statusCode = 503;
            tErr.isTransientError = true;
            req.destroy(tErr);
        });
        req.on('error', reject);
    });
}

async function fetchText(targetUrl, redirectDepth = 0) {
    try {
        return await fetchTextOnce(targetUrl, redirectDepth);
    } catch (err) {
        const isRetryable = !err?.statusCode || err.statusCode >= 500 || err.isTransientError || err.reusedSocket;
        if (!isRetryable) throw err;
        await sleep(120);
        return fetchTextOnce(targetUrl, redirectDepth);
    }
}

/**
 * Automatically discovers the encryption key and store config for ANY store URL.
 * Scans the store's HTML -> Vite JS bundle -> Extracts the AES-GCM key string.
 */
async function getStoreConfig(storeUrl) {
    if (!storeUrl) {
        throw new Error('Store URL is required');
    }

    let clean = storeUrl.trim();
    if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
        clean = 'https://' + clean;
    }

    const parsed = new URL(clean);
    const hostname = parsed.hostname.toLowerCase();
    const origin = parsed.origin;
    const cacheKey = origin.toLowerCase();

    // Check in-memory cache (valid for 6 hours)
    const cached = storeCache.get(cacheKey);
    if (cached && (Date.now() - cached.lastDiscovered < 6 * 60 * 60 * 1000)) {
        return cached;
    }

    const fallbackCached = fallbackStoreCache.get(cacheKey);
    if (fallbackCached && (Date.now() - fallbackCached.lastDiscovered < FALLBACK_CACHE_TTL_MS)) {
        return fallbackCached;
    }

    if (inFlightConfigDiscovery.has(cacheKey)) {
        return inFlightConfigDiscovery.get(cacheKey);
    }

    const discoveryPromise = (async () => {
        try {
            console.log(`[Auto-Discovery] Inspecting store bundle for: ${origin}`);
            const html = await fetchText(origin);

            // Find main script bundle: e.g. src="/assets/index-Zhr2Hoo0.js"
            const scriptMatch = html.match(/src="(\/assets\/index-[a-zA-Z0-9_\-]+\.js)"/);
            let keyString = DEFAULT_KEY_STRING;

            if (scriptMatch) {
                const scriptUrl = `${origin}${scriptMatch[1]}`;
                const js = await fetchText(scriptUrl);

                // Locate the 60-80 hex character encryption key
                const keyMatch = js.match(/"([a-f0-9]{60,80})"/);
                if (keyMatch) {
                    keyString = keyMatch[1];
                    console.log(`[Auto-Discovery] Successfully extracted key for ${hostname}`);
                }
            }

            const config = {
                hostname,
                origin,
                keyString,
                lastDiscovered: Date.now()
            };

            setStoreCache(cacheKey, config);
            fallbackStoreCache.delete(cacheKey);
            return config;

        } catch (err) {
            console.warn(`[Auto-Discovery] Failed to inspect ${origin}, falling back to default key:`, err.message);
            const fallbackConfig = {
                hostname,
                origin,
                keyString: DEFAULT_KEY_STRING,
                lastDiscovered: Date.now()
            };
            // Brief fallback window only so a transient DNS/network issue never poisons the 6-hour key cache
            setFallbackStoreCache(cacheKey, fallbackConfig);
            return fallbackConfig;
        }
    })().finally(() => {
        inFlightConfigDiscovery.delete(cacheKey);
    });

    inFlightConfigDiscovery.set(cacheKey, discoveryPromise);
    return discoveryPromise;
}

/**
 * Returns strictly non-secret public storefront bootstrap config for Hybrid Option A direct calls.
 */
async function discoverStorePublicConfig(storeUrl) {
    const config = await getStoreConfig(storeUrl);
    return {
        store_url: config.origin,
        aes_key: config.keyString,
        cdn: CDN
    };
}

const derivedKeyCache = new Map();
const MAX_DERIVED_KEYS = 250;

/**
 * Derives and caches the AES-GCM crypto key from the store's key string.
 */
async function getDerivedKey(keyStr) {
    const cachedPromise = derivedKeyCache.get(keyStr);
    if (cachedPromise) {
        recordCacheHit('crypto_key');
        return cachedPromise;
    }
    recordCacheMiss('crypto_key');
    const importPromise = (async () => {
        let hex = keyStr.slice(3, -3);
        hex = hex.slice(0, 32) + hex.slice(36);
        const rawKey = new Uint8Array(hex.match(/.{1,2}/g).map(g => parseInt(g, 16)));
        return await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
    })().catch((err) => {
        derivedKeyCache.delete(keyStr);
        throw err;
    });

    if (derivedKeyCache.size >= MAX_DERIVED_KEYS) {
        derivedKeyCache.delete(derivedKeyCache.keys().next().value);
    }
    derivedKeyCache.set(keyStr, importPromise);
    return importPromise;
}

/**
 * Encrypts a payload for a specific store.
 */
async function encrypt(data, keyString) {
    const key = await getDerivedKey(keyString);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(JSON.stringify(data));
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
    return {
        payload: Buffer.from(encrypted).toString('base64'),
        iv: Buffer.from(iv).toString('base64')
    };
}

/**
 * Decrypts a response from a store.
 */
async function decrypt(data, keyString) {
    if (!data || !data.payload || !data.iv) return data;
    const key = await getDerivedKey(keyString);
    const iv = Buffer.from(data.iv, 'base64');
    const payload = Buffer.from(data.payload, 'base64');
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, payload);
    return JSON.parse(new TextDecoder().decode(decrypted));
}

/**
 * Parses HTTP Set-Cookie header array into a clean key-value map.
 * @param {string|string[]|undefined} setCookieHeader
 * @returns {Record<string, string>}
 */
function parseSetCookieHeaders(setCookieHeader) {
    const out = {};
    if (!setCookieHeader) return out;
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    for (const rawCookie of list) {
        if (typeof rawCookie !== 'string') continue;
        const firstPart = rawCookie.split(';')[0];
        const eqIdx = firstPart.indexOf('=');
        if (eqIdx > 0) {
            const name = firstPart.slice(0, eqIdx).trim();
            const val = firstPart.slice(eqIdx + 1).trim();
            if (name) out[name] = val;
        }
    }
    return out;
}

/**
 * Serializes a cookie map into an HTTP Cookie request header.
 * @param {Record<string, string>} cookies
 * @returns {string}
 */
function buildCookieHeader(cookies) {
    if (!cookies || typeof cookies !== 'object') return '';
    return Object.entries(cookies)
        .filter(([k, v]) => k && v !== undefined && v !== null && v !== '')
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
}

/**
 * Sends an encrypted POST request to any brand store.
 * @param {string} storeUrl - Target store URL (e.g. 'https://supplier-store.com')
 * @param {string} endpoint - API route (e.g. 'all-category', 'category-products')
 * @param {object} payload - Plain JSON body
 * @param {boolean} isMultipart - Whether to encode as multipart/form-data
 * @param {object} [options] - Optional { cookies, bearerToken, returnMeta }
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function buildUpstreamError(response, fallbackMsg = 'Upstream service temporarily unavailable') {
    const isUnavailable = !response || response.isTransientError || response.status >= 500 || response.status === 429;
    const statusCode = isUnavailable
        ? 503
        : (response.status >= 400 && response.status < 500 ? response.status : 502);
    const message = isUnavailable
        ? 'Upstream service temporarily unavailable. Please try again shortly.'
        : (response.data?.message || response.error || fallbackMsg);
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function executeDynamicApiRequestAttempt(storeConfig, endpoint, encrypted, isMultipart, options = {}) {
    return new Promise((resolve, reject) => {
        const headers = {
            'Accept': 'application/json',
            'Accept-Encoding': 'gzip, deflate, br',
            'X-Tenant-Host': storeConfig.hostname,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
        };

        const cookieStr = buildCookieHeader(options.cookies);
        if (cookieStr) {
            headers['Cookie'] = cookieStr;
        }
        if (options.bearerToken) {
            headers['Authorization'] = `Bearer ${options.bearerToken}`;
        }

        let bodyBuffer;

        if (isMultipart) {
            const boundary = '----MultiBrandExtractor' + Math.random().toString(36).substring(2);
            let body = '';
            for (const [key, value] of Object.entries(encrypted)) {
                body += `--${boundary}\r\n`;
                body += `Content-Disposition: form-data; name="${key}"\r\n\r\n`;
                body += `${value}\r\n`;
            }
            body += `--${boundary}--\r\n`;
            bodyBuffer = Buffer.from(body);
            headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
        } else {
            const jsonStr = JSON.stringify(encrypted);
            bodyBuffer = Buffer.from(jsonStr);
            headers['Content-Type'] = 'application/json';
        }

        headers['Content-Length'] = bodyBuffer.length;

        const targetUrl = new URL(storeConfig.origin);
        const isHttps = targetUrl.protocol === 'https:';
        const transport = isHttps ? https : http;
        const port = targetUrl.port ? Number(targetUrl.port) : (isHttps ? 443 : 80);

        const req = transport.request({
            hostname: targetUrl.hostname,
            port,
            path: `/api/${endpoint.replace(/^\//, '')}`,
            method: 'POST',
            headers,
            agent: isHttps ? upstreamHttpsAgent : upstreamHttpAgent,
            lookup: resilientLookup,
            autoSelectFamily: false,
            timeout: 15000
        }, (res) => {
            const chunks = [];
            const setCookies = parseSetCookieHeaders(res.headers['set-cookie']);
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', async () => {
                const rawBuf = Buffer.concat(chunks);
                const decodedBuf = decodeResponseBuffer(rawBuf, res.headers['content-encoding']);
                const trimmed = decodedBuf.toString('utf8').trim();
                const contentType = String(res.headers['content-type'] || '').toLowerCase();
                const looksLikeHtml = trimmed.startsWith('<') || (contentType.includes('text/html') && !trimmed.startsWith('{'));

                if (!trimmed || looksLikeHtml) {
                    console.warn(`[Upstream Notice] ${storeConfig.hostname}/api/${endpoint} HTTP ${res.statusCode}: ${!trimmed ? 'empty body' : 'HTML/non-JSON response'}`);
                    const metaPayload = {
                        status: 503,
                        upstreamStatus: res.statusCode,
                        isTransientError: true,
                        error: 'Upstream service temporarily unavailable. Please try again shortly.'
                    };
                    if (options.returnMeta) {
                        metaPayload.setCookies = setCookies;
                        metaPayload.headers = res.headers;
                    }
                    return resolve(metaPayload);
                }

                let parsed;
                try {
                    parsed = JSON.parse(trimmed);
                } catch (parseErr) {
                    console.warn(`[Upstream Parse Error] ${storeConfig.hostname}/api/${endpoint} HTTP ${res.statusCode}: ${parseErr.message}`);
                    const metaPayload = {
                        status: 503,
                        upstreamStatus: res.statusCode,
                        isTransientError: true,
                        error: 'Upstream service temporarily unavailable. Please try again shortly.'
                    };
                    if (options.returnMeta) {
                        metaPayload.setCookies = setCookies;
                        metaPayload.headers = res.headers;
                    }
                    return resolve(metaPayload);
                }

                try {
                    const decrypted = await decrypt(parsed, storeConfig.keyString);
                    const is5xx = res.statusCode >= 500 || res.statusCode === 429;
                    const result = {
                        status: is5xx ? 503 : res.statusCode,
                        upstreamStatus: res.statusCode,
                        isTransientError: is5xx,
                        data: decrypted,
                        retryAfter: res.headers['retry-after'] || ''
                    };
                    if (options.returnMeta) {
                        result.setCookies = setCookies;
                        result.headers = res.headers;
                    }
                    return resolve(result);
                } catch (decryptErr) {
                    console.warn(`[Upstream Decrypt Error] ${storeConfig.hostname}/api/${endpoint} HTTP ${res.statusCode}: ${decryptErr.message}`);
                    const result = {
                        status: 503,
                        upstreamStatus: res.statusCode,
                        isTransientError: true,
                        error: 'Upstream service temporarily unavailable. Please try again shortly.'
                    };
                    if (options.returnMeta) {
                        result.setCookies = setCookies;
                        result.headers = res.headers;
                    }
                    return resolve(result);
                }
            });
        });

        req.on('timeout', () => {
            console.warn(`[Upstream Timeout] 15s timeout calling ${storeConfig.hostname}/api/${endpoint}`);
            const timeoutErr = new Error('Upstream service request timed out. Please try again shortly.');
            timeoutErr.statusCode = 503;
            timeoutErr.isTransientError = true;
            req.destroy(timeoutErr);
        });
        req.on('error', (err) => {
            console.warn(`[Upstream Socket Error] ${storeConfig.hostname}/api/${endpoint}: ${err.code || err.message}`);
            const sanitized = new Error('Upstream service temporarily unavailable. Please try again shortly.');
            sanitized.statusCode = 503;
            sanitized.isTransientError = true;
            sanitized.reusedSocket = Boolean(err.reusedSocket || req.reusedSocket);
            sanitized.networkCode = String(err.code || '');
            reject(sanitized);
        });
        req.write(bodyBuffer);
        req.end();
    });
}

function parseRetryAfterMs(retryAfterHeader, fallbackMs) {
    const raw = String(retryAfterHeader || '').trim();
    if (!raw) return fallbackMs;
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) {
        return Math.min(2500, Math.max(100, Math.round(secs * 1000)));
    }
    return fallbackMs;
}

function jitterDelayMs(baseMs) {
    return Math.max(50, Math.round(baseMs * (0.7 + Math.random() * 0.6)));
}

async function dynamicApiRequest(storeUrl, endpoint, payload = {}, isMultipart = true, options = {}) {
    const storeConfig = await getStoreConfig(storeUrl);
    const fullRetry = options.retryable === true;
    const preSendRetry = !fullRetry && options.retryOnNetwork === 'pre_send';
    const maxAttempts = fullRetry ? 3 : (preSendRetry ? 2 : 1);
    const baseRetryDelays = [120, 300];

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const encrypted = await encrypt(payload, storeConfig.keyString);
        const startMs = Date.now();
        await acquireUpstreamSlot();
        try {
            const result = await executeDynamicApiRequestAttempt(storeConfig, endpoint, encrypted, isMultipart, options);
            const dur = Date.now() - startMs;
            const isRateLimited = result.upstreamStatus === 429 || result.status === 429;
            const isTransient = Boolean(result.isTransientError || result.status >= 500 || isRateLimited);
            recordOutboundMetric('upstream', {
                durationMs: dur,
                error: isTransient,
                rateLimited: isRateLimited
            });

            const shouldRetry = fullRetry && attempt < maxAttempts && isTransient;
            if (!shouldRetry) {
                return result;
            }
            recordOutboundMetric('upstream', { retry: true });
            const baseWait = jitterDelayMs(baseRetryDelays[attempt - 1] || 250);
            const retryAfterMs = isRateLimited
                ? parseRetryAfterMs(result.retryAfter || result.headers?.['retry-after'], baseWait)
                : baseWait;
            await sleep(retryAfterMs);
        } catch (err) {
            const dur = Date.now() - startMs;
            const isTimeout = Boolean(err?.message && err.message.toLowerCase().includes('timed out'));
            recordOutboundMetric('upstream', {
                durationMs: dur,
                error: true,
                timeout: isTimeout
            });
            const canRetryPreSend = preSendRetry && (err.reusedSocket || ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(err.networkCode));
            if (attempt >= maxAttempts || (!fullRetry && !canRetryPreSend)) {
                throw err;
            }
            recordOutboundMetric('upstream', { retry: true });
            await sleep(jitterDelayMs(baseRetryDelays[attempt - 1] || 200));
        } finally {
            releaseUpstreamSlot();
        }
    }
}

module.exports = {
    dynamicApiRequest,
    buildUpstreamError,
    getStoreConfig,
    discoverStorePublicConfig,
    encrypt,
    decrypt,
    parseSetCookieHeaders,
    buildCookieHeader,
    resilientLookup,
    createTtlCache,
    CDN
};

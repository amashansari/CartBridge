/**
 * SSRF-Safe Media Proxy & CDN URL Rewriter for CartBridge
 *
 * Rewrites upstream supplier / Cartpe CDN asset URLs onto CartBridge's own
 * media endpoints (`/media/c/<bucket>/<path>` or `/media/s/<signed>`) so
 * browser DevTools and public API JSON never expose source CDN or supplier domains.
 *
 * Zero external dependencies (Node.js stdlib only).
 */

const crypto = require('crypto');
const https = require('https');
const http = require('http');
const net = require('net');
const { URL } = require('url');
const { getMasterKeyBuffer, normalizePublicServerUrl, HttpError } = require('./store_key');
const { resilientLookup } = require('./client');
const { getCachedPublicServerUrl } = require('./db');
const { recordCacheHit, recordCacheMiss } = require('./perf_monitor');

const MEDIA_PATH_PREFIX = '/media';

const mediaHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: 48,
    maxFreeSockets: 12
});

const mediaHttpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: 48,
    maxFreeSockets: 12
});
const MEDIA_SIGN_CONTEXT = 'cartbridge-media-v1';
const MAX_REDIRECTS = 3;
const UPSTREAM_TIMEOUT_MS = 10000;
const MAX_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MB safety cap
const MAX_CACHEABLE_BYTES = 512 * 1024; // Cache images <= 512 KB in memory
const MAX_CACHE_ENTRIES = 150;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

// Allowlisted Cartpe CDN folders mapped to clean bucket paths
const CDN_BUCKET_TO_ORIGIN = {
    category_image_sm: 'https://cdn.cartpe.in/images/category_image_sm/',
    gallery_lg: 'https://cdn.cartpe.in/images/gallery_lg/',
    gallery_md: 'https://cdn.cartpe.in/images/gallery_md/',
    gallery_sm: 'https://cdn.cartpe.in/images/gallery_sm/',
    banner: 'https://cdn.cartpe.in/images/banner/',
    store_logo_sm: 'https://cdn.cartpe.in/images/store_logo_sm/',
    video_upload: 'https://cdn.cartpe.in/images/video_upload/'
};

const CDN_PREFIX_TO_BUCKET = Object.entries(CDN_BUCKET_TO_ORIGIN).map(([bucket, prefix]) => ({
    bucket,
    prefix,
    httpPrefix: prefix.replace(/^https:/i, 'http:')
}));

const IMAGE_EXT_REGEX = /\.(?:jpe?g|png|webp|gif|avif|bmp|ico|svg|mp4|webm|mov)(?:[?#].*)?$/i;

// Bounded LRU-ish in-memory cache for fast repeated thumbnail / banner loads
const mediaCache = new Map();
const inFlightMediaLoads = new Map();
let cachedSigningKeyEntry = { masterBuf: null, key: null };

function deriveMediaSigningKey() {
    const masterBuf = getMasterKeyBuffer();
    if (cachedSigningKeyEntry.key && cachedSigningKeyEntry.masterBuf === masterBuf) {
        return cachedSigningKeyEntry.key;
    }
    const key = crypto.createHmac('sha256', masterBuf).update(MEDIA_SIGN_CONTEXT).digest();
    cachedSigningKeyEntry = { masterBuf, key };
    return key;
}

function isDisallowedIpOrHost(hostname) {
    if (!hostname) return true;
    const lower = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
    if (lower === 'localhost' || lower === '0.0.0.0' || lower === '::1' || lower === '::') return true;
    if (lower.endsWith('.local') || lower.endsWith('.internal')) return true;
    if (lower === '169.254.169.254' || lower.startsWith('169.254.')) return true;

    const ipVer = net.isIP(lower);
    if (ipVer === 4) {
        const octets = lower.split('.').map(Number);
        if (octets.length !== 4 || octets.some(o => Number.isNaN(o) || o < 0 || o > 255)) return true;
        if (octets[0] === 127) return true; // Loopback
        if (octets[0] === 10) return true; // Private 10/8
        if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true; // Private 172.16/12
        if (octets[0] === 192 && octets[1] === 168) return true; // Private 192.168/16
        if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) return true; // CGNAT 100.64/10
        if (octets[0] === 169 && octets[1] === 254) return true; // Link-local
        if (octets[0] === 0) return true;
    } else if (ipVer === 6) {
        if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('::ffff:127.') || lower.startsWith('::ffff:10.') || lower.startsWith('::ffff:192.168.') || lower.startsWith('::ffff:169.254.')) {
            return true;
        }
    }
    return false;
}

/**
 * DNS lookup guard ensuring resolved IPs cannot point to private/loopback/metadata space (anti-DNS-rebinding).
 */
function ssrfSafeLookup(hostname, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    const allowLocalTest = process.env.NODE_ENV === 'test' || process.env.ALLOW_INSECURE_HTTP === '1';
    if (!allowLocalTest && isDisallowedIpOrHost(hostname)) {
        return callback(new HttpError(403, 'Disallowed media host'));
    }
    return resilientLookup(hostname, options, (err, address, family) => {
        if (err) return callback(err);
        const resolved = Array.isArray(address) ? address[0]?.address : address;
        if (!allowLocalTest && isDisallowedIpOrHost(resolved)) {
            return callback(new HttpError(403, 'Disallowed resolved media address'));
        }
        return callback(null, address, family);
    });
}

function signMediaUrl(targetUrl) {
    const encoded = Buffer.from(String(targetUrl), 'utf8').toString('base64url');
    const sig = crypto
        .createHmac('sha256', deriveMediaSigningKey())
        .update(encoded)
        .digest('base64url')
        .slice(0, 22);
    return `${encoded}.${sig}`;
}

function verifySignedMediaToken(token) {
    if (!token || typeof token !== 'string') {
        throw new HttpError(403, 'Invalid media token');
    }
    const dotIdx = token.indexOf('.');
    if (dotIdx <= 0) {
        throw new HttpError(403, 'Malformed media token');
    }
    const encoded = token.slice(0, dotIdx);
    const sig = token.slice(dotIdx + 1);
    const expected = crypto
        .createHmac('sha256', deriveMediaSigningKey())
        .update(encoded)
        .digest('base64url')
        .slice(0, 22);

    const sigBuf = Buffer.from(sig, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        throw new HttpError(403, 'Invalid media signature');
    }

    const decodedUrl = Buffer.from(encoded, 'base64url').toString('utf8');
    let parsed;
    try {
        parsed = new URL(decodedUrl);
    } catch {
        throw new HttpError(400, 'Invalid signed media target');
    }
    const allowLocalTest = process.env.NODE_ENV === 'test' || process.env.ALLOW_INSECURE_HTTP === '1';
    if (!['https:', 'http:'].includes(parsed.protocol) || (!allowLocalTest && parsed.protocol !== 'https:')) {
        throw new HttpError(403, 'Unsupported media protocol');
    }
    if (!allowLocalTest && isDisallowedIpOrHost(parsed.hostname)) {
        throw new HttpError(403, 'Blocked internal media host');
    }
    return parsed.toString();
}

function tryNormalizeBaseOrigin(candidate) {
    if (!candidate) return '';
    try {
        return normalizePublicServerUrl(candidate, { allowEmpty: true });
    } catch {
        return '';
    }
}

/**
 * Resolves the effective Public CartBridge Server URL origin in priority order:
 * 1. Store-level override (`merchant.public_server_url`)
 * 2. Persisted Admin User Setup / env global URL (`db.getCachedPublicServerUrl()`)
 * 3. Current HTTP request host headers (`x-forwarded-host` / `host`)
 */
function resolveEffectivePublicServerUrl(req = null, merchant = null) {
    const storeUrlOverride = tryNormalizeBaseOrigin(merchant?.public_server_url || '');
    if (storeUrlOverride) {
        return storeUrlOverride;
    }

    const globalUrl = tryNormalizeBaseOrigin(getCachedPublicServerUrl());
    if (globalUrl) {
        return globalUrl;
    }

    if (req && req.headers) {
        const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        const safeHost = rawHost.replace(/[^a-zA-Z0-9.:-]/g, '');
        if (safeHost) {
            const rawProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
            const proto = rawProto === 'http' || rawProto === 'https'
                ? rawProto
                : (req.socket?.encrypted || process.env.NODE_ENV === 'production' ? 'https' : 'http');
            return `${proto}://${safeHost}`;
        }
    }

    return '';
}

/**
 * Resolves the external media proxy base URL (e.g. `https://cdn.example.com/media`
 * or `${publicServerUrl}/media`).
 */
function getPublicMediaBaseUrl(req = null, merchant = null) {
    const envBase = String(process.env.PUBLIC_CDN_BASE_URL || '').trim().replace(/\/+$/, '');
    if (envBase) {
        if (envBase.endsWith(MEDIA_PATH_PREFIX)) return envBase;
        return `${envBase}${MEDIA_PATH_PREFIX}`;
    }

    const reqUrl = String(req?.url || '');
    if (reqUrl.startsWith('/apps/cartbridge/')) {
        return `/apps/cartbridge${MEDIA_PATH_PREFIX}`;
    }

    const effectiveOrigin = resolveEffectivePublicServerUrl(req, merchant);
    if (effectiveOrigin) {
        return `${effectiveOrigin}${MEDIA_PATH_PREFIX}`;
    }

    return MEDIA_PATH_PREFIX;
}

function buildSafeBucketRest(restPath) {
    const clean = String(restPath || '').replace(/^\/+/, '');
    if (!clean) return '';
    // Disallow path traversal or control bytes
    if (clean.includes('..') || clean.includes('\\') || /[\x00-\x1f]/.test(clean)) {
        return null;
    }
    return clean;
}

/**
 * Converts an upstream CDN or supplier image URL into our `/media/...` URL.
 * Returns input unchanged if already rewritten or non-http(s).
 */
function rewriteMediaUrl(rawUrl, publicMediaBase, extraSupplierHosts = []) {
    if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
    const trimmed = rawUrl.trim();
    if (!trimmed) return rawUrl;

    if (trimmed.startsWith(`${MEDIA_PATH_PREFIX}/`) || (publicMediaBase && trimmed.startsWith(`${publicMediaBase}/`))) {
        return trimmed;
    }

    // Never touch data URIs or non-http placeholders
    if (!/^https?:\/\//i.test(trimmed)) {
        return rawUrl;
    }

    const base = publicMediaBase || MEDIA_PATH_PREFIX;

    for (const entry of CDN_PREFIX_TO_BUCKET) {
        if (trimmed.startsWith(entry.prefix)) {
            const rest = trimmed.slice(entry.prefix.length);
            const safeRest = buildSafeBucketRest(rest);
            if (safeRest !== null) {
                return `${base}/c/${entry.bucket}/${safeRest}`;
            }
        }
        if (trimmed.startsWith(entry.httpPrefix)) {
            const rest = trimmed.slice(entry.httpPrefix.length);
            const safeRest = buildSafeBucketRest(rest);
            if (safeRest !== null) {
                return `${base}/c/${entry.bucket}/${safeRest}`;
            }
        }
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return rawUrl;
    }

    const host = parsed.hostname.toLowerCase();
    const isCartpeCdn = host === 'cdn.cartpe.in' || host.endsWith('.cartpe.in');
    const isSupplierHost = Array.isArray(extraSupplierHosts) && extraSupplierHosts.some(h => h && host === String(h).toLowerCase());
    const looksLikeMedia = IMAGE_EXT_REGEX.test(parsed.pathname) || /\/(images|uploads|media|gallery|banner)\//i.test(parsed.pathname);

    if (isCartpeCdn || isSupplierHost || looksLikeMedia) {
        return `${base}/s/${signMediaUrl(parsed.toString())}`;
    }

    return rawUrl;
}

/**
 * Rewrites embedded `cdn.cartpe.in` or registered supplier media URLs inside HTML / prose strings.
 */
function rewriteEmbeddedMediaUrlsInText(text, publicMediaBase, extraSupplierHosts = []) {
    if (!text || typeof text !== 'string') return text;
    if (!text.includes('http://') && !text.includes('https://')) return text;

    return text.replace(/https?:\/\/[^\s"'<>()\\]+/gi, (matchedUrl) => {
        try {
            const u = new URL(matchedUrl);
            const h = u.hostname.toLowerCase();
            const shouldRewrite =
                h === 'cdn.cartpe.in' ||
                h.endsWith('.cartpe.in') ||
                (Array.isArray(extraSupplierHosts) && extraSupplierHosts.some(s => s && h === String(s).toLowerCase()));
            if (!shouldRewrite) return matchedUrl;
            return rewriteMediaUrl(matchedUrl, publicMediaBase, extraSupplierHosts);
        } catch {
            return matchedUrl;
        }
    });
}

const SOURCE_IDENTITY_KEYS = new Set([
    'store_url',
    'source_url',
    'supplier_url',
    'supplier_domain',
    'source_domain'
]);

/**
 * Deeply clones & sanitizes any public API JSON object/array:
 * 1. Strips source store identity fields (`store_url`, `source_url`, etc.).
 * 2. Rewrites all CDN / image / video URLs (including those embedded inside HTML descriptions)
 *    to CartBridge's `/media/...` endpoints.
 */
function sanitizeAndRewritePublicPayload(value, reqOrBase, options = {}) {
    const publicMediaBase = typeof reqOrBase === 'string'
        ? reqOrBase
        : getPublicMediaBaseUrl(reqOrBase);
    const extraSupplierHosts = Array.isArray(options.supplierHosts) ? options.supplierHosts : [];
    const preserveKeys = options.preserveKeys instanceof Set ? options.preserveKeys : null;

    function visit(node, currentKey = '') {
        if (node === null || node === undefined) return node;
        if (typeof node === 'string') {
            if (node.indexOf('://') === -1) return node;
            const trimmed = node.trim();
            if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || /^https?:\/\//i.test(trimmed)) {
                return rewriteMediaUrl(node, publicMediaBase, extraSupplierHosts);
            }
            return rewriteEmbeddedMediaUrlsInText(node, publicMediaBase, extraSupplierHosts);
        }
        if (typeof node !== 'object') return node;
        if (Array.isArray(node)) {
            return node.map(item => visit(item, currentKey));
        }

        const out = {};
        for (const [k, v] of Object.entries(node)) {
            if (SOURCE_IDENTITY_KEYS.has(k) && !(preserveKeys && preserveKeys.has(k))) {
                continue;
            }
            out[k] = visit(v, k);
        }
        return out;
    }

    return visit(value);
}

/**
 * Rewrites Client CDN lookup object (`{ CATEGORY_IMG, PRODUCT_LG, ... }`) onto `/media/c/<bucket>/`.
 */
function getRewrittenCdnMap(cdnObj = {}, reqOrBase = null) {
    const base = typeof reqOrBase === 'string'
        ? reqOrBase
        : getPublicMediaBaseUrl(reqOrBase);
    const out = {};
    for (const [key, urlVal] of Object.entries(cdnObj || {})) {
        out[key] = rewriteMediaUrl(urlVal, base);
    }
    return out;
}

/**
 * Scrubs accidental internal/supplier hostnames from public error strings.
 */
function sanitizePublicErrorMessage(message, extraSupplierHosts = []) {
    if (!message || typeof message !== 'string') {
        return 'Request could not be completed';
    }
    let clean = message.length > 1500 ? message.slice(0, 1500) : String(message);
    clean = clean.replace(/https?:\/\/[^\s"'<>]+/gi, '[upstream]');
    clean = clean.replace(/\b[a-z0-9.-]+\.cartpe\.in\b/gi, '[upstream]');
    for (const host of extraSupplierHosts) {
        if (host && typeof host === 'string' && host.includes('.')) {
            const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            clean = clean.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), '[upstream]');
        }
    }
    if (clean.length > 300) {
        clean = clean.slice(0, 297) + '...';
    }
    return clean;
}

function getCacheEntry(cacheKey) {
    const entry = mediaCache.get(cacheKey);
    if (!entry) return null;
    if (Date.now() - entry.cachedAt > CACHE_TTL_MS) {
        mediaCache.delete(cacheKey);
        return null;
    }
    return entry;
}

function setCacheEntry(cacheKey, entry) {
    if (mediaCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = mediaCache.keys().next().value;
        mediaCache.delete(oldestKey);
    }
    mediaCache.set(cacheKey, entry);
}

function isAllowedMediaContentType(contentType, pathname) {
    const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
    if (ct.startsWith('image/') || ct.startsWith('video/')) return true;
    if ((ct === 'application/octet-stream' || ct === 'binary/octet-stream' || !ct) && IMAGE_EXT_REGEX.test(pathname || '')) {
        return true;
    }
    return false;
}

function resolveUpstreamMediaUrlFromPath(pathname) {
    if (pathname.startsWith(`${MEDIA_PATH_PREFIX}/c/`)) {
        const rest = pathname.slice(`${MEDIA_PATH_PREFIX}/c/`.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx <= 0) {
            throw new HttpError(404, 'Media bucket not found');
        }
        const bucket = rest.slice(0, slashIdx);
        const filePart = rest.slice(slashIdx + 1);
        const originPrefix = CDN_BUCKET_TO_ORIGIN[bucket];
        if (!originPrefix) {
            throw new HttpError(404, 'Unknown media bucket');
        }
        const safeFile = buildSafeBucketRest(decodeURIComponentIfValid(filePart));
        if (!safeFile) {
            throw new HttpError(400, 'Invalid media file path');
        }
        // Encode segments safely without corrupting slashes
        const normalizedRel = safeFile.split('/').map(seg => encodeURIComponent(seg)).join('/');
        return `${originPrefix}${normalizedRel}`;
    }

    if (pathname.startsWith(`${MEDIA_PATH_PREFIX}/s/`)) {
        const token = pathname.slice(`${MEDIA_PATH_PREFIX}/s/`.length).split('/')[0];
        return verifySignedMediaToken(token);
    }

    throw new HttpError(404, 'Media endpoint not found');
}

function decodeURIComponentIfValid(str) {
    try {
        return decodeURIComponent(str);
    } catch {
        return str;
    }
}

function sendMediaHeaders(res, contentType, etag, contentLength) {
    // Use sandbox CSP so uploaded/proxied SVGs can never execute inline script on our domain
    const isSvg = String(contentType).toLowerCase().includes('svg');
    res.setHeader('Content-Type', contentType || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (isSvg) {
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    }
    if (etag) res.setHeader('ETag', etag);
    if (contentLength !== undefined && contentLength !== null) {
        res.setHeader('Content-Length', String(contentLength));
    }
}

/**
 * Fetches and streams an allowlisted upstream media asset through `/media/...`.
 */
function fetchAndProxyMedia(targetUrl, req, res, redirectDepth = 0, flightResolve = null) {
    const finishFlight = () => {
        if (flightResolve) {
            const done = flightResolve;
            flightResolve = null;
            done();
        }
    };

    if (redirectDepth > MAX_REDIRECTS) {
        finishFlight();
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'error', message: 'Too many upstream redirects' }));
    }

    let parsed;
    try {
        parsed = new URL(targetUrl);
    } catch {
        finishFlight();
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'error', message: 'Invalid media target' }));
    }

    const allowLocalTest = process.env.NODE_ENV === 'test' || process.env.ALLOW_INSECURE_HTTP === '1';
    if (!['https:', 'http:'].includes(parsed.protocol) || (!allowLocalTest && parsed.protocol !== 'https:')) {
        finishFlight();
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'error', message: 'Forbidden media protocol' }));
    }
    if (!allowLocalTest && isDisallowedIpOrHost(parsed.hostname)) {
        finishFlight();
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'error', message: 'Forbidden media host' }));
    }

    const isHttps = parsed.protocol === 'https:';
    const client = isHttps ? https : http;
    const isHead = req.method === 'HEAD';
    let clientClosed = false;
    let activeUpstreamRes = null;

    const onClientClose = () => {
        if (!res.writableFinished) {
            clientClosed = true;
            if (activeUpstreamRes && !activeUpstreamRes.complete) {
                activeUpstreamRes.destroy();
            }
            upstreamReq.destroy();
            finishFlight();
        }
    };
    res.on('close', onClientClose);

    const upstreamReq = client.request(parsed, {
        method: isHead ? 'HEAD' : 'GET',
        headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; CartBridgeMedia/1.0)',
            'Accept': 'image/*,video/*,*/*;q=0.8'
        },
        agent: isHttps ? mediaHttpsAgent : mediaHttpAgent,
        lookup: ssrfSafeLookup,
        autoSelectFamily: false,
        timeout: UPSTREAM_TIMEOUT_MS
    }, (upstreamRes) => {
        activeUpstreamRes = upstreamRes;
        if (clientClosed) {
            upstreamRes.resume();
            finishFlight();
            return;
        }

        if (upstreamRes.statusCode >= 300 && upstreamRes.statusCode < 400 && upstreamRes.headers.location) {
            upstreamRes.resume();
            let nextUrl;
            try {
                nextUrl = new URL(upstreamRes.headers.location, parsed).toString();
            } catch {
                finishFlight();
                res.writeHead(502, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ status: 'error', message: 'Invalid media redirect' }));
            }
            res.removeListener('close', onClientClose);
            return fetchAndProxyMedia(nextUrl, req, res, redirectDepth + 1, flightResolve);
        }

        if (upstreamRes.statusCode === 404 || upstreamRes.statusCode === 410) {
            upstreamRes.resume();
            finishFlight();
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'error', message: 'Media asset not found' }));
        }

        if (upstreamRes.statusCode >= 400) {
            upstreamRes.resume();
            finishFlight();
            res.writeHead(503, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'error', message: 'Media origin temporarily unavailable' }));
        }

        const rawCt = upstreamRes.headers['content-type'] || '';
        if (!isAllowedMediaContentType(rawCt, parsed.pathname)) {
            upstreamRes.resume();
            finishFlight();
            res.writeHead(415, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'error', message: 'Unsupported upstream media type' }));
        }

        const announcedLen = parseInt(upstreamRes.headers['content-length'] || '0', 10);
        if (announcedLen > MAX_MEDIA_BYTES) {
            upstreamRes.resume();
            finishFlight();
            res.writeHead(413, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'error', message: 'Media asset exceeds size limit' }));
        }

        const fallbackCt = rawCt || (parsed.pathname.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg');
        const etag = upstreamRes.headers.etag || `"cb-${crypto.createHash('md5').update(targetUrl).digest('hex').slice(0, 12)}"`;

        if (req.headers['if-none-match'] && req.headers['if-none-match'] === etag) {
            upstreamRes.resume();
            finishFlight();
            res.writeHead(304, { ETag: etag, 'Cache-Control': 'public, max-age=86400, s-maxage=604800' });
            return res.end();
        }

        if (isHead) {
            upstreamRes.resume();
            finishFlight();
            sendMediaHeaders(res, fallbackCt, etag, announcedLen > 0 ? announcedLen : null);
            res.writeHead(200);
            return res.end();
        }

        // Known large media (> MAX_CACHEABLE_BYTES) streams directly without buffering
        if (announcedLen > MAX_CACHEABLE_BYTES) {
            finishFlight();
            sendMediaHeaders(res, fallbackCt, etag, announcedLen);
            res.writeHead(200);
            let streamed = 0;
            upstreamRes.on('data', (chunk) => {
                if (clientClosed) return;
                streamed += chunk.length;
                if (streamed > MAX_MEDIA_BYTES) {
                    upstreamRes.destroy();
                    if (!res.writableEnded) res.end();
                    return;
                }
                res.write(chunk);
            });
            upstreamRes.on('end', () => {
                if (!res.writableEnded) res.end();
            });
            upstreamRes.on('error', () => {
                if (!res.writableEnded) res.end();
            });
            return;
        }

        // Buffer cacheable thumbnails (including chunked responses without Content-Length up to 512 KB)
        const chunks = [];
        let totalBytes = 0;
        let overflowStreaming = false;
        upstreamRes.on('data', (chunk) => {
            if (clientClosed) return;
            totalBytes += chunk.length;
            if (!overflowStreaming && totalBytes <= MAX_CACHEABLE_BYTES) {
                chunks.push(chunk);
                return;
            }
            if (!overflowStreaming) {
                overflowStreaming = true;
                finishFlight();
                sendMediaHeaders(res, fallbackCt, etag, announcedLen > 0 ? announcedLen : null);
                res.writeHead(200);
                for (const prevChunk of chunks) {
                    res.write(prevChunk);
                }
                chunks.length = 0;
            }
            if (totalBytes > MAX_MEDIA_BYTES) {
                upstreamRes.destroy();
                if (!res.writableEnded) res.end();
                return;
            }
            res.write(chunk);
        });
        upstreamRes.on('end', () => {
            if (clientClosed) {
                finishFlight();
                return;
            }
            if (overflowStreaming) {
                finishFlight();
                if (!res.writableEnded) res.end();
                return;
            }
            const buffer = Buffer.concat(chunks);
            setCacheEntry(targetUrl, {
                buffer,
                contentType: fallbackCt,
                etag,
                cachedAt: Date.now()
            });
            finishFlight();
            sendMediaHeaders(res, fallbackCt, etag, buffer.length);
            res.writeHead(200);
            res.end(buffer);
        });
        upstreamRes.on('error', () => {
            finishFlight();
            if (!res.headersSent) {
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'error', message: 'Failed to load media asset' }));
            } else if (!res.writableEnded) {
                res.end();
            }
        });
    });

    upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new HttpError(504, 'Media upstream timeout'));
    });

    upstreamReq.on('error', (err) => {
        finishFlight();
        if (!res.headersSent && !clientClosed) {
            const status = err instanceof HttpError ? err.statusCode : 503;
            const msg = err instanceof HttpError ? err.message : 'Media upstream unavailable';
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'error', message: msg }));
        }
    });

    upstreamReq.end();
}

async function handleMediaProxyRequest(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'error', message: 'Method not allowed' }));
    }

    let targetUrl;
    try {
        targetUrl = resolveUpstreamMediaUrlFromPath(pathname);
    } catch (err) {
        const status = err instanceof HttpError ? err.statusCode : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'error', message: err.message }));
    }

    const sendCachedMedia = (entry) => {
        if (req.headers['if-none-match'] && req.headers['if-none-match'] === entry.etag) {
            res.writeHead(304, { ETag: entry.etag, 'Cache-Control': 'public, max-age=86400, s-maxage=604800' });
            return res.end();
        }
        sendMediaHeaders(res, entry.contentType, entry.etag, entry.buffer.length);
        res.writeHead(200);
        return res.end(req.method === 'HEAD' ? undefined : entry.buffer);
    };

    const cached = getCacheEntry(targetUrl);
    if (cached) {
        recordCacheHit('media');
        return sendCachedMedia(cached);
    }

    if (req.method === 'GET' && inFlightMediaLoads.has(targetUrl)) {
        await inFlightMediaLoads.get(targetUrl).catch(() => null);
        const nowCached = getCacheEntry(targetUrl);
        if (nowCached) {
            recordCacheHit('media');
            return sendCachedMedia(nowCached);
        }
    }

    recordCacheMiss('media');
    if (req.method === 'GET' && !inFlightMediaLoads.has(targetUrl)) {
        let flightResolve;
        const flight = new Promise((resolve) => { flightResolve = resolve; });
        inFlightMediaLoads.set(targetUrl, flight);
        const cleanFlight = () => {
            inFlightMediaLoads.delete(targetUrl);
            if (flightResolve) {
                const done = flightResolve;
                flightResolve = null;
                done();
            }
        };
        return fetchAndProxyMedia(targetUrl, req, res, 0, cleanFlight);
    }

    return fetchAndProxyMedia(targetUrl, req, res, 0, null);
}

module.exports = {
    MEDIA_PATH_PREFIX,
    CDN_BUCKET_TO_ORIGIN,
    isDisallowedIpOrHost,
    ssrfSafeLookup,
    signMediaUrl,
    verifySignedMediaToken,
    resolveEffectivePublicServerUrl,
    getPublicMediaBaseUrl,
    rewriteMediaUrl,
    rewriteEmbeddedMediaUrlsInText,
    sanitizeAndRewritePublicPayload,
    getRewrittenCdnMap,
    sanitizePublicErrorMessage,
    handleMediaProxyRequest
};

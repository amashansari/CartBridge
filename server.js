/**
 * Universal Multi-Brand Catalog, Shopper Session & Order Relay API Server
 * Ready for Render deployment & on-demand Shopify storefront integration.
 *
 * Zero database & zero local/Shopify product storage:
 * - Catalog, OTP login, cart, past orders & COD placement run live via target store.
 * - Multi-store Shopify credentials & shopper sessions are sealed statelessly via MASTER_KEY.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const url = require('url');
const crypto = require('crypto');
const zlib = require('zlib');
const vm = require('vm');

// Lightweight zero-dependency .env loader (Render env vars take priority if already set)
(function loadLocalEnv() {
    try {
        const envPath = path.join(__dirname, '.env');
        if (!fs.existsSync(envPath)) return;
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx <= 0) continue;
            const key = trimmed.slice(0, eqIdx).trim();
            let val = trimmed.slice(eqIdx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
            if (process.env[key] === undefined) {
                process.env[key] = val;
            }
        }
    } catch {
        // Non-fatal
    }
})();

const { getCategories, getCategoryTree } = require('./categories');
const { dynamicApiRequest, buildUpstreamError, discoverStorePublicConfig } = require('./client');
const { getHomePageData, getBanners, normalizeProduct, normalizeSort } = require('./home');
const { getProductDetail } = require('./product');
const { getProductsByCategory } = require('./category_products');
const { searchProducts } = require('./search');
const {
    HttpError,
    normalizePlatform,
    decodeStoreKey,
    resolveMerchantConfig,
    applyMerchantAccessOverrides,
    extractRawSessionToken,
    normalizeUrl,
    normalizeHostIdentifier,
    isShopifyPreviewOrEditorHost,
    verifyDomainBinding,
    buildAllowedHostSet
} = require('./store_key');
const {
    buildSessionContext,
    sendOtp,
    verifyOtp,
    getCart,
    addToCart,
    updateCartQty,
    removeCartItem,
    getSavedAddress,
    lookupPincode,
    getPastOrders,
    cancelOrder,
    placeSourceOrder
} = require('./shopper_service');
const {
    createShopifyDraftCheckout,
    verifyShopifyAppProxyHmac,
    handleShopifyOrderWebhook,
    inspectShopifyAccessScopes,
    verifyMerchantSetupAndGenerateKey,
    verifyAndPrepareStoreEdit,
    removeShopifyWebhooksBestEffort
} = require('./shopify_bridge');
const {
    verifyCustomOrWordpressSetup,
    prepareCustomOrWordpressEdit
} = require('./platform_setup');
const {
    getPublicMediaBaseUrl,
    sanitizeAndRewritePublicPayload,
    getRewrittenCdnMap,
    sanitizePublicErrorMessage,
    handleMediaProxyRequest
} = require('./media_proxy');
const { renderSetupPage } = require('./setup_ui');
const db = require('./db');
const auth = require('./auth');
const { renderAdminLoginPage, renderAdminDashboardPage } = require('./admin_ui');

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

const BASE_CORS_HEADERS = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Store-URL, X-CB-Session, X-CB-Store-Key, X-Shopify-Domain',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
};

const SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "default-src 'self' 'unsafe-inline' https:; img-src * data: blob:; connect-src *;"
};

function isLocalhostHost(host) {
    const h = String(host || '').toLowerCase().split(':')[0];
    return h === 'localhost' || h === '127.0.0.1';
}

function getCorsOriginForRequest(req, merchant = null, { isAdmin = false, allowPublicAsset = false } = {}) {
    if (allowPublicAsset) return '*';
    const rawOrigin = String(req?.headers?.origin || '').trim();
    if (!rawOrigin || rawOrigin.toLowerCase() === 'null') return '';

    let originHost = '';
    try {
        const u = new URL(rawOrigin);
        if (!['https:', 'http:'].includes(u.protocol)) return '';
        originHost = u.hostname.toLowerCase();
    } catch {
        return '';
    }

    if (isAdmin) {
        const reqHost = String(req.headers.host || '').split(':')[0].toLowerCase();
        return (originHost && reqHost && originHost === reqHost) ? rawOrigin : '';
    }

    if (process.env.NODE_ENV === 'test' && isLocalhostHost(originHost)) {
        return rawOrigin;
    }

    if (isShopifyPreviewOrEditorHost(originHost)) {
        return rawOrigin;
    }

    if (merchant) {
        const merchantPlatform = normalizePlatform(merchant.platform || 'shopify');
        if (merchantPlatform === 'shopify' && merchant.shopify_store) {
            const allowedSet = buildAllowedHostSet(merchant.shopify_store, merchant.allowed_domains || []);
            return allowedSet.has(originHost) ? rawOrigin : '';
        }
        if ((merchantPlatform === 'custom' || merchantPlatform === 'wordpress') && Array.isArray(merchant.allowed_domains) && merchant.allowed_domains.length > 0) {
            const allowedSet = buildAllowedHostSet('', merchant.allowed_domains);
            return allowedSet.has(originHost) ? rawOrigin : '';
        }
    }

    if (originHost.endsWith('.myshopify.com')) {
        return rawOrigin;
    }

    return '';
}

async function resolvePreflightCorsHeaders(req, query = {}) {
    const rawOrigin = String(req?.headers?.origin || '').trim();
    if (!rawOrigin || rawOrigin.toLowerCase() === 'null') {
        return { ...BASE_CORS_HEADERS };
    }
    let originHost = '';
    try {
        const u = new URL(rawOrigin);
        if (!['https:', 'http:'].includes(u.protocol)) return { ...BASE_CORS_HEADERS };
        originHost = u.hostname.toLowerCase();
    } catch {
        return { ...BASE_CORS_HEADERS };
    }

    // Check explicit ?store_key= first if present in URL
    if (query.store_key) {
        try {
            const merchant = await resolveActiveMerchant(req, query, {}, { skipDomainBinding: true });
            const allowedOrigin = getCorsOriginForRequest(req, merchant);
            return {
                ...BASE_CORS_HEADERS,
                ...(allowedOrigin ? { 'Access-Control-Allow-Origin': allowedOrigin } : {})
            };
        } catch {
            return { ...BASE_CORS_HEADERS };
        }
    }

    const reqHost = String(req.headers.host || '').split(':')[0].toLowerCase();
    let allowOrigin = '';
    if (
        (process.env.NODE_ENV === 'test' && isLocalhostHost(originHost)) ||
        (reqHost && originHost === reqHost) ||
        isShopifyPreviewOrEditorHost(originHost) ||
        originHost.endsWith('.myshopify.com') ||
        (await db.isHostRegisteredInDb(originHost))
    ) {
        allowOrigin = rawOrigin;
    }

    return {
        ...BASE_CORS_HEADERS,
        ...(allowOrigin ? { 'Access-Control-Allow-Origin': allowOrigin } : {})
    };
}

// In-memory sliding-window rate limiter (DoS / Brute-Force / Denial-of-Wallet protection)
const rateLimitMap = new Map();
setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of rateLimitMap.entries()) {
        if (now > bucket.resetTime) {
            rateLimitMap.delete(key);
        }
    }
}, 60000).unref();

function checkRateLimit(key, maxRequests = 60, windowMs = 60000) {
    if (process.env.NODE_ENV === 'test' && process.env.ENABLE_RATE_LIMIT_IN_TEST !== '1') return;
    const now = Date.now();
    let bucket = rateLimitMap.get(key);
    if (!bucket || now > bucket.resetTime) {
        bucket = { count: 0, resetTime: now + windowMs };
        rateLimitMap.set(key, bucket);
    }
    bucket.count++;
    if (bucket.count > maxRequests) {
        const retryAfter = Math.max(1, Math.ceil((bucket.resetTime - now) / 1000));
        throw new HttpError(429, `Too many requests. Please retry after ${retryAfter} seconds.`, { retry_after: retryAfter });
    }
}

function getClientIp(req) {
    return req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || '127.0.0.1';
}

function sendJson(res, statusCode, data, extraHeaders = null) {
    const jsonStr = JSON.stringify(data, null, 2);
    const cors = extraHeaders || res._cbCorsHeaders || BASE_CORS_HEADERS;
    res.writeHead(statusCode, {
        ...SECURITY_HEADERS,
        ...cors,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(jsonStr)
    });
    res.end(jsonStr);
}

function sendHtml(res, statusCode, htmlStr) {
    res.writeHead(statusCode, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(htmlStr)
    });
    res.end(htmlStr);
}

function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let rejected = false;
        req.on('data', chunk => {
            if (rejected) return; // Discard trailing data to avoid TCP window deadlock
            total += chunk.length;
            if (total > maxBytes) {
                rejected = true;
                reject(new HttpError(413, 'Request body too large'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (!rejected) resolve(Buffer.concat(chunks));
        });
        req.on('error', reject);
    });
}

function parseRequestBody(req, rawBuf) {
    const contentType = req.headers['content-type'] || '';
    const str = rawBuf.toString('utf8').trim();
    if (!str) return {};
    if (contentType.includes('application/x-www-form-urlencoded')) {
        const params = new URLSearchParams(str);
        const obj = {};
        for (const [key, value] of params.entries()) {
            obj[key] = value;
        }
        return obj;
    }
    try {
        return JSON.parse(str);
    } catch {
        throw new HttpError(400, 'Invalid JSON or form payload');
    }
}

/**
 * Minimal zero-dependency state-machine JS minifier (strips comments & excess indentation
 * safely without corrupting string literals, template literals, or regex literals like https://).
 */
function stripJsCommentsAndCompact(code) {
    let out = '';
    const len = code.length;
    let i = 0;
    let state = 'NORMAL'; // NORMAL | SINGLE | DOUBLE | TEMPLATE | LINE_COMMENT | BLOCK_COMMENT | REGEX
    let regexInClass = false;
    let lastSigChar = ';';

    const regexPredecessors = new Set(['(', '[', '{', ',', '=', ':', ';', '!', '&', '|', '?', '+', '-', '*', '/', '%', '^', '~', '<', '>', '\n']);

    while (i < len) {
        const ch = code[i];
        const next = i + 1 < len ? code[i + 1] : '';

        if (state === 'LINE_COMMENT') {
            if (ch === '\n') {
                state = 'NORMAL';
                out += '\n';
                lastSigChar = '\n';
            }
            i++;
            continue;
        }
        if (state === 'BLOCK_COMMENT') {
            if (ch === '*' && next === '/') {
                state = 'NORMAL';
                i += 2;
                continue;
            }
            i++;
            continue;
        }
        if (state === 'SINGLE') {
            out += ch;
            if (ch === '\\' && next) {
                out += next;
                i += 2;
                continue;
            }
            if (ch === "'") {
                state = 'NORMAL';
                lastSigChar = "'";
            }
            i++;
            continue;
        }
        if (state === 'DOUBLE') {
            out += ch;
            if (ch === '\\' && next) {
                out += next;
                i += 2;
                continue;
            }
            if (ch === '"') {
                state = 'NORMAL';
                lastSigChar = '"';
            }
            i++;
            continue;
        }
        if (state === 'TEMPLATE') {
            out += ch;
            if (ch === '\\' && next) {
                out += next;
                i += 2;
                continue;
            }
            if (ch === '`') {
                state = 'NORMAL';
                lastSigChar = '`';
            }
            i++;
            continue;
        }
        if (state === 'REGEX') {
            out += ch;
            if (ch === '\\' && next) {
                out += next;
                i += 2;
                continue;
            }
            if (ch === '[') regexInClass = true;
            else if (ch === ']') regexInClass = false;
            else if (ch === '/' && !regexInClass) {
                state = 'NORMAL';
                lastSigChar = '/';
            }
            i++;
            continue;
        }

        // NORMAL state
        if (ch === '/' && next === '/') {
            state = 'LINE_COMMENT';
            i += 2;
            continue;
        }
        if (ch === '/' && next === '*') {
            state = 'BLOCK_COMMENT';
            i += 2;
            continue;
        }
        if (ch === "'") {
            state = 'SINGLE';
            out += ch;
            i++;
            continue;
        }
        if (ch === '"') {
            state = 'DOUBLE';
            out += ch;
            i++;
            continue;
        }
        if (ch === '`') {
            state = 'TEMPLATE';
            out += ch;
            i++;
            continue;
        }
        if (ch === '/' && regexPredecessors.has(lastSigChar)) {
            state = 'REGEX';
            regexInClass = false;
            out += ch;
            i++;
            continue;
        }

        out += ch;
        if (!/[ \t\r]/.test(ch)) {
            lastSigChar = ch;
        }
        i++;
    }

    return out
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .join('\n')
        .replace(/\/\/#\s*sourceMappingURL=.*$/gm, '');
}

const sdkBundleCache = new Map();

function getCompiledSdkBundle(mediaBaseUrl) {
    const sdkPath = path.join(__dirname, 'storefront_direct.js');
    const stat = fs.statSync(sdkPath);
    const cacheKey = `${stat.mtimeMs}::${mediaBaseUrl}`;
    if (sdkBundleCache.has(cacheKey)) {
        return sdkBundleCache.get(cacheKey);
    }

    let raw = fs.readFileSync(sdkPath, 'utf8');
    // Rewrite DEFAULT_CDN prefixes so compiled SDK does not embed cdn.cartpe.in literals
    raw = raw.replace(/https:\/\/cdn\.cartpe\.in\/images\//g, `${mediaBaseUrl}/c/`);

    let minified = stripJsCommentsAndCompact(raw);
    try {
        new vm.Script(minified, { filename: 'cartbridge.min.js' });
    } catch (e) {
        console.warn('[SDK Minifier] Verification warning, serving uncompacted safe bundle:', e.message);
        minified = raw;
    }

    const rawBuf = Buffer.from(minified, 'utf8');
    const gzipBuf = zlib.gzipSync(rawBuf, { level: 9 });
    const etag = `"cb-sdk-${crypto.createHash('sha256').update(rawBuf).digest('hex').slice(0, 16)}"`;
    const entry = { rawBuf, gzipBuf, etag };

    if (sdkBundleCache.size >= 20) {
        sdkBundleCache.clear();
    }
    sdkBundleCache.set(cacheKey, entry);
    return entry;
}

function sendSdkBundle(req, res, { versioned = false } = {}) {
    const mediaBase = getPublicMediaBaseUrl(req);
    const bundle = getCompiledSdkBundle(mediaBase);
    const clientEtag = req.headers['if-none-match'];
    const cacheControl = versioned
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=3600';

    if (clientEtag && clientEtag === bundle.etag) {
        res.writeHead(304, {
            'ETag': bundle.etag,
            'Cache-Control': cacheControl,
            'Vary': 'Accept-Encoding',
            'Access-Control-Allow-Origin': '*'
        });
        return res.end();
    }

    const acceptEncoding = String(req.headers['accept-encoding'] || '').toLowerCase();
    const supportsGzip = acceptEncoding.includes('gzip');
    const outBuf = supportsGzip ? bundle.gzipBuf : bundle.rawBuf;

    res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Max-Age': '86400',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': cacheControl,
        'Vary': 'Accept-Encoding',
        'ETag': bundle.etag,
        ...(supportsGzip ? { 'Content-Encoding': 'gzip' } : {}),
        'Content-Length': outBuf.length
    });
    return res.end(outBuf);
}

function isSensitiveProxyEndpoint(pathname) {
    return pathname === '/api/checkout/shopify-draft' ||
        pathname === '/api/orders' ||
        pathname === '/api/orders/cancel' ||
        pathname.startsWith('/api/auth/');
}

function getMerchantSupplierHosts(merchant) {
    if (!merchant?.source_url) return [];
    try {
        return [new URL(merchant.source_url).hostname.toLowerCase()];
    } catch {
        return [];
    }
}

function sendStorefrontJson(req, res, statusCode, data, merchant = null) {
    const mediaBase = getPublicMediaBaseUrl(req);
    const supplierHosts = getMerchantSupplierHosts(merchant);
    const sanitized = sanitizeAndRewritePublicPayload(data, mediaBase, { supplierHosts });
    return sendJson(res, statusCode, sanitized);
}

/**
 * Resolves merchant config from query, store_key, body, or headers and enforces active,
 * non-revoked, registered-domain, and App Proxy HMAC access checks.
 */
async function resolveActiveMerchant(req, query, body = {}, opts = {}) {
    let merchant = resolveMerchantConfig({ query, headers: req.headers, body, deferDomainBinding: true });
    const initialPlatform = normalizePlatform(merchant.platform || 'shopify');
    const targetDomain = (initialPlatform === 'custom' || initialPlatform === 'wordpress')
        ? (merchant.store_id || merchant.shopify_store || '')
        : (merchant.shopify_store || query.shop || req.headers['x-shopify-domain'] || req.headers['x-shopify-shop-domain'] || '');
    if (targetDomain || merchant.store_key) {
        const access = await db.verifyStoreAccess(targetDomain, merchant.store_key);
        if (!access.allowed) {
            throw new HttpError(403, access.message || 'This store has been suspended or disabled by the administrator.', { code: access.code || 'STORE_DISABLED' });
        }
        merchant = applyMerchantAccessOverrides(merchant, access);
    }

    const corsOrigin = getCorsOriginForRequest(req, merchant);
    if (opts.res) {
        opts.res._cbCorsHeaders = {
            ...BASE_CORS_HEADERS,
            ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {})
        };
    }

    const merchantPlatform = normalizePlatform(merchant.platform || 'shopify');
    const isShopifyPlatform = merchantPlatform === 'shopify';
    const pathname = opts.pathname || '';
    const hasProxySignature = isShopifyPlatform && query?.signature !== undefined && String(query.signature).trim() !== '';
    const requireProxyHmac = isShopifyPlatform &&
        isSensitiveProxyEndpoint(pathname) &&
        (process.env.REQUIRE_APP_PROXY_HMAC === '1' || Boolean(merchant?.require_app_proxy_hmac));

    let hasValidProxyHmac = false;
    if (hasProxySignature || requireProxyHmac) {
        const candidateSecrets = [
            merchant?.webhook_secret,
            process.env.SHOPIFY_API_SECRET,
            process.env.SHOPIFY_CLIENT_SECRET,
            process.env.SHOPIFY_APP_SECRET
        ];
        verifyShopifyAppProxyHmac(query, candidateSecrets, {
            authorizedStore: merchant.shopify_store,
            allowedDomains: merchant.allowed_domains || []
        });
        hasValidProxyHmac = true;
    }

    if (!opts.skipDomainBinding) {
        if (isShopifyPlatform && merchant.shopify_store) {
            verifyDomainBinding({
                headers: req.headers,
                query,
                body,
                authorizedStore: merchant.shopify_store,
                allowedDomains: merchant.allowed_domains || [],
                requireOrigin: process.env.REQUIRE_ORIGIN_FOR_STORE_KEY === '1',
                hasValidProxyHmac
            });
        } else if ((merchantPlatform === 'custom' || merchantPlatform === 'wordpress') && Array.isArray(merchant.allowed_domains) && merchant.allowed_domains.length > 0) {
            verifyDomainBinding({
                headers: req.headers,
                query,
                body,
                authorizedStore: '',
                allowedDomains: merchant.allowed_domains,
                requireOrigin: false,
                hasValidProxyHmac: false
            });
        }
    }

    return merchant;
}

/**
 * Resolves both merchant config (for Shopify Draft Orders) and shopper session context.
 * Enforces store active/disabled status and key revocation.
 */
async function resolveShopperAndMerchant(req, query, body = {}, opts = {}) {
    const merchant = opts.merchant || await resolveActiveMerchant(req, query, body, opts);
    const rawSession = extractRawSessionToken(req, body, query);
    const session = buildSessionContext({
        sessionToken: rawSession,
        storeUrl: merchant.source_url
    });
    return { merchant, session };
}

/**
 * Validates admin authentication from HttpOnly session cookie or Authorization header.
 * Redirects web visitors to /admin/login, or returns 401 for API requests.
 */
function requireAdmin(req, res) {
    const admin = auth.getAdminFromRequest(req);
    if (!admin) {
        if (req.url.startsWith('/api/')) {
            throw new HttpError(401, 'Admin authorization required');
        }
        res.writeHead(302, { Location: `/admin/login?redirect=${encodeURIComponent(req.url)}` });
        res.end();
        return null;
    }
    return admin;
}

function assertPublicBootstrapSafe(payload) {
    const serialized = JSON.stringify(payload || {});
    const secretLiterals = [
        process.env.MASTER_KEY,
        process.env.SUPABASE_KEY,
        process.env.SHOPIFY_ADMIN_TOKEN,
        process.env.SHOPIFY_ACCESS_TOKEN,
        process.env.SHOPIFY_WEBHOOK_SECRET,
        process.env.ADMIN_INITIAL_PASSWORD
    ].filter(v => v && String(v).trim().length >= 6);

    for (const secret of secretLiterals) {
        if (serialized.includes(String(secret).trim())) {
            throw new HttpError(500, 'Security validation failed on public bootstrap payload');
        }
    }
    if (/(?:shpat_|shpss_|cb_key_v1_|cb_adm_v1_|scrypt:)/.test(serialized)) {
        throw new HttpError(500, 'Security validation failed on public bootstrap payload');
    }
    return payload;
}

const server = http.createServer(async (req, res) => {
    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname.replace(/\/$/, '') || '/';
    const query = parsedUrl.query;

    if (req.method === 'OPTIONS') {
        const corsHeaders = (pathname.startsWith('/media/') || pathname.startsWith('/sdk/') || pathname === '/cb-storefront.js')
            ? { ...BASE_CORS_HEADERS, 'Access-Control-Allow-Origin': '*' }
            : await resolvePreflightCorsHeaders(req, query);
        res.writeHead(204, corsHeaders);
        return res.end();
    }

    // Static browser probes (no-op)
    if (pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
    }
    if (pathname === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('User-agent: *\nDisallow: /admin\n');
    }

    // Branded CDN / Image Proxy endpoint (/media/c/<bucket>/<file> or /media/s/<signed>)
    if (pathname.startsWith('/media/')) {
        try {
            checkRateLimit(`media_ip_${getClientIp(req)}`, Number(process.env.RATE_LIMIT_MEDIA_PER_MIN || 240), 60000);
            return handleMediaProxyRequest(req, res, pathname);
        } catch (err) {
            const status = err.statusCode || 429;
            if (status === 429 && err.details?.retry_after) {
                res.setHeader('Retry-After', String(err.details.retry_after));
            }
            return sendJson(res, status, { status: 'error', message: err.message });
        }
    }

    // Hosted minified/gzipped SDK bundle
    if ((pathname === '/sdk/cartbridge.min.js' || pathname === '/sdk/v1/cartbridge.min.js') && req.method === 'GET') {
        try {
            checkRateLimit(`sdk_ip_${getClientIp(req)}`, Number(process.env.RATE_LIMIT_MEDIA_PER_MIN || 240), 60000);
            return sendSdkBundle(req, res, { versioned: pathname.startsWith('/sdk/v1/') });
        } catch (err) {
            const status = err.statusCode || 500;
            return sendJson(res, status, { status: 'error', message: status === 429 ? err.message : 'Failed to load storefront SDK bundle' });
        }
    }

    if (pathname === '/cb-storefront.js' && req.method === 'GET') {
        return sendSdkBundle(req, res, { versioned: false });
    }

    let activeMerchant = null;
    try {
        // ------------------------------------------------------------
        // Shopify Orders Webhook (MUST verify raw body bytes before JSON parse)
        // ------------------------------------------------------------
        if (pathname === '/api/webhooks/shopify/orders-create' && req.method === 'POST') {
            const rawBody = await readRawBody(req);
            // Acknowledge within 3.0s so Shopify never hits its 5s webhook timeout & retries
            const result = await handleShopifyOrderWebhook(rawBody, req.headers, query, { fastAckTimeoutMs: 3000 });
            return sendJson(res, 200, { status: 'success', data: result });
        }

        const hasBodyMethod = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
        const rawBody = hasBodyMethod ? await readRawBody(req) : Buffer.alloc(0);
        const body = hasBodyMethod ? parseRequestBody(req, rawBody) : {};

        // Resolve storeUrl & enforce domain binding / rate limits on storefront routes
        let storeUrl = '';
        const isStorefrontRoute = pathname.startsWith('/api/') &&
                                  !pathname.startsWith('/api/admin') &&
                                  pathname !== '/api/setup/store-key';
        if (pathname.startsWith('/api/admin') || pathname === '/api/setup/store-key') {
            const adminCors = getCorsOriginForRequest(req, null, { isAdmin: true });
            res._cbCorsHeaders = {
                ...BASE_CORS_HEADERS,
                ...(adminCors ? { 'Access-Control-Allow-Origin': adminCors } : {})
            };
        }
        if (isStorefrontRoute) {
            const clientIp = getClientIp(req);
            checkRateLimit(`api_ip_${clientIp}`, Number(process.env.RATE_LIMIT_IP_PER_MIN || 120), 60000);
            activeMerchant = await resolveActiveMerchant(req, query, body, { res, pathname });
            if (activeMerchant.store_key) {
                const keyHash16 = crypto.createHash('sha256').update(activeMerchant.store_key).digest('hex').slice(0, 16);
                checkRateLimit(`api_key_${keyHash16}`, Number(process.env.RATE_LIMIT_STORE_PER_MIN || 600), 60000);
            }
            storeUrl = activeMerchant.source_url;
        }

        console.log(`[${new Date().toISOString()}] ${req.method} ${pathname}${storeUrl ? ` (Store: ${storeUrl})` : ''}`);

        // Health Check
        if (pathname === '/health' && req.method === 'GET') {
            return sendJson(res, 200, { status: 'healthy', uptime: process.uptime() });
        }

        // ============================================================
        // ADMIN AUTHENTICATION & DASHBOARD ROUTES
        // ============================================================

        // Admin Login Page
        if (pathname === '/admin/login' && req.method === 'GET') {
            const admin = auth.getAdminFromRequest(req);
            if (admin) {
                res.writeHead(302, { Location: '/admin' });
                return res.end();
            }
            return sendHtml(res, 200, renderAdminLoginPage('', query.redirect || '/admin'));
        }

        // Admin Login Submission
        if (pathname === '/admin/login' && req.method === 'POST') {
            checkRateLimit(`admin_login_${getClientIp(req)}`, 10, 60000);
            const email = (body.email || '').toLowerCase().trim();
            const password = String(body.password || '');
            const redirectTarget = body.redirect || query.redirect || '/admin';

            const adminUser = await db.getAdminByEmail(email);
            const isValid = adminUser && db.verifyPassword(password, adminUser.password_hash);

            if (!isValid) {
                const isJson = (req.headers['accept'] || '').includes('application/json');
                if (isJson) {
                    return sendJson(res, 401, { status: 'error', message: 'Invalid admin email or password' });
                }
                return sendHtml(res, 401, renderAdminLoginPage('Invalid email or password', redirectTarget));
            }

            const isHttps = req.headers['x-forwarded-proto'] === 'https' || req.connection?.encrypted;
            const token = auth.sealAdminSession({ id: adminUser.id, email: adminUser.email, role: adminUser.role });
            const cookie = auth.buildAdminSessionCookie(token, isHttps);

            const isJson = (req.headers['accept'] || '').includes('application/json');
            if (isJson) {
                res.setHeader('Set-Cookie', cookie);
                return sendJson(res, 200, { status: 'success', data: { redirect: redirectTarget } });
            }
            res.writeHead(302, {
                'Set-Cookie': cookie,
                'Location': redirectTarget
            });
            return res.end();
        }

        // Admin Logout
        if (pathname === '/admin/logout' && req.method === 'GET') {
            const isHttps = req.headers['x-forwarded-proto'] === 'https' || req.connection?.encrypted;
            res.writeHead(302, {
                'Set-Cookie': auth.buildAdminLogoutCookie(isHttps),
                'Location': '/admin/login'
            });
            return res.end();
        }

        // Admin Dashboard Page (Protected)
        if (pathname === '/admin' && req.method === 'GET') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            const proto = req.headers['x-forwarded-proto'] || 'https';
            const host = req.headers.host || '';
            const callbackBase = host ? `${proto}://${host}` : '';
            return sendHtml(res, 200, renderAdminDashboardPage({ admin, callbackBase }));
        }

        // Admin API: Overview Stats
        if (pathname === '/api/admin/stats' && req.method === 'GET') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            const stats = await db.getDashboardStats();
            return sendJson(res, 200, { status: 'success', data: stats });
        }

        // Admin API: List Users & Stores
        if (pathname === '/api/admin/stores' && req.method === 'GET') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            const result = await db.listUsersAndStores({
                search: query.q || query.search || '',
                status: query.status || 'all',
                platform: query.platform || 'all',
                page: parseInt(query.page, 10) || 1,
                limit: parseInt(query.limit, 10) || 50
            });
            return sendJson(res, 200, { status: 'success', data: result });
        }

        // Admin API: Store Connectivity Toggle (Enable/Disable)
        const storeStatusMatch = pathname.match(/^\/api\/admin\/stores\/([a-zA-Z0-9_\-]+)\/status$/);
        if (storeStatusMatch && req.method === 'POST') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            const storeId = storeStatusMatch[1];
            const newStatus = body.status;
            const result = await db.updateStoreStatus(storeId, newStatus);
            return sendJson(res, 200, { status: 'success', data: result });
        }

        // Admin API: Edit Store Details In-Place (keeps existing store_key unchanged)
        const storeEditMatch = pathname.match(/^\/api\/admin\/stores\/([a-zA-Z0-9_\-]+)(?:\/edit)?$/);
        if (storeEditMatch && (req.method === 'PUT' || req.method === 'PATCH' || (req.method === 'POST' && pathname.endsWith('/edit')))) {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            checkRateLimit(`admin_edit_${admin.id}`, 30, 60000);
            const storeId = storeEditMatch[1];
            const existing = await db.getStoreById(storeId);
            if (!existing) {
                throw new HttpError(404, 'Store not found');
            }

            const existingPlatform = db.normalizePlatform(existing.platform || existing.details?.platform || 'shopify');
            const proto = req.headers['x-forwarded-proto'] || 'https';
            const host = req.headers.host || '';
            const defaultBase = host ? `${proto}://${host}` : '';

            let updated;
            if (existingPlatform === 'custom' || existingPlatform === 'wordpress') {
                const prepared = await prepareCustomOrWordpressEdit({
                    existingStore: existing,
                    store_name: body.store_name,
                    source_url: body.source_url,
                    allowed_domains: body.allowed_domains
                });

                updated = await db.updateStoreInfo(storeId, {
                    platform: existingPlatform,
                    store_name: prepared.store_name,
                    shopify_domain: prepared.shopify_domain,
                    source_url: prepared.source_url,
                    user_name: body.user_name,
                    user_email: body.user_email,
                    user_phone: body.user_phone,
                    details: {
                        platform: existingPlatform,
                        allowed_domains: prepared.allowed_domains,
                        ...(prepared.categories_found !== undefined ? { categories_found: prepared.categories_found } : {}),
                        ...(prepared.override_key ? { active_config_key: prepared.override_key } : {}),
                        ...(body.user_name ? { merchant_name: String(body.user_name).trim() } : {}),
                        ...(body.user_email ? { merchant_email: String(body.user_email).trim() } : {}),
                        ...(body.user_phone !== undefined ? { merchant_phone: String(body.user_phone).trim() } : {})
                    }
                });
            } else {
                const prepared = await verifyAndPrepareStoreEdit({
                    existingStore: existing,
                    store_name: body.store_name,
                    shopify_domain: body.shopify_domain !== undefined ? body.shopify_domain : body.shopify_store,
                    source_url: body.source_url,
                    allowed_domains: body.allowed_domains,
                    shopify_token: body.shopify_token,
                    webhook_secret: body.webhook_secret,
                    callback_base_url: body.callback_base_url !== undefined ? body.callback_base_url : defaultBase
                });

                updated = await db.updateStoreInfo(storeId, {
                    platform: 'shopify',
                    store_name: prepared.store_name,
                    shopify_domain: prepared.shopify_domain,
                    source_url: prepared.source_url,
                    user_name: body.user_name,
                    user_email: body.user_email,
                    user_phone: body.user_phone,
                    details: {
                        ...prepared.detailsPatch,
                        platform: 'shopify',
                        ...(body.user_name ? { merchant_name: String(body.user_name).trim() } : {}),
                        ...(body.user_email ? { merchant_email: String(body.user_email).trim() } : {}),
                        ...(body.user_phone !== undefined ? { merchant_phone: String(body.user_phone).trim() } : {})
                    }
                });
            }

            return sendJson(res, 200, { status: 'success', data: updated });
        }

        // Admin API: Delete Store & Permanently Revoke Store Key
        const storeDeleteMatch = pathname.match(/^\/api\/admin\/stores\/([a-zA-Z0-9_\-]+)$/);
        if (storeDeleteMatch && req.method === 'DELETE') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            const storeId = storeDeleteMatch[1];
            const existing = await db.getStoreById(storeId);
            if (!existing) {
                throw new HttpError(404, 'Store not found');
            }
            const existingPlatform = db.normalizePlatform(existing.platform || existing.details?.platform || 'shopify');
            if (existingPlatform === 'shopify') {
                await removeShopifyWebhooksBestEffort(existing.store_key, existing.details?.active_config_key || '');
            }
            const result = await db.deleteStore(storeId);
            return sendJson(res, 200, { status: 'success', data: result });
        }

        // Admin API: Live Check Store Capabilities (Shopify Scopes or Source Catalog Reachability)
        const storeScopesMatch = pathname.match(/^\/api\/admin\/stores\/([a-zA-Z0-9_\-]+)\/check-scopes$/);
        if (storeScopesMatch && req.method === 'POST') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            checkRateLimit(`admin_check_scopes_${admin.id}`, 30, 60000);
            const storeId = storeScopesMatch[1];
            const store = await db.getStoreById(storeId);
            if (!store) {
                throw new HttpError(404, 'Store not found');
            }

            const checkedAt = new Date().toISOString();
            const storePlatform = db.normalizePlatform(store.platform || store.details?.platform || 'shopify');
            if (storePlatform === 'custom' || storePlatform === 'wordpress') {
                try {
                    const effectiveKey = store.details?.active_config_key || store.store_key;
                    const config = decodeStoreKey(effectiveKey);
                    const sourceToVerify = config.source_url || store.source_url;
                    const categories = await getCategories(sourceToVerify);
                    await db.updateStoreDetails(storeId, {
                        categories_found: categories.length,
                        missing_scopes: [],
                        granted_scopes: [],
                        ready_for_checkout: true,
                        token_error: null,
                        scopes_checked_at: checkedAt
                    });
                    return sendJson(res, 200, {
                        status: 'success',
                        data: {
                            store_id: store.id,
                            platform: storePlatform,
                            store_name: store.store_name,
                            shopify_domain: store.shopify_domain,
                            valid: true,
                            categories_found: categories.length,
                            missing_scopes: [],
                            granted_scopes: [],
                            ready_for_checkout: true,
                            token_error: null,
                            scopes_checked_at: checkedAt
                        }
                    });
                } catch (err) {
                    const catalogError = err.message || 'Failed to reach upstream source catalog';
                    await db.updateStoreDetails(storeId, {
                        token_error: catalogError,
                        scopes_checked_at: checkedAt
                    });
                    return sendJson(res, 200, {
                        status: 'success',
                        data: {
                            store_id: store.id,
                            platform: storePlatform,
                            store_name: store.store_name,
                            shopify_domain: store.shopify_domain,
                            valid: false,
                            missing_scopes: [],
                            token_error: catalogError,
                            scopes_checked_at: checkedAt
                        }
                    });
                }
            }

            try {
                const effectiveKey = store.details?.active_config_key || store.store_key;
                const config = decodeStoreKey(effectiveKey);
                const scopeInfo = await inspectShopifyAccessScopes(config.shopify_store, config.shopify_token);
                const mergedDomains = db.canonicalDomainList([
                    store.shopify_domain,
                    scopeInfo.shop?.myshopify_domain || '',
                    scopeInfo.shop?.domain || '',
                    ...(Array.isArray(store.details?.allowed_domains) ? store.details.allowed_domains : [])
                ]);
                await db.updateStoreDetails(storeId, {
                    allowed_domains: mergedDomains,
                    missing_scopes: scopeInfo.missingScopes,
                    granted_scopes: scopeInfo.scopes,
                    ready_for_checkout: scopeInfo.readyForCheckout,
                    token_error: null,
                    scopes_checked_at: checkedAt
                });
                return sendJson(res, 200, {
                    status: 'success',
                    data: {
                        store_id: store.id,
                        store_name: store.store_name,
                        shopify_domain: store.shopify_domain,
                        valid: true,
                        missing_scopes: scopeInfo.missingScopes,
                        granted_scopes: scopeInfo.scopes,
                        ready_for_checkout: scopeInfo.readyForCheckout,
                        token_error: null,
                        scopes_checked_at: checkedAt
                    }
                });
            } catch (err) {
                const tokenError = err.message || 'Failed to verify Shopify credentials';
                await db.updateStoreDetails(storeId, {
                    token_error: tokenError,
                    scopes_checked_at: checkedAt
                });
                return sendJson(res, 200, {
                    status: 'success',
                    data: {
                        store_id: store.id,
                        store_name: store.store_name,
                        shopify_domain: store.shopify_domain,
                        valid: false,
                        missing_scopes: Array.isArray(store.details?.missing_scopes) ? store.details.missing_scopes : [],
                        token_error: tokenError,
                        scopes_checked_at: checkedAt
                    }
                });
            }
        }

        // Admin API: Change Password
        if (pathname === '/api/admin/change-password' && req.method === 'POST') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            const curPass = body.current_password || '';
            const newPass = body.new_password || '';
            if (!newPass || newPass.length < 6) {
                throw new HttpError(400, 'New password must be at least 6 characters long');
            }
            const adminUser = await db.getAdminByEmail(admin.email);
            if (!adminUser || !db.verifyPassword(curPass, adminUser.password_hash)) {
                throw new HttpError(401, 'Current password is incorrect');
            }
            await db.updateAdminPassword(admin.id, newPass);
            return sendJson(res, 200, { status: 'success', message: 'Password updated successfully' });
        }

        // ============================================================
        // MIGRATED SETUP FUNCTIONALITY (Admin-Protected)
        // ============================================================

        // Legacy /setup -> Redirects to /admin#setup (or /admin/login)
        if (pathname === '/setup' && req.method === 'GET') {
            const admin = auth.getAdminFromRequest(req);
            if (admin) {
                res.writeHead(302, { Location: '/admin#setup' });
                return res.end();
            }
            res.writeHead(302, { Location: '/admin/login?redirect=%2Fadmin%23setup' });
            return res.end();
        }

        // Setup API (Available under /api/admin/setup/store-key & protected /api/setup/store-key)
        if ((pathname === '/api/admin/setup/store-key' || pathname === '/api/setup/store-key') && req.method === 'POST') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            checkRateLimit(`admin_setup_${admin.id}`, 20, 60000);

            const platform = db.normalizePlatform(body.platform || 'shopify', { strict: Boolean(body.platform) });
            const proto = req.headers['x-forwarded-proto'] || 'https';
            const host = req.headers.host || '';
            const defaultBase = host ? `${proto}://${host}` : '';

            if (platform === 'custom' || platform === 'wordpress') {
                const result = await verifyCustomOrWordpressSetup({
                    platform,
                    store_name: body.store_name,
                    source_url: body.source_url,
                    allowed_domains: body.allowed_domains || []
                });

                await db.saveStoreSetup({
                    platform,
                    store_name: result.store_name,
                    shopify_domain: result.shopify_store,
                    source_url: result.source_url,
                    store_key: result.store_key,
                    user_name: body.user_name || result.store_name || 'Store Owner',
                    user_email: body.user_email || '',
                    user_phone: body.user_phone || null,
                    details: {
                        platform,
                        categories_found: result.categories_found,
                        allowed_domains: result.allowed_domains || [],
                        webhook_status: 'not_applicable',
                        granted_scopes: [],
                        ready_for_checkout: true,
                        missing_scopes: [],
                        token_error: null,
                        scopes_checked_at: new Date().toISOString()
                    }
                });

                return sendJson(res, 200, { status: 'success', data: result });
            }

            const result = await verifyMerchantSetupAndGenerateKey({
                source_url: body.source_url,
                shopify_store: body.shopify_store,
                allowed_domains: body.allowed_domains || [],
                shopify_token: body.shopify_token,
                webhook_secret: body.webhook_secret || '',
                callback_base_url: body.callback_base_url || defaultBase
            });

            // Automatically persist connected store and merchant user in database
            await db.saveStoreSetup({
                platform: 'shopify',
                store_name: body.store_name || result.shopify_shop_name || 'Shopify Store',
                shopify_domain: result.shopify_domain || body.shopify_store,
                source_url: body.source_url,
                store_key: result.store_key,
                user_name: body.user_name || body.store_name || 'Store Owner',
                user_email: body.user_email || '',
                user_phone: body.user_phone || null,
                details: {
                    platform: 'shopify',
                    currency: result.shopify_currency,
                    categories_found: result.categories_found,
                    allowed_domains: result.allowed_domains || [],
                    webhook_status: result.webhook_status,
                    granted_scopes: result.granted_scopes,
                    ready_for_checkout: result.ready_for_checkout,
                    missing_scopes: result.missing_scopes,
                    token_error: null,
                    scopes_checked_at: new Date().toISOString()
                }
            });

            return sendJson(res, 200, { status: 'success', data: { platform: 'shopify', ...result } });
        }

        // Root Route -> Redirect browser to Admin Panel, or return minimal status for API requests
        if ((pathname === '/' || pathname === '') && req.method === 'GET') {
            const accept = req.headers['accept'] || '';
            if (accept.includes('application/json')) {
                return sendJson(res, 200, {
                    status: 'online',
                    service: 'CartBridge Gateway'
                });
            }
            res.writeHead(302, { Location: '/admin' });
            return res.end();
        }

        // ============================================================
        // CATALOG READ ROUTES (Rewritten CDN & Source-Domain Masked)
        // ============================================================
        if (pathname === '/api/products' && req.method === 'GET') {
            if (query.category) {
                const result = await getProductsByCategory(storeUrl, query.category, query);
                return sendStorefrontJson(req, res, 200, { status: 'success', data: result }, activeMerchant);
            }
            if (query.q || query.query) {
                const result = await searchProducts(storeUrl, query.q || query.query, query);
                return sendStorefrontJson(req, res, 200, { status: 'success', data: result }, activeMerchant);
            }

            const page = Math.max(1, parseInt(query.page, 10) || 1);
            const limit = Math.min(24, Math.max(1, parseInt(query.limit || query.per_page, 10) || 20));
            const sort = normalizeSort(query.sort || query.orderby);

            const payload = { page, per_page: limit, orderby: sort, with_count: 1 };
            if (query.minPrice !== undefined && query.minPrice !== '') payload.min_price = Number(query.minPrice);
            if (query.maxPrice !== undefined && query.maxPrice !== '') payload.max_price = Number(query.maxPrice);

            const searchTerm = (query.brand || query.search || query.search_key || '').trim();
            if (searchTerm) {
                payload.search_key = searchTerm;
            }
            if (query.size || query.sizes || query.size_id) {
                const sizeVal = query.size || query.sizes || query.size_id;
                const sizes = Array.isArray(sizeVal) ? sizeVal : String(sizeVal).split(',').map(s => s.trim()).filter(Boolean);
                if (sizes.length > 0) payload.size_id = sizes;
            }

            const response = await dynamicApiRequest(storeUrl, 'category-products', payload, true, { retryable: true });
            if (response.error || response.isTransientError || response.status >= 400 || !response.data || response.data?.status === false) {
                throw buildUpstreamError(response, 'Failed to fetch catalog');
            }
            const rawList = response.data?.data || [];
            const products = rawList.map(normalizeProduct);
            const total = response.data?.in_stock_count ?? response.data?.total_product ?? products.length;

            return sendStorefrontJson(req, res, 200, {
                status: 'success',
                data: {
                    pagination: { page, limit, total_in_stock: total, has_more: page * limit < total },
                    products
                }
            }, activeMerchant);
        }

        if (pathname === '/api/search' && req.method === 'GET') {
            const searchTerm = query.q || query.query || query.search || '';
            const result = await searchProducts(storeUrl, searchTerm, query);
            return sendStorefrontJson(req, res, 200, { status: 'success', data: result }, activeMerchant);
        }

        const categoryMatch = pathname.match(/^\/api\/categor(?:y|ies)\/([^\/]+)\/products$/);
        if (categoryMatch && req.method === 'GET') {
            const identifier = decodeURIComponent(categoryMatch[1]);
            const result = await getProductsByCategory(storeUrl, identifier, query);
            return sendStorefrontJson(req, res, 200, { status: 'success', data: result }, activeMerchant);
        }

        if (pathname === '/api/product' && req.method === 'GET') {
            const target = query.url || query.slug;
            if (!target) {
                throw new HttpError(400, 'Missing parameter: ?url=<full_product_url> or ?slug=<slug>');
            }
            const overrideStore = query.store ? normalizeUrl(query.store) : (String(target).startsWith('http') ? null : storeUrl);
            const product = await getProductDetail(target, overrideStore);
            return sendStorefrontJson(req, res, 200, { status: 'success', data: product }, activeMerchant);
        }

        if (pathname.startsWith('/api/product/') && req.method === 'GET') {
            const pathSlug = decodeURIComponent(pathname.replace('/api/product/', ''));
            const product = await getProductDetail(pathSlug, storeUrl);
            return sendStorefrontJson(req, res, 200, { status: 'success', data: product }, activeMerchant);
        }

        if (pathname === '/api/storefront/bootstrap' && req.method === 'GET') {
            const publicConfig = await discoverStorePublicConfig(storeUrl);
            const originBase = publicConfig.store_url;
            const mediaBase = getPublicMediaBaseUrl(req);
            const rewrittenCdn = getRewrittenCdnMap(publicConfig.cdn, mediaBase);
            const hideBootstrapSource = process.env.HIDE_SOURCE_DOMAINS === '1' || process.env.ENABLE_DIRECT_BOOTSTRAP === '0';

            const rawBootstrap = hideBootstrapSource
                ? {
                    cdn: rewrittenCdn,
                    direct_mode: { enabled: false }
                }
                : {
                    store_url: originBase,
                    aes_key: publicConfig.aes_key,
                    cdn: rewrittenCdn,
                    direct_mode: {
                        enabled: true,
                        method: 'POST',
                        encoding: 'multipart/form-data',
                        omit_custom_headers: true,
                        credentials: 'omit',
                        endpoints: {
                            category_products: `${originBase}/api/category-products`,
                            product_details: `${originBase}/api/product-details`,
                            all_category: `${originBase}/api/all-category`
                        }
                    }
                };

            const bootstrapPayload = assertPublicBootstrapSafe(rawBootstrap);
            return sendJson(res, 200, { status: 'success', data: bootstrapPayload });
        }

        if (pathname === '/api/home' && req.method === 'GET') {
            const homeData = await getHomePageData(storeUrl);
            return sendStorefrontJson(req, res, 200, { status: 'success', data: homeData }, activeMerchant);
        }

        if (pathname === '/api/home/banners' && req.method === 'GET') {
            const banners = await getBanners(storeUrl);
            return sendStorefrontJson(req, res, 200, { status: 'success', total: banners.length, data: banners }, activeMerchant);
        }

        if (pathname === '/api/categories' && req.method === 'GET') {
            const categories = await getCategories(storeUrl);
            return sendStorefrontJson(req, res, 200, { status: 'success', total: categories.length, data: categories }, activeMerchant);
        }

        if (pathname === '/api/categories/tree' && req.method === 'GET') {
            const tree = await getCategoryTree(storeUrl);
            return sendStorefrontJson(req, res, 200, { status: 'success', total: tree.length, data: tree }, activeMerchant);
        }

        // ============================================================
        // SHOPPER AUTH ROUTES (OTP Login)
        // ============================================================
        if (pathname === '/api/auth/send-otp' && req.method === 'POST') {
            checkRateLimit(`otp_send_${getClientIp(req)}_${body.mobile_no || ''}`, 5, 60000);
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const result = await sendOtp(session, { mobile_no: body.mobile_no, resend: body.resend });
            return sendStorefrontJson(req, res, 200, { status: 'success', data: result }, activeMerchant);
        }

        if (pathname === '/api/auth/verify-otp' && req.method === 'POST') {
            checkRateLimit(`otp_verify_${getClientIp(req)}_${body.mobile_no || ''}`, 10, 60000);
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const result = await verifyOtp(session, { mobile_no: body.mobile_no, otp: body.otp });
            return sendStorefrontJson(req, res, 200, {
                status: 'success',
                data: {
                    user: result.user,
                    session_token: result.session_token,
                    message: result.message
                }
            }, activeMerchant);
        }

        if (pathname === '/api/auth/me' && req.method === 'GET') {
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            if (!session.isAuthenticated) {
                return sendStorefrontJson(req, res, 200, { status: 'success', data: { authenticated: false, user: null, address: null } }, activeMerchant);
            }
            const profile = await getSavedAddress(session);
            return sendStorefrontJson(req, res, 200, {
                status: 'success',
                data: {
                    authenticated: true,
                    user: profile.session?.user || session.user,
                    address: profile.address,
                    session_token: profile.session_token
                }
            }, activeMerchant);
        }

        if (pathname === '/api/geo/pincode' && req.method === 'GET') {
            const cleanPin = String(query.pincode || query.pin || '').replace(/\D/g, '');
            if (!/^\d{6}$/.test(cleanPin)) {
                throw new HttpError(400, 'Please enter a valid 6-digit pincode.');
            }
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const geo = await lookupPincode(storeUrl, cleanPin, session);
            return sendStorefrontJson(req, res, 200, {
                status: 'success',
                data: geo || { city: '', state: '' }
            }, activeMerchant);
        }

        // ============================================================
        // LIVE CART ROUTES
        // ============================================================
        if (pathname === '/api/cart' && req.method === 'GET') {
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const result = await getCart(session);
            return sendStorefrontJson(req, res, 200, {
                status: 'success',
                data: {
                    ...result.cart,
                    authenticated: result.session.isAuthenticated,
                    session_token: result.session_token
                }
            }, activeMerchant);
        }

        if (pathname === '/api/cart/add' && req.method === 'POST') {
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const result = await addToCart(session, {
                product_id: body.product_id,
                slug: body.slug,
                size_id: body.size_id,
                size_name: body.size_name || body.size,
                qty: body.qty || body.quantity || 1,
                color: body.color || 0
            });
            return sendStorefrontJson(req, res, 200, {
                status: 'success',
                message: result.message,
                data: {
                    ...result.cart,
                    session_token: result.session_token
                }
            }, activeMerchant);
        }

        if (pathname === '/api/cart/update' && req.method === 'POST') {
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const cartId = body.cart_id || body.id;
            const quantity = body.qty || body.quantity || 1;
            const result = await updateCartQty(session, { cart_id: cartId, qty: quantity });
            return sendStorefrontJson(req, res, 200, {
                status: 'success',
                message: result.message,
                data: {
                    ...result.cart,
                    session_token: result.session_token
                }
            }, activeMerchant);
        }

        if (pathname === '/api/cart/remove' && req.method === 'POST') {
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const cartId = body.cart_id || body.id || body.add_to_cart_id;
            const result = await removeCartItem(session, { cart_id: cartId });
            return sendStorefrontJson(req, res, 200, {
                status: 'success',
                message: result.message,
                data: {
                    ...result.cart,
                    session_token: result.session_token
                }
            }, activeMerchant);
        }

        // ============================================================
        // PAST ORDERS ROUTES
        // ============================================================
        if (pathname === '/api/orders' && req.method === 'GET') {
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const result = await getPastOrders(session, {
                page: query.page,
                orderBy: query.orderBy || 'desc'
            });
            return sendStorefrontJson(req, res, 200, { status: 'success', data: result }, activeMerchant);
        }

        if (pathname === '/api/orders/cancel' && req.method === 'POST') {
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const result = await cancelOrder(session, { order_id: body.order_id });
            return sendStorefrontJson(req, res, 200, { status: 'success', data: result }, activeMerchant);
        }

        // ============================================================
        // CHECKOUT & ORDER PLACEMENT ROUTES
        // ============================================================
        if (pathname === '/api/checkout/shopify-draft' && req.method === 'POST') {
            if (activeMerchant && normalizePlatform(activeMerchant.platform || 'shopify') !== 'shopify') {
                throw new HttpError(400, 'Shopify Draft Checkout is only supported for Shopify stores. Use /api/checkout/order instead.');
            }
            const { merchant, session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const draft = await createShopifyDraftCheckout(merchant, session, {
                payment_mode: body.payment_mode || 'cod',
                shipping_address: body.shipping_address || null
            });
            return sendJson(res, 200, { status: 'success', data: draft });
        }

        if (pathname === '/api/checkout/order' && req.method === 'POST') {
            const { session } = await resolveShopperAndMerchant(req, query, body, { merchant: activeMerchant });
            const placed = await placeSourceOrder(session, {
                shippingAddress: body.shipping_address || body,
                paymentMode: body.payment_mode || 'cod',
                expectedItems: body.expected_items || [],
                coupon: body.coupon || {}
            });
            return sendStorefrontJson(req, res, 200, {
                status: 'success',
                data: {
                    message: placed.message,
                    payment_mode: placed.payment_mode,
                    order: placed.source_response,
                    session_token: placed.session_token
                }
            }, activeMerchant);
        }

        if (pathname === '/api/checkout/prepaid/init' && req.method === 'POST') {
            throw new HttpError(
                501,
                'Prepaid checkout (Razorpay/gateway) will be enabled in Phase 2. COD mode is currently active.'
            );
        }

        // 404 Fallback
        sendJson(res, 404, {
            status: 'error',
            message: `Endpoint not found: ${req.method} ${pathname}`
        });

    } catch (err) {
        const statusCode = err.statusCode || 500;
        if (statusCode === 503) {
            console.warn(`[UPSTREAM NOTICE 503] ${req.method} ${pathname}: ${err.message}`);
        } else if (statusCode >= 500 && statusCode !== 501) {
            console.error(`[SERVER ERROR] ${req.method} ${pathname}:`, err);
        } else {
            const detailStr = err.details ? ` ${JSON.stringify(err.details)}` : '';
            console.warn(`[CLIENT NOTICE ${statusCode}] ${req.method} ${pathname}: ${err.message}${detailStr}`);
        }

        // Sanitize internal error messages & scrub supplier domains from public API errors
        const supplierHosts = getMerchantSupplierHosts(activeMerchant);
        const rawClientMessage = (statusCode === 500)
            ? 'Internal Server Error'
            : (err.message || 'Internal Server Error');
        const clientMessage = (!pathname.startsWith('/api/admin') && pathname !== '/api/setup/store-key')
            ? sanitizePublicErrorMessage(rawClientMessage, supplierHosts)
            : rawClientMessage;

        const retryHeaders = (statusCode === 429 && err.details?.retry_after)
            ? { ...(res._cbCorsHeaders || BASE_CORS_HEADERS), 'Retry-After': String(err.details.retry_after) }
            : null;

        sendJson(res, statusCode, {
            status: 'error',
            message: clientMessage,
            ...(err.details ? { details: err.details } : {})
        }, retryHeaders);
    }
});

// Configure production reverse-proxy keep-alive alignments (Cloudflare / Render / ALB)
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

async function startServer(port = PORT, host = HOST) {
    try {
        await db.ensureDefaultAdmin();
    } catch (e) {
        console.warn('[Database] ensureDefaultAdmin warning:', e.message);
    }

    return new Promise((resolve) => {
        server.listen(port, host, () => {
            console.log(`\n======================================================`);
            console.log(` CartBridge Multi-Brand Gateway running at http://${host}:${port}`);
            console.log(` Admin Dashboard available at http://${host}:${port}/admin`);
            console.log(` Live Catalog + OTP Login + Cart + Shopify Order Relay`);
            console.log(`======================================================\n`);
            resolve(server);
        });
    });
}

// Graceful shutdown on SIGTERM / SIGINT signals
function gracefulShutdown(signal) {
    console.log(`\nReceived ${signal}. Shutting down CartBridge gracefully...`);
    server.close(() => {
        console.log('CartBridge HTTP server closed cleanly. Exiting.');
        process.exit(0);
    });
    setTimeout(() => {
        console.error('Forced exit after shutdown timeout.');
        process.exit(1);
    }, 10000).unref();
}

if (require.main === module) {
    startServer();
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));

    process.on('unhandledRejection', (reason) => {
        console.error('[UNHANDLED REJECTION]', reason);
    });

    process.on('uncaughtException', (err) => {
        console.error('[UNCAUGHT EXCEPTION]', err);
    });
}

module.exports = {
    server,
    startServer,
    assertPublicBootstrapSafe
};

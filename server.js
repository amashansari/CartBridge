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
const SERVER_LOG_BUFFER = [];
const MAX_SERVER_LOG_LINES = 100;
let outboundRequestCount = 0;
let outboundBytesTotal = 0;
const OUTBOUND_HISTORY = [];

function pushServerLog(level, args) {
    const msg = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    SERVER_LOG_BUFFER.push({ ts: new Date().toISOString(), level, msg: msg.slice(0, 500) });
    if (SERVER_LOG_BUFFER.length > MAX_SERVER_LOG_LINES) {
        SERVER_LOG_BUFFER.shift();
    }
}

const origLog = console.log.bind(console);
const origWarn = console.warn.bind(console);
const origError = console.error.bind(console);
console.log = (...args) => { pushServerLog('info', args); origLog(...args); };
console.warn = (...args) => { pushServerLog('warn', args); origWarn(...args); };
console.error = (...args) => { pushServerLog('error', args); origError(...args); };

if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (...args) => {
        outboundRequestCount += 1;
        return origFetch(...args);
    };
}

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
const { discoverStorePublicConfig } = require('./client');
const { getHomePageData, getBanners } = require('./home');
const { getProductDetail } = require('./product');
const { getProductsByCategory, listCatalogProducts } = require('./category_products');
const { searchProducts } = require('./search');
const {
    HttpError,
    normalizePlatform,
    decodeStoreKey,
    resolveMerchantConfig,
    applyMerchantAccessOverrides,
    extractRawSessionToken,
    normalizeUrl,
    normalizePublicServerUrl,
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
    syncShopifyOrderWebhook,
    removeShopifyWebhooksBestEffort
} = require('./shopify_bridge');
const {
    verifyCustomOrWordpressSetup,
    prepareCustomOrWordpressEdit
} = require('./platform_setup');
const {
    resolveEffectivePublicServerUrl,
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
const perfMonitor = require('./perf_monitor');

const MAX_CONCURRENT_REQUESTS = Math.max(20, Number(process.env.MAX_CONCURRENT_REQUESTS || 150));
const MAX_RATE_LIMIT_KEYS = Math.max(1000, Number(process.env.MAX_RATE_LIMIT_KEYS || 20000));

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
            const allowedSet = merchant._allowedHostSet || buildAllowedHostSet(merchant.shopify_store, merchant.allowed_domains || []);
            return allowedSet.has(originHost) ? rawOrigin : '';
        }
        if ((merchantPlatform === 'custom' || merchantPlatform === 'wordpress') && Array.isArray(merchant.allowed_domains) && merchant.allowed_domains.length > 0) {
            const allowedSet = merchant._allowedHostSet || buildAllowedHostSet('', merchant.allowed_domains);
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
        if (!bucket && rateLimitMap.size >= MAX_RATE_LIMIT_KEYS) {
            const oldestKey = rateLimitMap.keys().next().value;
            rateLimitMap.delete(oldestKey);
        }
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

function sendSerializedBuffer(res, statusCode, { rawBuf, gzipBuf }, extraHeaders = null) {
    const cors = extraHeaders || res._cbCorsHeaders || BASE_CORS_HEADERS;
    const acceptEncoding = String(res._cbAcceptEncoding || '').toLowerCase();
    const shouldGzip = Boolean(gzipBuf) && acceptEncoding.includes('gzip');
    const outBuf = shouldGzip ? gzipBuf : rawBuf;
    const baseVary = cors?.Vary || cors?.vary || 'Origin';
    const varyHeader = String(baseVary).toLowerCase().includes('accept-encoding')
        ? baseVary
        : `${baseVary}, Accept-Encoding`;

    res.writeHead(statusCode, {
        ...SECURITY_HEADERS,
        ...cors,
        'Content-Type': 'application/json',
        'Vary': varyHeader,
        ...(shouldGzip ? { 'Content-Encoding': 'gzip' } : {}),
        'Content-Length': outBuf.length
    });
    res.end(outBuf);
}

function sendJson(res, statusCode, data, extraHeaders = null) {
    const jsonStr = JSON.stringify(data);
    const rawBuf = Buffer.from(jsonStr, 'utf8');
    const acceptEncoding = String(res._cbAcceptEncoding || '').toLowerCase();
    const gzipBuf = (rawBuf.length >= 1024 && acceptEncoding.includes('gzip'))
        ? zlib.gzipSync(rawBuf, { level: 6 })
        : null;
    return sendSerializedBuffer(res, statusCode, { rawBuf, gzipBuf }, extraHeaders);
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
    const parts = [];
    const len = code.length;
    let i = 0;
    let spanStart = 0;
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
                spanStart = i;
                lastSigChar = '\n';
            }
            i++;
            continue;
        }
        if (state === 'BLOCK_COMMENT') {
            if (ch === '*' && next === '/') {
                state = 'NORMAL';
                i += 2;
                spanStart = i;
                continue;
            }
            i++;
            continue;
        }
        if (state === 'SINGLE') {
            if (ch === '\\' && next) {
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
            if (ch === '\\' && next) {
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
            if (ch === '\\' && next) {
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
            if (ch === '\\' && next) {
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
            if (i > spanStart) parts.push(code.slice(spanStart, i));
            state = 'LINE_COMMENT';
            i += 2;
            continue;
        }
        if (ch === '/' && next === '*') {
            if (i > spanStart) parts.push(code.slice(spanStart, i));
            state = 'BLOCK_COMMENT';
            i += 2;
            continue;
        }
        if (ch === "'") {
            state = 'SINGLE';
            i++;
            continue;
        }
        if (ch === '"') {
            state = 'DOUBLE';
            i++;
            continue;
        }
        if (ch === '`') {
            state = 'TEMPLATE';
            i++;
            continue;
        }
        if (ch === '/' && regexPredecessors.has(lastSigChar)) {
            state = 'REGEX';
            regexInClass = false;
            i++;
            continue;
        }

        if (!/[ \t\r]/.test(ch)) {
            lastSigChar = ch;
        }
        i++;
    }

    if (spanStart < len && state !== 'LINE_COMMENT' && state !== 'BLOCK_COMMENT') {
        parts.push(code.slice(spanStart));
    }

    return parts
        .join('')
        .replace(/\r/g, '')
        .replace(/^[ \t]+|[ \t]+$/gm, '')
        .replace(/\n{2,}/g, '\n')
        .replace(/\/\/#\s*sourceMappingURL=.*$/gm, '')
        .trim();
}

const sdkBundleCache = new Map();
const MAX_SDK_BUNDLE_CACHE = 32;
let sdkTemplateCache = { mtimeMs: 0, checkedAt: 0, template: '' };
const SDK_STAT_CHECK_INTERVAL_MS = 15000;

function getMinifiedSdkTemplate() {
    const sdkPath = path.join(__dirname, 'storefront_direct.js');
    const now = Date.now();
    if (sdkTemplateCache.template && (now - sdkTemplateCache.checkedAt < SDK_STAT_CHECK_INTERVAL_MS)) {
        return sdkTemplateCache;
    }

    const stat = fs.statSync(sdkPath);
    sdkTemplateCache.checkedAt = now;
    if (sdkTemplateCache.template && sdkTemplateCache.mtimeMs === stat.mtimeMs) {
        return sdkTemplateCache;
    }

    const raw = fs.readFileSync(sdkPath, 'utf8');
    let minified = stripJsCommentsAndCompact(raw);
    try {
        new vm.Script(minified, { filename: 'cartbridge.min.js' });
    } catch (e) {
        console.warn('[SDK Minifier] Verification warning, serving uncompacted safe bundle:', e.message);
        minified = raw;
    }

    sdkTemplateCache = { mtimeMs: stat.mtimeMs, checkedAt: now, template: minified };
    return sdkTemplateCache;
}

function getRequestOrigin(req) {
    const rawHost = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
    const safeHost = rawHost.replace(/[^a-zA-Z0-9.:-]/g, '');
    if (!safeHost) return '';
    const rawProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const proto = (rawProto === 'http' || rawProto === 'https')
        ? rawProto
        : (req?.socket?.encrypted || process.env.NODE_ENV === 'production' ? 'https' : 'http');
    return `${proto}://${safeHost}`;
}

function getCompiledSdkBundle(mediaBaseUrl, publicServerUrl = '') {
    const tpl = getMinifiedSdkTemplate();
    const cacheKey = `${tpl.mtimeMs}::${mediaBaseUrl}::${publicServerUrl}`;
    const hit = sdkBundleCache.get(cacheKey);
    if (hit) {
        perfMonitor.recordCacheHit('sdk');
        return hit;
    }
    perfMonitor.recordCacheMiss('sdk');

    // Substitute per-tenant URLs directly into pre-compiled template (zero re-minification)
    let compiled = tpl.template.replace(/https:\/\/cdn\.cartpe\.in\/images\//g, `${mediaBaseUrl}/c/`);
    compiled = compiled.replace(/__CB_PUBLIC_SERVER_URL__/g, publicServerUrl || '');

    const rawBuf = Buffer.from(compiled, 'utf8');
    const gzipBuf = zlib.gzipSync(rawBuf, { level: 6 });
    const etag = `"cb-sdk-${crypto.createHash('sha256').update(rawBuf).digest('hex').slice(0, 16)}"`;
    const entry = { rawBuf, gzipBuf, etag };

    if (sdkBundleCache.size >= MAX_SDK_BUNDLE_CACHE) {
        sdkBundleCache.delete(sdkBundleCache.keys().next().value);
    }
    sdkBundleCache.set(cacheKey, entry);
    return entry;
}

async function resolveOptionalSdkMerchant(query = {}, headers = {}) {
    const rawKey = String(query?.store_key || headers?.['x-cb-store-key'] || '').trim();
    if (!rawKey) return null;
    try {
        let merchant = resolveMerchantConfig({ storeKey: rawKey, deferDomainBinding: true });
        const initialPlatform = normalizePlatform(merchant.platform || 'shopify');
        const targetDomain = (initialPlatform === 'custom' || initialPlatform === 'wordpress')
            ? (merchant.store_id || merchant.shopify_store || '')
            : (merchant.shopify_store || query?.shop || '');
        const access = await db.verifyStoreAccess(targetDomain, merchant.store_key);
        if (!access.allowed) return null;
        merchant = applyMerchantAccessOverrides(merchant, access);
        return merchant;
    } catch {
        return null;
    }
}

async function sendSdkBundle(req, res, { versioned = false, query = {} } = {}) {
    await db.getPublicServerUrl().catch(() => '');
    const sdkMerchant = await resolveOptionalSdkMerchant(query, req.headers);
    const publicServerUrl = resolveEffectivePublicServerUrl(req, sdkMerchant);
    const mediaBase = getPublicMediaBaseUrl(req, sdkMerchant);
    const bundle = getCompiledSdkBundle(mediaBase, publicServerUrl);
    const clientEtag = req.headers['if-none-match'];
    const cacheControl = versioned
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=300, must-revalidate';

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
    if (merchant?._supplierHosts) return merchant._supplierHosts;
    if (!merchant?.source_url) return [];
    try {
        return [new URL(merchant.source_url).hostname.toLowerCase()];
    } catch {
        return [];
    }
}

function isPublicCatalogGetPath(rawUrl) {
    const cleanPath = String(rawUrl || '').split('?')[0].replace(/\/$/, '') || '/';
    return cleanPath === '/api/home' ||
        cleanPath === '/api/home/banners' ||
        cleanPath === '/api/categories' ||
        cleanPath === '/api/categories/tree' ||
        cleanPath === '/api/products' ||
        cleanPath === '/api/search' ||
        cleanPath === '/api/product' ||
        cleanPath.startsWith('/api/product/') ||
        /^\/api\/categor(?:y|ies)\/[^/]+\/products$/.test(cleanPath) ||
        cleanPath === '/api/geo/pincode' ||
        cleanPath === '/api/storefront/bootstrap';
}

const storefrontResponseCache = new WeakMap();
const MAX_VARIANTS_PER_RESPONSE_OBJ = 8;

const INTERNAL_RESPONSE_KEYS = new Set(['supplier_pid', 'base_price', 'margin_amount', 'supplier_id', 'source_url']);

function stripInternalFields(val) {
    if (!val || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(stripInternalFields);
    const out = {};
    for (const [k, v] of Object.entries(val)) {
        if (INTERNAL_RESPONSE_KEYS.has(k)) continue;
        out[k] = stripInternalFields(v);
    }
    return out;
}

function sendStorefrontJson(req, res, statusCode, data, merchant = null) {
    data = stripInternalFields(data);
    const mediaBase = getPublicMediaBaseUrl(req, merchant);
    const supplierHosts = getMerchantSupplierHosts(merchant);
    const cacheHeaders = (req.method === 'GET' && statusCode === 200)
        ? {
            ...(res._cbCorsHeaders || BASE_CORS_HEADERS),
            'Cache-Control': isPublicCatalogGetPath(req.url) ? 'private, max-age=20' : 'no-store'
        }
        : null;

    if (process.env.DISABLE_MEDIA_PROXY === '1') {
        return sendJson(res, statusCode, data, cacheHeaders);
    }

    const canReuseSerialized = (
        req.method === 'GET' &&
        statusCode === 200 &&
        process.env.DISABLE_CATALOG_CACHE !== '1' &&
        data &&
        data.status === 'success' &&
        data.data &&
        typeof data.data === 'object' &&
        isPublicCatalogGetPath(req.url)
    );

    if (canReuseSerialized) {
        const variantKey = `${mediaBase}::${supplierHosts.join(',')}::${data.total ?? ''}::${data.message ?? ''}`;
        let variantMap = storefrontResponseCache.get(data.data);
        if (!variantMap) {
            variantMap = new Map();
            storefrontResponseCache.set(data.data, variantMap);
        }
        const hit = variantMap.get(variantKey);
        if (hit) {
            perfMonitor.recordCacheHit('response_buf');
            return sendSerializedBuffer(res, statusCode, hit, cacheHeaders);
        }
        perfMonitor.recordCacheMiss('response_buf');
        const sanitized = sanitizeAndRewritePublicPayload(data, mediaBase, { supplierHosts });
        const rawBuf = Buffer.from(JSON.stringify(sanitized), 'utf8');
        const gzipBuf = rawBuf.length >= 1024 ? zlib.gzipSync(rawBuf, { level: 6 }) : null;
        const entry = { rawBuf, gzipBuf };
        if (variantMap.size >= MAX_VARIANTS_PER_RESPONSE_OBJ) {
            variantMap.delete(variantMap.keys().next().value);
        }
        variantMap.set(variantKey, entry);
        return sendSerializedBuffer(res, statusCode, entry, cacheHeaders);
    }

    const sanitized = sanitizeAndRewritePublicPayload(data, mediaBase, { supplierHosts });
    return sendJson(res, statusCode, sanitized, cacheHeaders);
}

/**
 * Resolves merchant config from query, store_key, body, or headers and enforces active,
 * non-revoked, registered-domain, and App Proxy HMAC access checks.
 */
const resolvedMerchantCache = new Map();
const RESOLVED_MERCHANT_TTL_MS = 30 * 1000;
const MAX_RESOLVED_MERCHANT_CACHE = 256;

async function resolveActiveMerchant(req, query, body = {}, opts = {}) {
    await db.getPublicServerUrl().catch(() => '');

    let rawStoreKey = String(body?.store_key || query?.store_key || req.headers?.['x-cb-store-key'] || '').trim();
    const rawShop = String(query?.shop || req.headers?.['x-shopify-domain'] || req.headers?.['x-shopify-shop-domain'] || '').trim().toLowerCase();
    if (!rawStoreKey && rawShop && query?.signature) {
        const lookedUpKey = await db.getStoreKeyByDomain(rawShop).catch(() => '');
        if (lookedUpKey) {
            rawStoreKey = lookedUpKey;
            req.headers['x-cb-store-key'] = lookedUpKey;
        }
    }
    const epoch = db.getStatusCacheEpoch();
    const fastCacheKey = rawStoreKey ? `${epoch}::${rawStoreKey}::${rawShop}` : '';

    let merchant = null;
    if (fastCacheKey) {
        const hit = resolvedMerchantCache.get(fastCacheKey);
        if (hit && (Date.now() - hit.at < RESOLVED_MERCHANT_TTL_MS)) {
            merchant = hit.merchant;
        }
    }

    if (!merchant) {
        merchant = resolveMerchantConfig({ query, headers: req.headers, body, deferDomainBinding: true });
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

        const effPlatform = normalizePlatform(merchant.platform || 'shopify');
        const allowedSet = (effPlatform === 'shopify' && merchant.shopify_store)
            ? buildAllowedHostSet(merchant.shopify_store, merchant.allowed_domains || [])
            : ((effPlatform === 'custom' || effPlatform === 'wordpress') && Array.isArray(merchant.allowed_domains) && merchant.allowed_domains.length > 0
                ? buildAllowedHostSet('', merchant.allowed_domains)
                : new Set());
        const keyHash16 = merchant.store_key
            ? crypto.createHash('sha256').update(merchant.store_key).digest('hex').slice(0, 16)
            : '';
        let supplierHosts = [];
        try {
            if (merchant.source_url) supplierHosts = [new URL(merchant.source_url).hostname.toLowerCase()];
        } catch {
            supplierHosts = [];
        }
        merchant._allowedHostSet = allowedSet;
        merchant._keyHash16 = keyHash16;
        merchant._supplierHosts = supplierHosts;

        if (fastCacheKey) {
            if (resolvedMerchantCache.size >= MAX_RESOLVED_MERCHANT_CACHE) {
                resolvedMerchantCache.delete(resolvedMerchantCache.keys().next().value);
            }
            resolvedMerchantCache.set(fastCacheKey, { merchant, at: Date.now() });
        }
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
                allowedSet: merchant._allowedHostSet,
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
                allowedSet: merchant._allowedHostSet,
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
    res._cbAcceptEncoding = String(req.headers['accept-encoding'] || '');
    const parsedUrl = url.parse(req.url, true);
    const rawPathname = parsedUrl.pathname.replace(/\/$/, '') || '/';
    const pathname = rawPathname.startsWith('/apps/cartbridge/')
        ? rawPathname.slice('/apps/cartbridge'.length)
        : (rawPathname === '/apps/cartbridge' ? '/' : rawPathname);
    const query = parsedUrl.query;

    const reqStartMs = perfMonitor.beginHttpRequest();
    let metricRecorded = false;
    const finalizeRequestMetrics = () => {
        if (metricRecorded) return;
        metricRecorded = true;
        perfMonitor.endHttpRequest(pathname, res.statusCode || 200, reqStartMs);
    };
    res.once('finish', finalizeRequestMetrics);
    res.once('close', finalizeRequestMetrics);

    if (pathname !== '/health' && perfMonitor.getActiveRequests() > MAX_CONCURRENT_REQUESTS) {
        perfMonitor.recordShedRequest();
        return sendJson(
            res,
            503,
            { status: 'error', message: 'Server is busy handling traffic. Please retry shortly.' },
            { ...BASE_CORS_HEADERS, 'Retry-After': '2' }
        );
    }

    if (req.method === 'OPTIONS') {
        const corsHeaders = (pathname.startsWith('/media/') || pathname.startsWith('/sdk/') || pathname === '/cb-storefront.js')
            ? { ...BASE_CORS_HEADERS, 'Access-Control-Allow-Origin': '*' }
            : await resolvePreflightCorsHeaders(req, query);
        res.writeHead(204, corsHeaders);
        return res.end();
    }

    // Fast-path lightweight health check (zero DB/upstream calls, zero noisy stdout logging)
    if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (req.method === 'HEAD') {
            res.writeHead(200, { 'Content-Type': 'application/json', ...SECURITY_HEADERS });
            return res.end();
        }
        return sendJson(res, 200, { status: 'healthy', uptime: process.uptime() });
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

    const HONEYPOT_TRAP_PATHS = new Set([
        '/.env',
        '/.git/config',
        '/wp-login.php',
        '/wp-admin',
        '/api/v1/export-products',
        '/api/admin/dump',
        '/api/debug/env'
    ]);
    if (HONEYPOT_TRAP_PATHS.has(pathname)) {
        console.warn(`[HONEYPOT TRAP] ${getClientIp(req)} ${req.method} ${pathname}`);
        return sendJson(res, 403, { status: 'error', message: 'Forbidden', details: { code: 'HONEYPOT_TRAP' } });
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
            return await sendSdkBundle(req, res, { versioned: pathname.startsWith('/sdk/v1/'), query });
        } catch (err) {
            const status = err.statusCode || 500;
            return sendJson(res, status, { status: 'error', message: status === 429 ? err.message : 'Failed to load storefront SDK bundle' });
        }
    }

    if (pathname === '/cb-storefront.js' && req.method === 'GET') {
        return await sendSdkBundle(req, res, { versioned: false, query });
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
                const keyHash16 = activeMerchant._keyHash16 || crypto.createHash('sha256').update(activeMerchant.store_key).digest('hex').slice(0, 16);
                checkRateLimit(`api_key_${keyHash16}`, Number(process.env.RATE_LIMIT_STORE_PER_MIN || 600), 60000);
            }
            storeUrl = activeMerchant.source_url;
        }

        if (process.env.QUIET_REQUEST_LOGS !== '1') {
            console.log(`[${new Date().toISOString()}] ${req.method} ${pathname}${storeUrl ? ` (Store: ${storeUrl})` : ''}`);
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
            const savedServerUrl = await db.getPublicServerUrl();
            const requestOrigin = getRequestOrigin(req);
            const callbackBase = savedServerUrl || requestOrigin;
            return sendHtml(res, 200, renderAdminDashboardPage({ admin, callbackBase, savedServerUrl, requestOrigin }));
        }

        // Admin API: Read Global / Default Public CartBridge Server URL
        if (pathname === '/api/admin/settings/server-url' && req.method === 'GET') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            const savedServerUrl = await db.getPublicServerUrl({ forceRefresh: true });
            const requestOrigin = getRequestOrigin(req);
            return sendJson(res, 200, {
                status: 'success',
                data: {
                    public_server_url: savedServerUrl,
                    effective_default_url: savedServerUrl || requestOrigin,
                    request_origin: requestOrigin,
                    env_cdn_override: Boolean(process.env.PUBLIC_CDN_BASE_URL)
                }
            });
        }

        // Admin API: Update Global / Default Public CartBridge Server URL across platforms
        if (pathname === '/api/admin/settings/server-url' && (req.method === 'PUT' || req.method === 'POST' || req.method === 'PATCH')) {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            checkRateLimit(`admin_settings_${admin.id}`, 30, 60000);

            const rawUrl = body.public_server_url !== undefined ? body.public_server_url : body.callback_base_url;
            const cleanUrl = normalizePublicServerUrl(rawUrl, { allowEmpty: false });
            const applyToAllStores = body.apply_to_all_stores !== false && body.apply_to_all_stores !== 'false';

            const saveResult = await db.setPublicServerUrl(cleanUrl, { applyToAllStores });

            let shopifyWebhooksSynced = 0;
            const shopifyWebhookWarnings = [];
            for (const s of (saveResult.updated_stores || [])) {
                if (s.platform !== 'shopify') continue;
                try {
                    const effectiveKey = s.details?.active_config_key || s.store_key;
                    if (!effectiveKey) continue;
                    const cfg = decodeStoreKey(effectiveKey);
                    if (!cfg.shopify_store || !cfg.shopify_token || !cfg.webhook_secret) continue;
                    const granted = Array.isArray(s.details?.granted_scopes) ? s.details.granted_scopes : [];
                    const hasReadOrders = granted.includes('read_orders') || granted.includes('write_orders');
                    if (!hasReadOrders) continue;
                    const syncRes = await syncShopifyOrderWebhook({
                        shopify_store: cfg.shopify_store,
                        shopify_token: cfg.shopify_token,
                        webhook_secret: cfg.webhook_secret,
                        callback_base_url: cleanUrl,
                        webhook_store_key: s.store_key,
                        has_read_orders: hasReadOrders
                    });
                    await db.updateStoreDetails(s.id, {
                        webhook_status: syncRes.webhookStatus,
                        ...(syncRes.webhookAddress ? { webhook_address: syncRes.webhookAddress } : {})
                    });
                    if (syncRes.webhookStatus === 'registered' || syncRes.webhookStatus === 'already_registered') {
                        shopifyWebhooksSynced++;
                    } else if (syncRes.webhookStatus && syncRes.webhookStatus.startsWith('failed:')) {
                        shopifyWebhookWarnings.push(`${s.store_name}: ${syncRes.webhookStatus}`);
                    }
                } catch (whErr) {
                    shopifyWebhookWarnings.push(`${s.store_name}: ${whErr.message}`);
                }
            }

            sdkBundleCache.clear();
            return sendJson(res, 200, {
                status: 'success',
                data: {
                    public_server_url: saveResult.public_server_url,
                    persisted_in: saveResult.persisted_in,
                    schema_migration_required: saveResult.schema_migration_required,
                    stores_updated: saveResult.stores_updated,
                    shopify_webhooks_synced: shopifyWebhooksSynced,
                    shopify_webhook_warnings: shopifyWebhookWarnings
                }
            });
        }

        // Admin API: Overview Stats
        if (pathname === '/api/admin/metrics' && req.method === 'GET') {
            const mem = process.memoryUsage();
            const cpu = process.cpuUsage();
            OUTBOUND_HISTORY.push({
                ts: new Date().toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' }),
                kb: Math.round(outboundBytesTotal / 1024),
                reqs: outboundRequestCount
            });
            if (OUTBOUND_HISTORY.length > 24) OUTBOUND_HISTORY.shift();
            return sendJson(res, 200, {
                status: 'success',
                data: {
                    uptime_seconds: Math.floor(process.uptime()),
                    memory_mb: {
                        rss: Math.round(mem.rss / 1048576),
                        heap_used: Math.round(mem.heapUsed / 1048576),
                        heap_total: Math.round(mem.heapTotal / 1048576)
                    },
                    cpu_ms: {
                        user: Math.round(cpu.user / 1000),
                        system: Math.round(cpu.system / 1000)
                    },
                    outbound_requests: outboundRequestCount,
                    outbound_kb: Math.round(outboundBytesTotal / 1024),
                    outbound_history: OUTBOUND_HISTORY,
                    logs: SERVER_LOG_BUFFER.slice(-100).reverse()
                }
            });
        }

        if (pathname === '/api/admin/server-control' && req.method === 'POST') {
            const action = String(body?.action || '').toLowerCase();
            if (!['start', 'stop', 'restart'].includes(action)) {
                return sendJson(res, 400, { status: 'error', message: 'Invalid action. Use start, stop, or restart.' });
            }
            const renderKey = String(process.env.RENDER_API_KEY || '').trim();
            const serviceId = String(body?.service_id || process.env.RENDER_SERVICE_ID || '').trim();
            if (renderKey && serviceId) {
                const endpointMap = { start: 'resume', stop: 'suspend', restart: 'restart' };
                const rRes = await fetch(`https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/${endpointMap[action]}`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${renderKey}`, Accept: 'application/json' }
                });
                if (!rRes.ok) {
                    return sendJson(res, rRes.status, { status: 'error', message: `Render API error (${rRes.status})` });
                }
                return sendJson(res, 200, { status: 'success', message: `Server ${action} triggered via Render API.` });
            }
            if (action === 'restart') {
                sendJson(res, 200, { status: 'success', message: 'Server restarting...' });
                setTimeout(() => process.exit(0), 250);
                return;
            }
            return sendJson(res, 400, { status: 'error', message: 'RENDER_API_KEY and RENDER_SERVICE_ID env vars are required for start/stop.' });
        }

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
            const globalDefaultUrl = await db.getPublicServerUrl();
            const requestOrigin = getRequestOrigin(req);
            const fallbackBase = globalDefaultUrl || requestOrigin;
            const hasExplicitUrl = body.public_server_url !== undefined || body.callback_base_url !== undefined;
            const submittedUrl = body.public_server_url !== undefined ? body.public_server_url : body.callback_base_url;

            let updated;
            if (existingPlatform === 'custom' || existingPlatform === 'wordpress') {
                const prepared = await prepareCustomOrWordpressEdit({
                    existingStore: existing,
                    store_name: body.store_name,
                    source_url: body.source_url,
                    allowed_domains: body.allowed_domains,
                    public_server_url: hasExplicitUrl ? submittedUrl : undefined
                });

                updated = await db.updateStoreInfo(storeId, {
                    platform: existingPlatform,
                    store_name: prepared.store_name,
                    shopify_domain: prepared.shopify_domain,
                    source_url: prepared.source_url,
                    public_server_url: prepared.public_server_url,
                    user_name: body.user_name,
                    user_email: body.user_email,
                    user_phone: body.user_phone,
                    details: {
                        platform: existingPlatform,
                        public_server_url: prepared.public_server_url,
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
                    public_server_url: hasExplicitUrl ? submittedUrl : undefined,
                    fallback_callback_base: fallbackBase
                });

                updated = await db.updateStoreInfo(storeId, {
                    platform: 'shopify',
                    store_name: prepared.store_name,
                    shopify_domain: prepared.shopify_domain,
                    source_url: prepared.source_url,
                    public_server_url: prepared.public_server_url,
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

            sdkBundleCache.clear();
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
                    const categories = await getCategories(sourceToVerify, { bypassCache: true });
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

        // Admin API: Protected Performance & Health Diagnostics (no secrets/tokens/PII)
        const waMatch = pathname.match(/^\/api\/admin\/stores\/([^/]+)\/whatsapp$/);
        if (waMatch && req.method === 'POST') {
            const storeId = decodeURIComponent(waMatch[1]);
            const store = await db.getStoreById(storeId);
            if (!store) return sendJson(res, 404, { status: 'error', message: 'Store not found' });
            await db.updateStoreDetails(storeId, {
                whatsapp_enabled: Boolean(body?.whatsapp_enabled),
                whatsapp_phone_number_id: String(body?.whatsapp_phone_number_id || '').trim(),
                whatsapp_access_token: String(body?.whatsapp_access_token || store.details?.whatsapp_access_token || '').trim()
            });
            return sendJson(res, 200, { status: 'success', message: 'WhatsApp settings saved.' });
        }

        if (pathname === '/api/admin/diagnostics' && req.method === 'GET') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            checkRateLimit(`admin_diag_${admin.id}`, 60, 60000);
            return sendJson(res, 200, {
                status: 'success',
                data: perfMonitor.getDiagnosticsSnapshot()
            });
        }

        // Admin API: Change Password
        if (pathname === '/api/admin/change-password' && req.method === 'POST') {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            checkRateLimit(`admin_chpass_${admin.id}`, 10, 60000);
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
            const globalDefaultUrl = await db.getPublicServerUrl();
            const requestOrigin = getRequestOrigin(req);
            const fallbackBase = globalDefaultUrl || requestOrigin;
            const hasExplicitUrl = body.public_server_url !== undefined || body.callback_base_url !== undefined;
            const rawSubmittedUrl = body.public_server_url !== undefined ? body.public_server_url : body.callback_base_url;
            const cleanSubmittedUrl = hasExplicitUrl
                ? normalizePublicServerUrl(rawSubmittedUrl, { allowEmpty: true })
                : '';
            const effectivePublicServerUrl = cleanSubmittedUrl || fallbackBase;

            if (platform === 'custom' || platform === 'wordpress') {
                const result = await verifyCustomOrWordpressSetup({
                    platform,
                    store_name: body.store_name,
                    source_url: body.source_url,
                    allowed_domains: body.allowed_domains || [],
                    public_server_url: cleanSubmittedUrl
                });

                await db.saveStoreSetup({
                    platform,
                    store_name: result.store_name,
                    shopify_domain: result.shopify_store,
                    source_url: result.source_url,
                    public_server_url: cleanSubmittedUrl,
                    store_key: result.store_key,
                    user_name: body.user_name || result.store_name || 'Store Owner',
                    user_email: body.user_email || '',
                    user_phone: body.user_phone || null,
                    details: {
                        platform,
                        public_server_url: cleanSubmittedUrl,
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

                sdkBundleCache.clear();
                return sendJson(res, 200, {
                    status: 'success',
                    data: {
                        ...result,
                        public_server_url: effectivePublicServerUrl,
                        store_public_server_url: cleanSubmittedUrl
                    }
                });
            }

            const result = await verifyMerchantSetupAndGenerateKey({
                source_url: body.source_url,
                shopify_store: body.shopify_store,
                allowed_domains: body.allowed_domains || [],
                shopify_token: body.shopify_token,
                webhook_secret: body.webhook_secret || '',
                public_server_url: cleanSubmittedUrl,
                fallback_callback_base: fallbackBase
            });

            // Automatically persist connected store and merchant user in database
            await db.saveStoreSetup({
                platform: 'shopify',
                store_name: body.store_name || result.shopify_shop_name || 'Shopify Store',
                shopify_domain: result.shopify_domain || body.shopify_store,
                source_url: body.source_url,
                public_server_url: cleanSubmittedUrl,
                store_key: result.store_key,
                user_name: body.user_name || body.store_name || 'Store Owner',
                user_email: body.user_email || '',
                user_phone: body.user_phone || null,
                details: {
                    platform: 'shopify',
                    public_server_url: cleanSubmittedUrl,
                    currency: result.shopify_currency,
                    categories_found: result.categories_found,
                    allowed_domains: result.allowed_domains || [],
                    webhook_status: result.webhook_status,
                    ...(result.webhook_address ? { webhook_address: result.webhook_address } : {}),
                    granted_scopes: result.granted_scopes,
                    ready_for_checkout: result.ready_for_checkout,
                    missing_scopes: result.missing_scopes,
                    token_error: null,
                    scopes_checked_at: new Date().toISOString(),
                    ...(body.shopify_client_id ? { shopify_client_id: String(body.shopify_client_id).trim() } : {}),
                    ...(body.shopify_client_secret || body.webhook_secret ? { shopify_client_secret: String(body.shopify_client_secret || body.webhook_secret).trim() } : {}),
                    ...(body.whatsapp_enabled ? { whatsapp_enabled: true } : {}),
                    ...(body.whatsapp_phone_number_id ? { whatsapp_phone_number_id: String(body.whatsapp_phone_number_id).trim() } : {}),
                    ...(body.whatsapp_access_token ? { whatsapp_access_token: String(body.whatsapp_access_token).trim() } : {})
                }
            });

            sdkBundleCache.clear();
            return sendJson(res, 200, {
                status: 'success',
                data: {
                    platform: 'shopify',
                    ...result,
                    public_server_url: effectivePublicServerUrl,
                    store_public_server_url: cleanSubmittedUrl
                }
            });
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

            const result = await listCatalogProducts(storeUrl, query);
            return sendStorefrontJson(req, res, 200, {
                status: 'success',
                data: result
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
            await db.getPublicServerUrl().catch(() => '');
            const publicConfig = await discoverStorePublicConfig(storeUrl);
            const originBase = publicConfig.store_url;
            const mediaBase = getPublicMediaBaseUrl(req, activeMerchant);
            const effectivePublicServerUrl = resolveEffectivePublicServerUrl(req, activeMerchant);
            const rewrittenCdn = getRewrittenCdnMap(publicConfig.cdn, mediaBase);
            // Default direct browser mode OFF unless explicitly opted in (prevents duplicate-ACAO CORS errors on upstream origins)
            const hideBootstrapSource = process.env.HIDE_SOURCE_DOMAINS === '1' || process.env.ENABLE_DIRECT_BOOTSTRAP !== '1';

            const rawBootstrap = hideBootstrapSource
                ? {
                    ...(effectivePublicServerUrl ? { public_server_url: effectivePublicServerUrl } : {}),
                    cdn: rewrittenCdn,
                    direct_mode: { enabled: false }
                }
                : {
                    ...(effectivePublicServerUrl ? { public_server_url: effectivePublicServerUrl } : {}),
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
        function assertNoHoneypot(payload) {
            if (!payload || typeof payload !== 'object') return;
            const trap = payload.hp_website ?? payload._hp ?? payload.website;
            if (trap !== undefined && trap !== null && String(trap).trim() !== '') {
                throw new HttpError(403, 'Forbidden: automated submission detected', { code: 'HONEYPOT_TRIGGERED' });
            }
        }

        if (pathname === '/api/auth/send-otp' && req.method === 'POST') {
            assertNoHoneypot(body);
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
            assertNoHoneypot(body);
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
server.requestTimeout = 45000;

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
    perfMonitor.stopMonitor();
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

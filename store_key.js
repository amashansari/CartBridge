/**
 * Stateless AES-256-GCM Token Manager for CartBridge
 *
 * Manages:
 * 1. Merchant Store Keys (`cb_key_v1_...`): { source_url, shopify_store, shopify_token, webhook_secret }
 * 2. Shopper Sessions (`cb_sess_v1_...`): { storeUrl, token, user, cookies }
 *
 * Zero database, zero local files, zero plaintext credential leakage.
 */

const crypto = require('crypto');
const { recordCacheHit, recordCacheMiss } = require('./perf_monitor');

const KEY_PREFIX = 'cb_key_v1_';
const SESSION_PREFIX = 'cb_sess_v1_';
const SHIPPING_PREFIX = 'cb_ship_v1_';
const VALID_PLATFORMS = ['shopify', 'custom', 'wordpress'];
const DEV_FALLBACK_SECRET = 'cartbridge-dev-only-master-key-change-in-render';
let warnedFallback = false;
let cachedMasterKey = { secret: '', buf: null, sig: '' };
const decodedStoreKeyCache = new Map();
const MAX_DECODED_KEY_CACHE = 256;

function normalizePlatform(input, { strict = false } = {}) {
    if (input === undefined || input === null || String(input).trim() === '') {
        return 'shopify';
    }
    const raw = String(input).trim().toLowerCase();
    if (raw === 'shopify') return 'shopify';
    if (raw === 'custom' || raw === 'nextjs' || raw === 'custom_nextjs' || raw === 'custom (next.js)') {
        return 'custom';
    }
    if (raw === 'wordpress' || raw === 'wp' || raw === 'woocommerce') {
        return 'wordpress';
    }
    if (strict) {
        throw new HttpError(400, `Unsupported store platform: "${input}". Expected one of: shopify, custom, wordpress.`);
    }
    return 'shopify';
}

function generatePlatformStoreId(seedName = '', platform = 'custom') {
    const prefix = platform === 'wordpress' ? 'wp' : 'custom';
    const slug = String(seedName || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24) || 'store';
    const suffix = crypto.randomBytes(4).toString('hex');
    return `${prefix}-${slug}-${suffix}`;
}

class HttpError extends Error {
    constructor(statusCode, message, details = null) {
        super(message);
        this.statusCode = statusCode || 500;
        this.details = details;
    }
}

function isMasterKeyConfigured() {
    return Boolean(process.env.MASTER_KEY && String(process.env.MASTER_KEY).trim().length >= 8);
}

function getMasterKeyBuffer() {
    const configured = isMasterKeyConfigured();
    if (!configured) {
        if (process.env.NODE_ENV === 'production') {
            throw new Error('[CRITICAL SECURITY ERROR] MASTER_KEY environment variable is required in production! Process halted.');
        }
        if (!warnedFallback) {
            warnedFallback = true;
            console.warn('[SECURITY WARNING] MASTER_KEY env var is not set; using dev fallback key. Set MASTER_KEY in Render Environment Variables!');
        }
    }
    const secret = configured ? String(process.env.MASTER_KEY).trim() : DEV_FALLBACK_SECRET;
    if (cachedMasterKey.buf && cachedMasterKey.secret === secret) {
        return cachedMasterKey.buf;
    }
    const buf = crypto.createHash('sha256').update(secret).digest();
    const sig = buf.subarray(0, 6).toString('hex');
    cachedMasterKey = { secret, buf, sig };
    return buf;
}

function sealToken(prefix, payloadObj) {
    const json = JSON.stringify(payloadObj);
    const key = getMasterKeyBuffer();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const packed = Buffer.concat([iv, authTag, encrypted]).toString('base64url');
    return `${prefix}${packed}`;
}

function unsealToken(tokenStr, prefix, label = 'token') {
    if (!tokenStr || typeof tokenStr !== 'string' || !tokenStr.startsWith(prefix)) {
        throw new HttpError(401, `Invalid or missing ${label}. Please reconnect or log in again.`);
    }
    try {
        let rawBase64 = tokenStr.slice(prefix.length);
        let embeddedDomain = null;
        let embeddedPlatformId = null;

        // Parse anti-tamper prefix: shop_<domain>~..., custom_<id>~..., or wp_<id>~...
        if (prefix === KEY_PREFIX) {
            if (rawBase64.startsWith('shop_')) {
                const sepIdx = rawBase64.indexOf('~');
                if (sepIdx > 0) {
                    embeddedDomain = rawBase64.slice(5, sepIdx).toLowerCase().trim();
                    rawBase64 = rawBase64.slice(sepIdx + 1);
                }
            } else if (rawBase64.startsWith('custom_')) {
                const sepIdx = rawBase64.indexOf('~');
                if (sepIdx > 0) {
                    embeddedPlatformId = rawBase64.slice(7, sepIdx).toLowerCase().trim();
                    rawBase64 = rawBase64.slice(sepIdx + 1);
                }
            } else if (rawBase64.startsWith('wp_')) {
                const sepIdx = rawBase64.indexOf('~');
                if (sepIdx > 0) {
                    embeddedPlatformId = rawBase64.slice(3, sepIdx).toLowerCase().trim();
                    rawBase64 = rawBase64.slice(sepIdx + 1);
                }
            }
        }

        const packed = Buffer.from(rawBase64, 'base64url');
        if (packed.length < 29) {
            throw new Error(`Malformed ${label}`);
        }
        const iv = packed.subarray(0, 12);
        const authTag = packed.subarray(12, 28);
        const ciphertext = packed.subarray(28);

        const key = getMasterKeyBuffer();
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(authTag);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
        const parsed = JSON.parse(decrypted);

        // Anti-tamper verification: embedded prefix must match sealed payload
        if (embeddedDomain && parsed.d) {
            const authClean = parsed.d.toLowerCase().trim();
            if (embeddedDomain !== authClean) {
                throw new HttpError(403, 'You are using someone else token', { code: 'INVALID_TOKEN_DOMAIN' });
            }
        }
        if (embeddedPlatformId && parsed.id) {
            if (embeddedPlatformId !== String(parsed.id).toLowerCase().trim()) {
                throw new HttpError(403, 'Invalid or mismatched storefront token identifier', { code: 'INVALID_TOKEN_DOMAIN' });
            }
        }

        return parsed;
    } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(401, `Invalid, expired, or tampered ${label}. Please reconnect or log in again.`);
    }
}

/**
 * Checks if a hostname belongs to private, loopback, or cloud metadata IP ranges (Anti-SSRF).
 */
function isDisallowedHost(hostname) {
    if (!hostname) return true;
    const lower = hostname.toLowerCase();
    if (lower === 'localhost' || lower === '0.0.0.0' || lower === '::1') return true;

    // Cloud metadata & link-local
    if (lower === '169.254.169.254' || lower.startsWith('169.254.')) return true;

    // IPv4 private & loopback ranges
    const ipv4Match = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
        const octets = ipv4Match.slice(1).map(Number);
        if (octets.some(o => o < 0 || o > 255)) return true;
        // 127.0.0.0/8 (Loopback)
        if (octets[0] === 127) return true;
        // 10.0.0.0/8
        if (octets[0] === 10) return true;
        // 172.16.0.0/12 (172.16.0.0 - 172.31.255.255)
        if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
        // 192.168.0.0/16
        if (octets[0] === 192 && octets[1] === 168) return true;
        // 0.0.0.0/8
        if (octets[0] === 0) return true;
    }

    return false;
}

/**
 * Normalizes a source catalog store URL to its origin.
 * Protects against SSRF, internal network scanning, and unencrypted HTTP transport.
 */
function normalizeUrl(input) {
    if (!input || !String(input).trim()) return '';
    let u = String(input).trim();
    if (!u.startsWith('http://') && !u.startsWith('https://')) {
        u = 'https://' + u;
    }
    let parsed;
    try {
        parsed = new URL(u);
    } catch {
        throw new HttpError(400, 'Invalid Source Store URL. Example: https://supplier-store.com');
    }

    const isTestEnv = process.env.NODE_ENV === 'test' || process.env.ALLOW_INSECURE_HTTP === '1';

    // Enforce HTTPS in production
    if (!isTestEnv && parsed.protocol !== 'https:') {
        throw new HttpError(400, 'Insecure Source Store URL. HTTPS is required. Example: https://supplier-store.com');
    }

    if (!parsed.hostname || !parsed.hostname.includes('.')) {
        throw new HttpError(400, 'Invalid Source Store URL domain. Example: https://supplier-store.com');
    }

    // Block SSRF / private IP / cloud metadata probing
    if (!isTestEnv && isDisallowedHost(parsed.hostname)) {
        throw new HttpError(400, 'Forbidden Source Store URL. Internal, private, or metadata IP ranges are blocked.');
    }

    return parsed.origin;
}

/**
 * Validates and normalizes the Public CartBridge Server URL to its clean origin.
 * Enforces HTTPS and blocks SSRF/internal hosts outside test/local-dev mode.
 */
function normalizePublicServerUrl(input, { allowEmpty = true } = {}) {
    const raw = String(input ?? '').trim();
    if (!raw) {
        if (allowEmpty) return '';
        throw new HttpError(400, 'Public CartBridge Server URL is required. Example: https://cartbridge.yourdomain.com');
    }

    let u = raw;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u)) {
        if (!/^https?:\/\//i.test(u)) {
            throw new HttpError(400, 'Public CartBridge Server URL must start with https:// (or http:// in local test mode).');
        }
    } else {
        u = `https://${u}`;
    }

    let parsed;
    try {
        parsed = new URL(u);
    } catch {
        throw new HttpError(400, 'Invalid Public CartBridge Server URL. Example: https://cartbridge.yourdomain.com');
    }

    if (parsed.username || parsed.password) {
        throw new HttpError(400, 'Public CartBridge Server URL must not include embedded credentials.');
    }

    if (parsed.search || parsed.hash) {
        throw new HttpError(400, 'Public CartBridge Server URL must not include query parameters or hash fragments.');
    }

    const isTestEnv = process.env.NODE_ENV === 'test' || process.env.ALLOW_INSECURE_HTTP === '1';

    if (!isTestEnv && parsed.protocol !== 'https:') {
        throw new HttpError(400, 'Insecure Public CartBridge Server URL. HTTPS is required. Example: https://cartbridge.yourdomain.com');
    }

    if (!['https:', 'http:'].includes(parsed.protocol)) {
        throw new HttpError(400, 'Unsupported Public CartBridge Server URL protocol.');
    }

    if (!parsed.hostname || (!isTestEnv && !parsed.hostname.includes('.'))) {
        throw new HttpError(400, 'Invalid Public CartBridge Server URL domain. Example: https://cartbridge.yourdomain.com');
    }

    if (!isTestEnv && isDisallowedHost(parsed.hostname)) {
        throw new HttpError(400, 'Forbidden Public CartBridge Server URL. Internal, private, or metadata IP ranges are blocked.');
    }

    return parsed.origin;
}

/**
 * Normalizes Shopify store domain formats into `<handle>.myshopify.com` or domain.
 */
function normalizeShopifyDomain(input) {
    if (!input || !String(input).trim()) return '';
    let raw = String(input).trim().toLowerCase();

    const adminMatch = raw.match(/admin\.shopify\.com\/store\/([a-z0-9-]+)/i);
    if (adminMatch) {
        return `${adminMatch[1]}.myshopify.com`;
    }

    raw = raw.replace(/^https?:\/\//, '').split('/')[0].split('?')[0].trim();
    if (!raw) return '';

    if (!raw.includes('.')) {
        raw = `${raw}.myshopify.com`;
    }

    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(raw)) {
        throw new HttpError(400, 'Invalid Shopify store domain. Example: your-store.myshopify.com');
    }

    return raw;
}

function normalizeHostIdentifier(input) {
    if (!input || !String(input).trim()) return '';
    let raw = String(input).trim().toLowerCase();
    if (raw === 'null') return '';
    if (raw.includes('://')) {
        try {
            const u = new URL(raw);
            if (!['https:', 'http:'].includes(u.protocol)) return '';
            raw = u.hostname.toLowerCase();
        } catch {
            return '';
        }
    } else {
        raw = raw.split('/')[0].split('?')[0].split(':')[0].trim();
    }
    raw = raw.replace(/\.+$/, '');
    if (!raw || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(raw)) {
        return '';
    }
    return raw;
}

function normalizeAllowedDomains(input, primaryShopifyDomain = '') {
    const rawList = Array.isArray(input)
        ? input
        : String(input || '').split(/[\s,;]+/);
    const set = new Set();
    const primaryHost = normalizeHostIdentifier(primaryShopifyDomain);
    if (primaryHost) set.add(primaryHost);
    for (const item of rawList) {
        const clean = normalizeHostIdentifier(item);
        if (clean) set.add(clean);
    }
    return Array.from(set);
}

/**
 * Creates a stateless encrypted store_key (`cb_key_v1_...`) for Shopify, Custom (Next.js), or WordPress.
 */
function createStoreKey(config) {
    const platform = normalizePlatform(config.platform || 'shopify', { strict: Boolean(config.platform) });
    const cleanSource = normalizeUrl(config.source_url);

    if (platform === 'custom' || platform === 'wordpress') {
        if (!cleanSource) {
            throw new HttpError(400, 'source_url is required');
        }
        const cleanId = String(config.store_id || config.shopify_store || '').trim().toLowerCase()
            || generatePlatformStoreId(config.store_name || '', platform);
        const allowedDomains = normalizeAllowedDomains(config.allowed_domains || []);
        const payload = {
            v: 1,
            p: platform,
            id: cleanId,
            s: cleanSource
        };
        if (allowedDomains.length > 0) {
            payload.a = allowedDomains;
        }
        const json = JSON.stringify(payload);
        const key = getMasterKeyBuffer();
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        const encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
        const authTag = cipher.getAuthTag();
        const packed = Buffer.concat([iv, authTag, encrypted]).toString('base64url');
        const keyKind = platform === 'wordpress' ? 'wp_' : 'custom_';
        return `${KEY_PREFIX}${keyKind}${cleanId}~${packed}`;
    }

    const cleanShop = normalizeShopifyDomain(config.shopify_store);
    const cleanToken = String(config.shopify_token || '').trim();
    const cleanWebhookSecret = String(config.webhook_secret || '').trim();
    const allowedDomains = normalizeAllowedDomains(config.allowed_domains || [], cleanShop);

    if (!cleanSource || !cleanShop || !cleanToken) {
        throw new HttpError(400, 'source_url, shopify_store, and shopify_token are all required');
    }

    const payload = {
        v: 1,
        s: cleanSource,
        d: cleanShop,
        t: cleanToken
    };
    if (cleanWebhookSecret) {
        payload.w = cleanWebhookSecret;
    }
    const extraDomains = allowedDomains.filter(d => d !== cleanShop);
    if (extraDomains.length > 0) {
        payload.a = extraDomains;
    }

    const json = JSON.stringify(payload);
    const key = getMasterKeyBuffer();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const packed = Buffer.concat([iv, authTag, encrypted]).toString('base64url');

    return `${KEY_PREFIX}shop_${cleanShop}~${packed}`;
}

/**
 * Decodes a `cb_key_v1_...` token into platform-aware merchant config.
 */
function decodeStoreKey(storeKey) {
    if (!storeKey || typeof storeKey !== 'string') {
        throw new HttpError(401, 'Invalid or missing store_key. Please reconnect or log in again.');
    }
    getMasterKeyBuffer();
    const cacheKey = `${cachedMasterKey.sig}::${storeKey}`;
    const cached = decodedStoreKeyCache.get(cacheKey);
    if (cached) {
        recordCacheHit('store_key');
        return {
            ...cached,
            allowed_domains: cached.allowed_domains ? [...cached.allowed_domains] : []
        };
    }
    recordCacheMiss('store_key');

    const parsed = unsealToken(storeKey, KEY_PREFIX, 'store_key');
    const platform = normalizePlatform(parsed?.p || 'shopify');

    let decoded;
    if (platform === 'custom' || platform === 'wordpress') {
        if (!parsed?.s || !parsed?.id) {
            throw new HttpError(400, 'Incomplete store_key payload');
        }
        decoded = {
            platform,
            store_id: String(parsed.id),
            source_url: parsed.s,
            shopify_store: '',
            shopify_token: '',
            webhook_secret: '',
            allowed_domains: normalizeAllowedDomains(parsed.a || [])
        };
    } else {
        if (!parsed?.s || !parsed?.d || !parsed?.t) {
            throw new HttpError(400, 'Incomplete store_key payload');
        }
        decoded = {
            platform: 'shopify',
            store_id: '',
            source_url: parsed.s,
            shopify_store: parsed.d,
            shopify_token: parsed.t,
            webhook_secret: parsed.w || '',
            allowed_domains: normalizeAllowedDomains(parsed.a || [], parsed.d)
        };
    }

    if (decodedStoreKeyCache.size >= MAX_DECODED_KEY_CACHE) {
        const oldestKey = decodedStoreKeyCache.keys().next().value;
        decodedStoreKeyCache.delete(oldestKey);
    }
    decodedStoreKeyCache.set(cacheKey, {
        ...decoded,
        allowed_domains: [...decoded.allowed_domains]
    });
    return decoded;
}

function isShopifyPreviewOrEditorHost(hostname) {
    if (!hostname) return false;
    const h = String(hostname).toLowerCase().trim();
    return h === 'admin.shopify.com' || h === 'shopifypreview.com' || h.endsWith('.shopifypreview.com');
}

function buildAllowedHostSet(authorizedStore, allowedDomains = []) {
    const allowedSet = new Set();
    if (authorizedStore) {
        try {
            const cleanAuth = normalizeShopifyDomain(authorizedStore);
            if (cleanAuth) allowedSet.add(cleanAuth);
        } catch {
            const host = normalizeHostIdentifier(authorizedStore);
            if (host) allowedSet.add(host);
        }
    }
    for (const d of normalizeAllowedDomains(allowedDomains)) {
        allowedSet.add(d);
    }
    return allowedSet;
}

/**
 * Enforces strict Origin, Referer, and Shopify domain binding against a store's registered domains.
 * Prevents suffix-based bypasses (`evil-brand.com`) and rejects unregistered origins with 403 Forbidden.
 */
function verifyDomainBinding({
    headers = {},
    query = {},
    body = {},
    callingDomain = '',
    authorizedStore = '',
    allowedDomains = [],
    allowedSet: precomputedAllowedSet = null,
    requireOrigin = false,
    hasValidProxyHmac = false
} = {}) {
    const allowedSet = precomputedAllowedSet || buildAllowedHostSet(authorizedStore, allowedDomains);
    if (allowedSet.size === 0) return;

    const extractHeaderHost = (headerVal) => {
        if (headerVal === undefined || headerVal === null) return '';
        const raw = String(headerVal).trim();
        if (!raw || raw.toLowerCase() === 'null') return '__INVALID__';
        try {
            const u = new URL(raw);
            if (!['https:', 'http:'].includes(u.protocol)) return '__INVALID__';
            return normalizeHostIdentifier(u.hostname) || '__INVALID__';
        } catch {
            return '__INVALID__';
        }
    };

    const checkHost = (host, label) => {
        if (host === '__INVALID__') {
            throw new HttpError(403, `Forbidden: invalid ${label} domain for this store_key`, {
                code: 'UNREGISTERED_ORIGIN'
            });
        }
        if (!host) return;
        if (isShopifyPreviewOrEditorHost(host)) return;
        if (allowedSet.has(host)) return;
        throw new HttpError(403, 'Forbidden: store_key is not authorized for this domain', {
            code: 'INVALID_TOKEN_DOMAIN',
            calling_store: host
        });
    };

    if (headers.origin !== undefined) {
        checkHost(extractHeaderHost(headers.origin), 'Origin');
    }
    if (headers.referer !== undefined) {
        checkHost(extractHeaderHost(headers.referer), 'Referer');
    }

    const explicitDomain = callingDomain || headers['x-shopify-domain'] || headers['x-shopify-shop-domain'] || query.shop || body.shop || '';
    if (explicitDomain) {
        let normalized = normalizeHostIdentifier(explicitDomain);
        if (!normalized) {
            try {
                normalized = normalizeShopifyDomain(explicitDomain);
            } catch {
                normalized = '__INVALID__';
            }
        }
        checkHost(normalized || '__INVALID__', 'Shop');
    }

    if (requireOrigin && headers.origin === undefined && headers.referer === undefined && !hasValidProxyHmac && !explicitDomain) {
        throw new HttpError(403, 'Forbidden: Origin or Referer header is required for storefront key requests', {
            code: 'MISSING_ORIGIN'
        });
    }
}

/**
 * Extracts store_key from query, headers, or body, falling back to server env vars when absent.
 */
function resolveMerchantConfig({ storeKey = '', sourceUrl = '', query = {}, headers = {}, body = {}, callingDomain = '', deferDomainBinding = false } = {}) {
    const rawKey = String(
        storeKey || body.store_key || query.store_key || headers['x-cb-store-key'] || ''
    ).trim();

    if (rawKey) {
        const decoded = decodeStoreKey(rawKey);

        if (!deferDomainBinding) {
            verifyDomainBinding({
                headers,
                query,
                body,
                callingDomain,
                authorizedStore: decoded.shopify_store,
                allowedDomains: decoded.allowed_domains || [],
                requireOrigin: process.env.REQUIRE_ORIGIN_FOR_STORE_KEY === '1'
            });
        }

        return {
            store_key: rawKey,
            ...decoded
        };
    }

    const rawCandidate = sourceUrl || body.url || body.store || query.url || query.store || headers['x-store-url'] || process.env.SOURCE_STORE_URL || '';
    if (!rawCandidate) {
        throw new HttpError(400, 'Source Catalog Store URL is required. Please pass store_key or ?url=<supplier_store_url>');
    }
    const resolvedSource = normalizeUrl(rawCandidate);
    const envShop = process.env.SHOPIFY_STORE_DOMAIN || process.env.SHOPIFY_STORE || '';
    const envToken = process.env.SHOPIFY_ADMIN_TOKEN || process.env.SHOPIFY_ACCESS_TOKEN || '';
    const envWebhookSecret = process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_API_SECRET || process.env.SHOPIFY_CLIENT_SECRET || '';

    return {
        store_key: '',
        source_url: resolvedSource,
        shopify_store: envShop ? normalizeShopifyDomain(envShop) : '',
        shopify_token: String(envToken || '').trim(),
        webhook_secret: String(envWebhookSecret || '').trim()
    };
}

/**
 * Compacts user metadata so session tokens remain lightweight inside Shopify Draft Order note_attributes.
 */
function compactUser(user) {
    if (!user || typeof user !== 'object') return null;
    const phone = user.mobile_no || user.mobile || user.phone || '';
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || user.name || '';
    return {
        user_id: user.user_id || user.id || null,
        first_name: user.first_name || '',
        last_name: user.last_name || '',
        name,
        mobile_no: phone,
        phone: phone,
        email: user.email || ''
    };
}

/**
 * Encrypts a shopper's session into an opaque token (`cb_sess_v1_...`).
 */
function createSessionToken({ storeUrl, token = '', user = null, cookies = {} }) {
    if (!storeUrl) {
        throw new HttpError(400, 'storeUrl is required to create a session token');
    }
    const cleanSource = normalizeUrl(storeUrl);
    return sealToken(SESSION_PREFIX, {
        v: 1,
        s: cleanSource,
        t: token || '',
        u: compactUser(user),
        c: cookies && typeof cookies === 'object' ? cookies : {}
    });
}

/**
 * Decrypts a `cb_sess_v1_...` shopper session token.
 */
function decodeSessionToken(sessionToken) {
    const parsed = unsealToken(sessionToken, SESSION_PREFIX, 'shopper session');
    const u = parsed.u || null;
    const hasToken = Boolean(parsed.t && String(parsed.t).trim());
    const hasUser = Boolean(u && (u.user_id || u.id || u.mobile_no || u.phone));
    return {
        storeUrl: parsed.s,
        token: parsed.t || '',
        user: u,
        cookies: parsed.c && typeof parsed.c === 'object' ? parsed.c : {},
        isAuthenticated: Boolean(hasToken || hasUser)
    };
}

/**
 * Encrypts normalized shipping details into an opaque token (`cb_ship_v1_...`)
 * for Shopify Draft Order note_attributes (protects multi-store webhooks against Shopify PCD redaction).
 */
function createShippingToken(addr = {}) {
    return sealToken(SHIPPING_PREFIX, {
        v: 1,
        fn: String(addr.first_name || '').trim(),
        ln: String(addr.last_name || '').trim(),
        em: String(addr.email || '').trim(),
        a1: String(addr.address || '').trim(),
        a2: String(addr.landmark || '').trim(),
        ct: String(addr.city || '').trim(),
        st: String(addr.state || '').trim(),
        pc: String(addr.pincode || addr.zip_code || '').trim(),
        ph: String(addr.mobile_no || '').trim()
    });
}

/**
 * Decrypts a `cb_ship_v1_...` shipping token.
 */
function decodeShippingToken(shippingToken) {
    const p = unsealToken(shippingToken, SHIPPING_PREFIX, 'shipping details');
    return {
        first_name: p.fn || '',
        last_name: p.ln || '',
        email: p.em || '',
        address: p.a1 || '',
        landmark: p.a2 || '',
        city: p.ct || '',
        state: p.st || '',
        pincode: p.pc || '',
        zip_code: p.pc || '',
        mobile_no: p.ph || ''
    };
}

/**
 * Extracts raw session token string from headers / query / body, if present.
 */
function extractRawSessionToken(req, body = {}, query = {}) {
    const authHeader = req?.headers?.authorization || '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
        const candidate = authHeader.slice(7).trim();
        if (candidate.startsWith(SESSION_PREFIX)) return candidate;
    }
    const headerSess = req?.headers?.['x-cb-session'];
    if (headerSess && String(headerSess).trim()) return String(headerSess).trim();
    if (body?.session && String(body.session).trim()) return String(body.session).trim();
    if (query?.session && String(query.session).trim()) return String(query.session).trim();
    return '';
}

/**
 * Merges DB-managed encrypted overrides (`details.active_config_key`) onto the
 * caller's decoded merchant config so Admin edits take effect without changing `store_key`.
 */
function applyMerchantAccessOverrides(merchant, access = {}) {
    if (!merchant || !access) return merchant;
    const basePlatform = normalizePlatform(access.platform || merchant.platform || 'shopify');
    const resolvedPublicUrl = access.public_server_url !== undefined
        ? (access.public_server_url || merchant.public_server_url || '')
        : (merchant.public_server_url || '');

    if (access.active_config_key) {
        try {
            const override = decodeStoreKey(access.active_config_key);
            const effPlatform = normalizePlatform(override.platform || basePlatform);
            if (effPlatform === 'custom' || effPlatform === 'wordpress') {
                const overrideAllowed = normalizeAllowedDomains([
                    ...(access.allowed_domains || []),
                    ...(override.allowed_domains || [])
                ]);
                return {
                    ...merchant,
                    platform: effPlatform,
                    store_id: override.store_id || access.db_shopify_domain || merchant.store_id || '',
                    source_url: override.source_url || merchant.source_url,
                    public_server_url: resolvedPublicUrl,
                    shopify_store: '',
                    shopify_token: '',
                    webhook_secret: '',
                    allowed_domains: overrideAllowed,
                    require_app_proxy_hmac: false
                };
            }
            const nextShop = override.shopify_store || access.db_shopify_domain || merchant.shopify_store;
            const shopChanged = Boolean(nextShop && merchant.shopify_store && nextShop !== merchant.shopify_store);
            const rawAllowed = [
                ...(shopChanged ? [] : (merchant.allowed_domains || [])),
                ...(access.allowed_domains || []),
                ...(override.allowed_domains || [])
            ];
            const overrideAllowed = normalizeAllowedDomains(rawAllowed, nextShop);
            return {
                ...merchant,
                platform: 'shopify',
                source_url: override.source_url || merchant.source_url,
                public_server_url: resolvedPublicUrl,
                shopify_store: nextShop,
                shopify_token: override.shopify_token || merchant.shopify_token,
                webhook_secret: override.webhook_secret !== undefined ? override.webhook_secret : merchant.webhook_secret,
                allowed_domains: overrideAllowed,
                require_app_proxy_hmac: Boolean(access.require_app_proxy_hmac)
            };
        } catch {
            // Fall through to db fields if sealed override cannot decode
        }
    }

    if (basePlatform === 'custom' || basePlatform === 'wordpress') {
        const mergedAllowed = normalizeAllowedDomains([
            ...(merchant.allowed_domains || []),
            ...(access.allowed_domains || [])
        ]);
        return {
            ...merchant,
            platform: basePlatform,
            store_id: access.db_shopify_domain || merchant.store_id || '',
            ...(access.db_source_url ? { source_url: normalizeUrl(access.db_source_url) } : {}),
            public_server_url: resolvedPublicUrl,
            shopify_store: '',
            shopify_token: '',
            allowed_domains: mergedAllowed,
            require_app_proxy_hmac: false
        };
    }

    const nextShop = access.db_shopify_domain || merchant.shopify_store;
    const shopChanged = Boolean(nextShop && merchant.shopify_store && nextShop !== merchant.shopify_store);
    const mergedAllowed = normalizeAllowedDomains(
        [
            ...(shopChanged ? [] : (merchant.allowed_domains || [])),
            ...(access.allowed_domains || [])
        ],
        nextShop
    );

    if (access.db_source_url || shopChanged) {
        return {
            ...merchant,
            platform: 'shopify',
            ...(access.db_source_url ? { source_url: normalizeUrl(access.db_source_url) } : {}),
            public_server_url: resolvedPublicUrl,
            shopify_store: nextShop,
            allowed_domains: mergedAllowed,
            require_app_proxy_hmac: Boolean(access.require_app_proxy_hmac)
        };
    }
    return {
        ...merchant,
        platform: 'shopify',
        public_server_url: resolvedPublicUrl,
        allowed_domains: mergedAllowed,
        require_app_proxy_hmac: Boolean(access.require_app_proxy_hmac)
    };
}

module.exports = {
    HttpError,
    KEY_PREFIX,
    SESSION_PREFIX,
    SHIPPING_PREFIX,
    VALID_PLATFORMS,
    normalizePlatform,
    generatePlatformStoreId,
    isMasterKeyConfigured,
    getMasterKeyBuffer,
    isDisallowedHost,
    normalizeUrl,
    normalizePublicServerUrl,
    normalizeHostIdentifier,
    normalizeAllowedDomains,
    normalizeShopifyDomain,
    isShopifyPreviewOrEditorHost,
    buildAllowedHostSet,
    verifyDomainBinding,
    createStoreKey,
    decodeStoreKey,
    resolveMerchantConfig,
    applyMerchantAccessOverrides,
    compactUser,
    createSessionToken,
    decodeSessionToken,
    createShippingToken,
    decodeShippingToken,
    extractRawSessionToken
};

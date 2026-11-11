/**
 * Stateless Encrypted Store Key Manager
 *
 * Encrypts { source_url, shopify_store, shopify_token } into a compact,
 * tamper-proof `cb_key_v1_...` token using AES-256-GCM.
 *
 * Zero database, zero files, zero credential storage required.
 */

const crypto = require('crypto');

const KEY_PREFIX = 'cb_key_v1_';
const DEV_FALLBACK_SECRET = 'cartbridge-dev-only-master-key-change-in-render';
let warnedFallback = false;

function isMasterKeyConfigured() {
    return Boolean(process.env.MASTER_KEY && String(process.env.MASTER_KEY).trim().length >= 8);
}

function getMasterKeyBuffer() {
    const configured = isMasterKeyConfigured();
    if (!configured && !warnedFallback) {
        warnedFallback = true;
        console.warn('[SECURITY WARNING] MASTER_KEY env var is not set; using fallback dev key. Set MASTER_KEY in Render Environment Variables!');
    }
    const secret = configured ? String(process.env.MASTER_KEY).trim() : DEV_FALLBACK_SECRET;
    return crypto.createHash('sha256').update(secret).digest();
}

/**
 * Normalizes a Cartpe/Selloship source store URL to its HTTPS/HTTP origin.
 * @param {string} input
 * @returns {string}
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
        throw new Error('Invalid Source Store URL. Example: https://shoegasm.in');
    }
    if (!parsed.hostname || !parsed.hostname.includes('.')) {
        throw new Error('Invalid Source Store URL domain. Example: https://shoegasm.in');
    }
    return parsed.origin;
}

/**
 * Normalizes various Shopify admin/store URL formats into `<handle>.myshopify.com` or domain.
 * Handles:
 * - `test-store.myshopify.com`
 * - `https://test-store.myshopify.com/admin`
 * - `https://admin.shopify.com/store/test-store`
 * - `test-store`
 * @param {string} input
 * @returns {string}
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
        throw new Error('Invalid Shopify store domain. Example: your-store.myshopify.com');
    }

    return raw;
}

/**
 * Encrypts store credentials into a safe public token (`cb_key_v1_...`).
 * @param {{ source_url: string, shopify_store: string, shopify_token: string }} config
 * @returns {string}
 */
function createStoreKey(config) {
    const cleanSource = normalizeUrl(config.source_url);
    const cleanShop = normalizeShopifyDomain(config.shopify_store);
    const cleanToken = String(config.shopify_token || '').trim();

    if (!cleanSource || !cleanShop || !cleanToken) {
        throw new Error('source_url, shopify_store, and shopify_token are all required');
    }

    const payloadJson = JSON.stringify({
        s: cleanSource,
        d: cleanShop,
        t: cleanToken,
        v: 1
    });

    const key = getMasterKeyBuffer();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

    const encrypted = Buffer.concat([cipher.update(payloadJson, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    // Pack [12-byte IV][16-byte AuthTag][Ciphertext] -> base64url
    const packed = Buffer.concat([iv, authTag, encrypted]).toString('base64url');
    return `${KEY_PREFIX}${packed}`;
}

/**
 * Decrypts a `cb_key_v1_...` token back into { source_url, shopify_store, shopify_token }.
 * Throws if tampered, invalid, or encrypted with a different MASTER_KEY.
 * @param {string} storeKey
 */
function decodeStoreKey(storeKey) {
    if (!storeKey || typeof storeKey !== 'string' || !storeKey.startsWith(KEY_PREFIX)) {
        const err = new Error('Invalid or missing CartBridge store_key');
        err.statusCode = 400;
        throw err;
    }

    let parsed;
    try {
        const rawBase64 = storeKey.slice(KEY_PREFIX.length);
        const packed = Buffer.from(rawBase64, 'base64url');

        if (packed.length < 29) {
            throw new Error('Malformed store_key');
        }

        const iv = packed.subarray(0, 12);
        const authTag = packed.subarray(12, 28);
        const ciphertext = packed.subarray(28);

        const key = getMasterKeyBuffer();
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(authTag);

        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
        parsed = JSON.parse(decrypted);
    } catch {
        const err = new Error('Invalid, tampered, or expired CartBridge store_key (re-generate at /setup)');
        err.statusCode = 401;
        throw err;
    }

    if (!parsed || !parsed.s || !parsed.d || !parsed.t) {
        const err = new Error('Incomplete store_key payload');
        err.statusCode = 400;
        throw err;
    }

    return {
        source_url: parsed.s,
        shopify_store: parsed.d,
        shopify_token: parsed.t
    };
}

module.exports = {
    createStoreKey,
    decodeStoreKey,
    normalizeUrl,
    normalizeShopifyDomain,
    isMasterKeyConfigured,
    KEY_PREFIX
};

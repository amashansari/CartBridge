/**
 * Universal Multi-Brand Catalog API Client
 * Automatic key discovery, dynamic tenant encryption, keep-alive connection pooling,
 * and derived AES-GCM key caching.
 * Zero external dependencies (uses native Node.js crypto, https & http).
 */

const https = require('https');
const http = require('http');
const { URL } = require('url');
const { normalizeUrl } = require('./store_key');
const dailyCache = require('./daily_cache');

// Pooled HTTP/HTTPS agents so repeat calls reuse persistent TLS sockets cleanly
const httpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 64,
    maxFreeSockets: 16,
    timeout: 30000
});

const httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 64,
    maxFreeSockets: 16,
    timeout: 30000
});

// Bounded cache for derived WebCrypto CryptoKey objects (saves repeat hex parsing & importKey per call)
const MAX_KEY_CACHE_SIZE = 500;
const derivedKeyCache = new Map();

// Default fallback key (used widely across Cartpe/Selloship v4)
const DEFAULT_KEY_STRING = 'a3fb7a9f4c8e1d0c5b2a6f9e7d4c8b0a1ffb9c411223344556677889900aabbccddeeffe2d';
const FALLBACK_CONFIG_TTL_MS = 5 * 60 * 1000;

// CDN base URLs
const CDN = {
    CATEGORY_IMG: 'https://cdn.cartpe.in/images/category_image_sm/',
    PRODUCT_LG: 'https://cdn.cartpe.in/images/gallery_lg/',
    PRODUCT_MD: 'https://cdn.cartpe.in/images/gallery_md/',
    PRODUCT_SM: 'https://cdn.cartpe.in/images/gallery_sm/',
    BANNER: 'https://cdn.cartpe.in/images/banner/',
    LOGO: 'https://cdn.cartpe.in/images/store_logo_sm/'
};

/**
 * Fetches raw text from a URL (handles HTTP/HTTPS, bounded redirects, and pooled keep-alive).
 */
function fetchText(targetUrl, remainingRedirects = 5) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(targetUrl);
        const isHttps = parsed.protocol === 'https:';
        const client = isHttps ? https : http;
        const req = client.get(targetUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            agent: isHttps ? httpsAgent : httpAgent,
            timeout: 5000
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                if (remainingRedirects <= 0) {
                    return reject(new Error(`Too many redirects fetching ${targetUrl}`));
                }
                const nextUrl = new URL(res.headers.location, targetUrl).toString();
                return resolve(fetchText(nextUrl, remainingRedirects - 1));
            }
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => resolve(data));
        });
        req.on('timeout', () => {
            req.destroy(new Error(`Timeout fetching ${targetUrl}`));
        });
        req.on('error', reject);
    });
}

/**
 * Automatically discovers the encryption key and store config for ANY store URL.
 * Scans the store's HTML -> Vite JS bundle -> Extracts the AES-GCM key string.
 * Cached per store origin until 12:00 AM IST (with 5-min fallback retry on transient failure).
 */
async function getStoreConfig(storeUrl, options = {}) {
    if (!storeUrl) {
        throw new Error('Store URL is required');
    }

    const origin = normalizeUrl(storeUrl);
    const parsed = new URL(origin);
    const hostname = parsed.hostname.toLowerCase();
    const protocol = parsed.protocol;
    const port = parsed.port ? Number(parsed.port) : (protocol === 'https:' ? 443 : 80);

    return dailyCache.getOrFetchDaily(
        `store-config:${origin}`,
        async () => {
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

                return {
                    hostname,
                    protocol,
                    port,
                    origin,
                    keyString,
                    isFallback: false
                };
            } catch (err) {
                console.warn(`[Auto-Discovery] Failed to inspect ${origin}, falling back to default key:`, err.message);
                return {
                    hostname,
                    protocol,
                    port,
                    origin,
                    keyString: DEFAULT_KEY_STRING,
                    isFallback: true
                };
            }
        },
        {
            forceRefresh: Boolean(options?.forceRefresh),
            ttlMs: (cfg) => (cfg?.isFallback ? FALLBACK_CONFIG_TTL_MS : null)
        }
    );
}

/**
 * Derives and caches the AES-GCM CryptoKey from the store's key string.
 */
function getDerivedKey(keyStr) {
    const existing = derivedKeyCache.get(keyStr);
    if (existing) {
        derivedKeyCache.delete(keyStr);
        derivedKeyCache.set(keyStr, existing);
        return existing;
    }

    let hex = keyStr.slice(3, -3);
    hex = hex.slice(0, 32) + hex.slice(36);
    const rawKey = new Uint8Array(hex.match(/.{1,2}/g).map(g => parseInt(g, 16)));
    const keyPromise = crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt'])
        .catch((err) => {
            derivedKeyCache.delete(keyStr);
            throw err;
        });

    if (derivedKeyCache.size >= MAX_KEY_CACHE_SIZE) {
        const oldestKey = derivedKeyCache.keys().next().value;
        derivedKeyCache.delete(oldestKey);
    }
    derivedKeyCache.set(keyStr, keyPromise);
    return keyPromise;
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
 * Sends an encrypted POST request to any brand store using pooled keep-alive sockets.
 * @param {string} storeUrl - Target store URL (e.g. 'https://supplier-store.com')
 * @param {string} endpoint - API route (e.g. 'all-category', 'category-products')
 * @param {object} payload - Plain JSON body
 * @param {boolean} isMultipart - Whether to encode as multipart/form-data
 * @param {object} [options] - Optional { cookies, bearerToken, returnMeta }
 */
async function dynamicApiRequest(storeUrl, endpoint, payload = {}, isMultipart = true, options = {}) {
    const storeConfig = await getStoreConfig(storeUrl);
    const encrypted = await encrypt(payload, storeConfig.keyString);

    return new Promise((resolve, reject) => {
        const headers = {
            'Accept': 'application/json',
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

        const isHttps = storeConfig.protocol !== 'http:';
        const transport = isHttps ? https : http;
        const req = transport.request({
            hostname: storeConfig.hostname,
            port: storeConfig.port || 443,
            path: `/api/${endpoint.replace(/^\//, '')}`,
            method: 'POST',
            headers,
            agent: isHttps ? httpsAgent : httpAgent,
            timeout: 15000
        }, (res) => {
            let resBody = '';
            const setCookies = parseSetCookieHeaders(res.headers['set-cookie']);
            res.on('data', chunk => { resBody += chunk; });
            res.on('end', async () => {
                try {
                    const parsed = JSON.parse(resBody);
                    const decrypted = await decrypt(parsed, storeConfig.keyString);
                    if (options.returnMeta) {
                        return resolve({ status: res.statusCode, data: decrypted, setCookies, headers: res.headers });
                    }
                    resolve({ status: res.statusCode, data: decrypted });
                } catch (err) {
                    if (options.returnMeta) {
                        return resolve({ status: res.statusCode, raw: resBody, error: err.message, setCookies, headers: res.headers });
                    }
                    resolve({ status: res.statusCode, raw: resBody, error: err.message });
                }
            });
        });

        req.on('timeout', () => {
            req.destroy(new Error(`Dynamic API request timeout after 15s to ${storeConfig.hostname}/api/${endpoint}`));
        });
        req.on('error', reject);
        req.write(bodyBuffer);
        req.end();
    });
}

function clearStoreConfigCacheForTests() {
    derivedKeyCache.clear();
}

module.exports = {
    dynamicApiRequest,
    getStoreConfig,
    encrypt,
    decrypt,
    parseSetCookieHeaders,
    buildCookieHeader,
    clearStoreConfigCacheForTests,
    CDN
};

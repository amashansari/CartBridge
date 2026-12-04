/**
 * Universal Multi-Brand Catalog API Client
 * Automatic key discovery & dynamic tenant encryption.
 * Zero external dependencies (uses native Node.js crypto, https & http).
 */

const https = require('https');
const http = require('http');
const dns = require('dns');
const net = require('net');
const { URL } = require('url');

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
            if (dnsCache.size > 500) dnsCache.clear();
            dnsCache.set(cleanHost, { address, at: Date.now() });
            return formatLookupResult(address, 4, options, callback);
        }

        // Fall back to direct IPv4 A-record query if OS getaddrinfo hit EAI_AGAIN
        fallbackDnsResolver.resolve4(cleanHost, (rErr, addresses) => {
            if (!rErr && Array.isArray(addresses) && addresses.length > 0) {
                const firstIp = addresses[0];
                if (dnsCache.size > 500) dnsCache.clear();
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

/**
 * Fetches raw text from a URL (handles HTTP/HTTPS and 30x redirects).
 */
function fetchText(targetUrl, redirectDepth = 0) {
    return new Promise((resolve, reject) => {
        if (redirectDepth > 5) {
            return reject(new Error(`Too many redirects fetching ${targetUrl}`));
        }
        const client = targetUrl.startsWith('https') ? https : http;
        const req = client.get(targetUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            lookup: resilientLookup,
            autoSelectFamily: false,
            timeout: 8000
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = new URL(res.headers.location, targetUrl).toString();
                res.resume();
                return resolve(fetchText(nextUrl, redirectDepth + 1));
            }
            let data = '';
            res.on('data', chunk => data += chunk);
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

/**
 * Derives the AES-GCM crypto key from the store's key string.
 */
async function getDerivedKey(keyStr) {
    let hex = keyStr.slice(3, -3);
    hex = hex.slice(0, 32) + hex.slice(36);
    const rawKey = new Uint8Array(hex.match(/.{1,2}/g).map(g => parseInt(g, 16)));
    return await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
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
async function dynamicApiRequest(storeUrl, endpoint, payload = {}, isMultipart = true, options = {}) {
    const storeConfig = await getStoreConfig(storeUrl);
    const encrypted = await encrypt(payload, storeConfig.keyString);

    return new Promise((resolve, reject) => {
        let headers = {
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
            lookup: resilientLookup,
            autoSelectFamily: false,
            timeout: 15000
        }, (res) => {
            let resBody = '';
            const setCookies = parseSetCookieHeaders(res.headers['set-cookie']);
            res.on('data', chunk => resBody += chunk);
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
            const timeoutErr = new Error(`Dynamic API request timeout after 15s to ${storeConfig.hostname}/api/${endpoint}`);
            timeoutErr.statusCode = 504;
            req.destroy(timeoutErr);
        });
        req.on('error', (err) => {
            if (!err.statusCode) {
                err.statusCode = 502;
                err.message = `Upstream source store (${storeConfig.hostname}) is unreachable: ${err.code || err.message}`;
            }
            reject(err);
        });
        req.write(bodyBuffer);
        req.end();
    });
}

module.exports = {
    dynamicApiRequest,
    getStoreConfig,
    discoverStorePublicConfig,
    encrypt,
    decrypt,
    parseSetCookieHeaders,
    buildCookieHeader,
    resilientLookup,
    CDN
};

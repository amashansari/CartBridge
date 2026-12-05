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
function fetchText(targetUrl, redirectDepth = 0) {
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

        const client = parsed.protocol === 'https:' ? https : http;
        const req = client.get(parsed, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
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
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve(data));
        });
        req.on('timeout', () => {
            const tErr = new Error('Timeout fetching upstream bundle');
            tErr.statusCode = 503;
            req.destroy(tErr);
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
                const trimmed = String(resBody || '').trim();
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
                        data: decrypted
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
            reject(sanitized);
        });
        req.write(bodyBuffer);
        req.end();
    });
}

async function dynamicApiRequest(storeUrl, endpoint, payload = {}, isMultipart = true, options = {}) {
    const storeConfig = await getStoreConfig(storeUrl);
    const maxAttempts = options.retryable === true ? 3 : 1;
    const retryDelays = [150, 350];

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const encrypted = await encrypt(payload, storeConfig.keyString);
        try {
            const result = await executeDynamicApiRequestAttempt(storeConfig, endpoint, encrypted, isMultipart, options);
            const shouldRetry = attempt < maxAttempts && (result.isTransientError || result.status >= 500 || result.status === 429);
            if (!shouldRetry) {
                return result;
            }
        } catch (err) {
            if (attempt >= maxAttempts) {
                throw err;
            }
        }
        await sleep(retryDelays[attempt - 1] || 300);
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
    CDN
};

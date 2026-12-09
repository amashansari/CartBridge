/**
 * Database & Persistence Layer for CartBridge
 *
 * Supports:
 * 1. Supabase PostgreSQL via native HTTPS REST (zero external npm dependencies).
 * 2. Automatic Local JSON/File fallback if tables are not yet created in Supabase.
 * 3. High-performance in-memory cache for storefront store status checks.
 * 4. Military-grade scrypt password hashing for administrators.
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { normalizePlatform, normalizePublicServerUrl } = require('./store_key');

const supabaseHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: 24,
    maxFreeSockets: 8
});

// Environment configurations (loads local .env if not already present in process.env)
try {
    const envPath = path.join(__dirname, '.env');
    if (fs.existsSync(envPath)) {
        const raw = fs.readFileSync(envPath, 'utf8');
        for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx === -1) continue;
            const key = trimmed.slice(0, eqIdx).trim();
            const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
            if (process.env[key] === undefined) {
                process.env[key] = val;
            }
        }
    }
} catch {
    // Non-fatal
}

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
const ADMIN_INITIAL_PASSWORD = process.env.ADMIN_INITIAL_PASSWORD || '';

// In-memory cache for store enabled/disabled status & revoked keys
const STATUS_CACHE_TTL_MS = 60 * 1000; // 60 seconds
const MAX_STATUS_CACHE_SIZE = 1000;
const storeStatusCache = new Map();
const MAX_REVOKED_CACHE_SIZE = 5000;
const revokedKeyCache = new Set();

// Pure in-memory fallback (zero local disk files, persistence is handled by Supabase)
let localDbState = {
    admins: [],
    users: [],
    stores: [],
    revoked_keys: [],
    app_settings: {}
};

function ensureLocalDb() {
    return localDbState;
}

function saveLocalDb() {
    // Zero disk write: persistence is on Supabase
}

/**
 * Native scrypt password hashing
 */
function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
    if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
    const parts = storedHash.split(':');
    if (parts.length !== 3) return false;
    const salt = parts[1];
    const originalHash = parts[2];
    const testHash = crypto.scryptSync(password, salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(testHash, 'hex'), Buffer.from(originalHash, 'hex'));
}

/**
 * Supabase REST API Caller (using native Node https)
 */
function supabaseRequest(endpointPath, options = {}) {
    return new Promise((resolve, reject) => {
        if (!SUPABASE_URL || !SUPABASE_KEY) {
            return reject(new Error('SUPABASE_NOT_CONFIGURED'));
        }

        const fullUrl = new URL(`${SUPABASE_URL}/rest/v1/${endpointPath.replace(/^\//, '')}`);
        const method = options.method || 'GET';
        const headers = {
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`,
            'Content-Type': 'application/json',
            'Prefer': options.prefer || 'return=representation',
            ...(options.headers || {})
        };

        const req = https.request(fullUrl, {
            method,
            headers,
            agent: supabaseHttpsAgent,
            timeout: 8000
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                let parsed = null;
                try {
                    parsed = data ? JSON.parse(data) : null;
                } catch (e) {
                    parsed = data;
                }

                if (res.statusCode >= 200 && res.statusCode < 300) {
                    return resolve({ data: parsed, status: res.statusCode, headers: res.headers });
                }
                const err = new Error(parsed?.message || `Supabase HTTP ${res.statusCode}`);
                err.status = res.statusCode;
                err.details = parsed;
                return reject(err);
            });
        });

        req.on('timeout', () => {
            req.destroy(new Error('Supabase request timeout'));
        });
        req.on('error', reject);

        if (options.body) {
            req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
        }
        req.end();
    });
}

let supabasePlatformColumnSupported = null;
let supabasePublicServerUrlColumnSupported = null;
let supabaseAppSettingsSupported = null;

function isMissingStoreColumnError(err, columnName) {
    const code = err?.details?.code || '';
    const msg = String(err?.message || err?.details?.message || '').toLowerCase();
    return (code === 'PGRST204' || msg.includes('column') || msg.includes('schema cache')) && msg.includes(columnName);
}

function isMissingAppSettingsTableError(err) {
    const code = String(err?.details?.code || '').toUpperCase();
    const msg = String(err?.message || err?.details?.message || '').toLowerCase();
    return err?.status === 404 || code === 'PGRST205' || code === '42P01' || (msg.includes('app_settings') && (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('not found')));
}

function tryNormalizePublicServerUrl(input) {
    try {
        return normalizePublicServerUrl(input, { allowEmpty: true });
    } catch {
        return '';
    }
}

function getEnvDefaultPublicServerUrl() {
    return tryNormalizePublicServerUrl(process.env.PUBLIC_CARTBRIDGE_SERVER_URL || process.env.PUBLIC_SERVER_URL || '');
}

const SETTINGS_CACHE_TTL_MS = 60 * 1000;
let publicServerUrlCache = { value: '', loaded: false, checkedAt: 0 };
let publicServerUrlInFlight = null;

function getCachedPublicServerUrl() {
    if (publicServerUrlCache.loaded) {
        return publicServerUrlCache.value || getEnvDefaultPublicServerUrl();
    }
    return tryNormalizePublicServerUrl(localDbState.app_settings?.public_server_url || '') || getEnvDefaultPublicServerUrl();
}

async function supabaseStoreMutation(endpointPath, method, body) {
    const payload = { ...body };
    if (supabasePlatformColumnSupported === false) {
        delete payload.platform;
    }
    if (supabasePublicServerUrlColumnSupported === false) {
        delete payload.public_server_url;
    }

    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const res = await supabaseRequest(endpointPath, { method, body: payload });
            if ('platform' in payload) supabasePlatformColumnSupported = true;
            if ('public_server_url' in payload) supabasePublicServerUrlColumnSupported = true;
            return res;
        } catch (e) {
            let retried = false;
            if ('platform' in payload && isMissingStoreColumnError(e, 'platform')) {
                supabasePlatformColumnSupported = false;
                delete payload.platform;
                retried = true;
            }
            if ('public_server_url' in payload && isMissingStoreColumnError(e, 'public_server_url')) {
                supabasePublicServerUrlColumnSupported = false;
                delete payload.public_server_url;
                retried = true;
            }
            if (!retried) throw e;
        }
    }
    return await supabaseRequest(endpointPath, { method, body: payload });
}

async function fetchStoreForAccess(filterExpr) {
    const buildCols = () => {
        const cols = ['status', 'shopify_domain', 'source_url', 'details'];
        if (supabasePlatformColumnSupported !== false) cols.push('platform');
        if (supabasePublicServerUrlColumnSupported !== false) cols.push('public_server_url');
        return cols.join(',');
    };

    for (let attempt = 0; attempt < 3; attempt++) {
        const cols = buildCols();
        try {
            const res = await supabaseRequest(`stores?${filterExpr}&select=${cols}&limit=1`);
            if (cols.includes('platform')) supabasePlatformColumnSupported = true;
            if (cols.includes('public_server_url')) supabasePublicServerUrlColumnSupported = true;
            return res;
        } catch (e) {
            let retried = false;
            if (cols.includes('platform') && isMissingStoreColumnError(e, 'platform')) {
                supabasePlatformColumnSupported = false;
                retried = true;
            }
            if (cols.includes('public_server_url') && isMissingStoreColumnError(e, 'public_server_url')) {
                supabasePublicServerUrlColumnSupported = false;
                retried = true;
            }
            if (!retried) throw e;
        }
    }
    return await supabaseRequest(`stores?${filterExpr}&select=status,shopify_domain,source_url,details&limit=1`);
}

/**
 * Determine if Supabase tables exist and are working
 */
let supabaseAvailable = null;
async function isSupabaseAvailable() {
    if (supabaseAvailable !== null) return supabaseAvailable;
    if (!SUPABASE_URL || !SUPABASE_KEY) {
        supabaseAvailable = false;
        return false;
    }
    try {
        await supabaseRequest('admins?select=id&limit=1');
        supabaseAvailable = true;
        console.log('[Database] Connected to Supabase PostgreSQL successfully.');
        return true;
    } catch (e) {
        console.warn(`[Database] Supabase tables not detected (${e.message}). Using local JSON storage fallback.`);
        supabaseAvailable = false;
        return false;
    }
}

/**
 * Ensure default administrator exists on startup
 */
async function ensureDefaultAdmin() {
    if (!ADMIN_EMAIL || !ADMIN_INITIAL_PASSWORD) {
        console.warn('[Database] ADMIN_EMAIL or ADMIN_INITIAL_PASSWORD not set; skipping default admin seeding.');
        return;
    }
    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`admins?email=eq.${encodeURIComponent(ADMIN_EMAIL)}`);
            if (!data || data.length === 0) {
                console.log(`[Database] Seeding default admin user: ${ADMIN_EMAIL}`);
                await supabaseRequest('admins', {
                    method: 'POST',
                    body: {
                        email: ADMIN_EMAIL,
                        password_hash: hashPassword(ADMIN_INITIAL_PASSWORD),
                        name: 'Admin',
                        role: 'superadmin'
                    }
                });
            }
            return;
        } catch (e) {
            console.error('[Database] Failed to seed admin in Supabase:', e.message);
        } finally {
            await getPublicServerUrl({ forceRefresh: true }).catch(() => {});
        }
    }

    // Local DB fallback
    const db = ensureLocalDb();
    const existing = db.admins.find(a => a.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
    if (!existing) {
        console.log(`[Database] Seeding default admin in local storage: ${ADMIN_EMAIL}`);
        db.admins.push({
            id: crypto.randomUUID(),
            email: ADMIN_EMAIL,
            password_hash: hashPassword(ADMIN_INITIAL_PASSWORD),
            name: 'Admin',
            role: 'superadmin',
            created_at: new Date().toISOString()
        });
        saveLocalDb();
    }
    await getPublicServerUrl({ forceRefresh: true }).catch(() => {});
}

async function getPublicServerUrl({ forceRefresh = false } = {}) {
    if (!forceRefresh && publicServerUrlCache.loaded && (Date.now() - publicServerUrlCache.checkedAt < SETTINGS_CACHE_TTL_MS)) {
        return publicServerUrlCache.value || getEnvDefaultPublicServerUrl();
    }

    if (!forceRefresh && publicServerUrlInFlight) {
        return publicServerUrlInFlight;
    }

    const loader = (async () => {
        const hasSupabase = await isSupabaseAvailable();
        if (hasSupabase && supabaseAppSettingsSupported !== false) {
            try {
                const { data } = await supabaseRequest('app_settings?key=eq.public_server_url&select=value&limit=1');
                supabaseAppSettingsSupported = true;
                const rawVal = data?.[0]?.value;
                const candidate = (rawVal && typeof rawVal === 'object') ? rawVal.url : rawVal;
                const clean = tryNormalizePublicServerUrl(candidate || '');
                publicServerUrlCache = { value: clean, loaded: true, checkedAt: Date.now() };
                if (clean) {
                    localDbState.app_settings = localDbState.app_settings || {};
                    localDbState.app_settings.public_server_url = clean;
                }
                return clean || getEnvDefaultPublicServerUrl();
            } catch (e) {
                if (isMissingAppSettingsTableError(e)) {
                    supabaseAppSettingsSupported = false;
                    console.warn('[Database] app_settings table not detected (run schema.sql to persist global settings in Supabase).');
                } else {
                    console.error('[Database] getPublicServerUrl Supabase error:', e.message);
                }
            }
        }

        const memClean = tryNormalizePublicServerUrl(localDbState.app_settings?.public_server_url || '');
        publicServerUrlCache = { value: memClean, loaded: true, checkedAt: Date.now() };
        return memClean || getEnvDefaultPublicServerUrl();
    })().finally(() => {
        if (publicServerUrlInFlight === loader) {
            publicServerUrlInFlight = null;
        }
    });

    if (!forceRefresh) {
        publicServerUrlInFlight = loader;
    }
    return loader;
}

async function updateAllStoresPublicServerUrl(publicServerUrl) {
    const cleanUrl = normalizePublicServerUrl(publicServerUrl, { allowEmpty: true });
    const now = new Date().toISOString();
    const updatedStores = [];
    const hasSupabase = await isSupabaseAvailable();

    if (hasSupabase) {
        const { data } = await supabaseRequest('stores?select=id,platform,shopify_domain,store_name,store_key,status,details');
        for (const row of (data || [])) {
            const prevDetails = (row.details && typeof row.details === 'object') ? row.details : {};
            const nextDetails = {
                ...prevDetails,
                public_server_url: cleanUrl
            };
            await supabaseStoreMutation(`stores?id=eq.${encodeURIComponent(row.id)}`, 'PATCH', {
                public_server_url: cleanUrl,
                details: nextDetails,
                updated_at: now
            });
            updatedStores.push({
                id: row.id,
                platform: normalizePlatform(row.platform || prevDetails.platform || 'shopify'),
                shopify_domain: row.shopify_domain,
                store_name: row.store_name,
                store_key: row.store_key,
                status: row.status,
                details: nextDetails,
                public_server_url: cleanUrl
            });
        }
    } else {
        const db = ensureLocalDb();
        for (const store of (db.stores || [])) {
            const prevDetails = (store.details && typeof store.details === 'object') ? store.details : {};
            store.public_server_url = cleanUrl;
            store.details = {
                ...prevDetails,
                public_server_url: cleanUrl
            };
            store.updated_at = now;
            updatedStores.push({
                id: store.id,
                platform: normalizePlatform(store.platform || store.details.platform || 'shopify'),
                shopify_domain: store.shopify_domain,
                store_name: store.store_name,
                store_key: store.store_key,
                status: store.status,
                details: store.details,
                public_server_url: cleanUrl
            });
        }
        saveLocalDb();
    }

    invalidateStoreStatusCache();
    return updatedStores;
}

async function setPublicServerUrl(rawUrl, { applyToAllStores = false } = {}) {
    const cleanUrl = normalizePublicServerUrl(rawUrl, { allowEmpty: false });
    const now = new Date().toISOString();

    localDbState.app_settings = localDbState.app_settings || {};
    localDbState.app_settings.public_server_url = cleanUrl;
    publicServerUrlCache = { value: cleanUrl, loaded: true, checkedAt: Date.now() };

    const hasSupabase = await isSupabaseAvailable();
    let persistedInSupabase = false;
    let schemaMigrationRequired = false;

    if (hasSupabase) {
        try {
            const { data: existing } = await supabaseRequest('app_settings?key=eq.public_server_url&select=key&limit=1');
            if (existing && existing.length > 0) {
                await supabaseRequest('app_settings?key=eq.public_server_url', {
                    method: 'PATCH',
                    body: { value: { url: cleanUrl }, updated_at: now }
                });
            } else {
                await supabaseRequest('app_settings', {
                    method: 'POST',
                    body: { key: 'public_server_url', value: { url: cleanUrl }, updated_at: now }
                });
            }
            supabaseAppSettingsSupported = true;
            persistedInSupabase = true;
        } catch (e) {
            if (isMissingAppSettingsTableError(e)) {
                supabaseAppSettingsSupported = false;
                schemaMigrationRequired = true;
                console.warn('[Database] Could not persist global public_server_url to app_settings (run schema.sql migration):', e.message);
            } else {
                throw e;
            }
        }
    }

    const updatedStores = applyToAllStores
        ? await updateAllStoresPublicServerUrl(cleanUrl)
        : [];

    return {
        public_server_url: cleanUrl,
        persisted_in: hasSupabase ? (persistedInSupabase ? 'supabase' : (applyToAllStores ? 'supabase_stores_and_memory' : 'memory')) : 'memory',
        schema_migration_required: schemaMigrationRequired,
        stores_updated: updatedStores.length,
        updated_stores: updatedStores
    };
}

/**
 * Admin Authentication
 */
async function getAdminByEmail(email) {
    if (!email) return null;
    const cleanEmail = String(email).toLowerCase().trim();
    const hasSupabase = await isSupabaseAvailable();

    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`admins?email=eq.${encodeURIComponent(cleanEmail)}&limit=1`);
            return data && data.length > 0 ? data[0] : null;
        } catch (e) {
            console.error('[Database] getAdminByEmail error:', e.message);
        }
    }

    const db = ensureLocalDb();
    return db.admins.find(a => a.email.toLowerCase() === cleanEmail) || null;
}

async function updateAdminPassword(adminId, newPassword) {
    const password_hash = hashPassword(newPassword);
    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        try {
            await supabaseRequest(`admins?id=eq.${adminId}`, {
                method: 'PATCH',
                body: { password_hash, updated_at: new Date().toISOString() }
            });
            return true;
        } catch (e) {
            console.error('[Database] updateAdminPassword Supabase error:', e.message);
            throw e;
        }
    }
    const db = ensureLocalDb();
    const admin = db.admins.find(a => a.id === adminId);
    if (admin) {
        admin.password_hash = password_hash;
        admin.updated_at = new Date().toISOString();
        saveLocalDb();
        return true;
    }
    return false;
}

/**
 * Store Management & Users
 */
function canonicalDomain(domain) {
    if (!domain) return '';
    let d = String(domain).toLowerCase().trim();
    d = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').split(':')[0];
    return d;
}

function canonicalDomainList(input) {
    const arr = Array.isArray(input) ? input : String(input || '').split(/[\s,;]+/);
    const set = new Set();
    for (const item of arr) {
        const clean = canonicalDomain(item);
        if (clean && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(clean)) {
            set.add(clean);
        }
    }
    return Array.from(set);
}

function hashStoreKey(storeKey) {
    if (!storeKey || typeof storeKey !== 'string') return '';
    return crypto.createHash('sha256').update(storeKey.trim()).digest('hex');
}

function markRevokedInCache(keyHash) {
    if (!keyHash) return;
    if (revokedKeyCache.size >= MAX_REVOKED_CACHE_SIZE) {
        const oldest = revokedKeyCache.values().next().value;
        revokedKeyCache.delete(oldest);
    }
    revokedKeyCache.add(keyHash);
}

function setStatusCache(cacheKey, result) {
    if (storeStatusCache.size >= MAX_STATUS_CACHE_SIZE) {
        const oldestKey = storeStatusCache.keys().next().value;
        storeStatusCache.delete(oldestKey);
    }
    storeStatusCache.set(cacheKey, { ...result, checkedAt: Date.now() });
}

async function isKeyRevoked(storeKey) {
    const keyHash = hashStoreKey(storeKey);
    if (!keyHash) return false;
    if (revokedKeyCache.has(keyHash)) return true;

    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`revoked_keys?key_hash=eq.${keyHash}&select=id&limit=1`);
            if (data && data.length > 0) {
                markRevokedInCache(keyHash);
                return true;
            }
        } catch (e) {
            // Non-fatal if revoked_keys table has not yet been created
            if (!String(e.message || '').includes('404')) {
                console.error('[Database] isKeyRevoked error:', e.message);
            }
        }
    } else {
        const db = ensureLocalDb();
        if ((db.revoked_keys || []).some(r => r.key_hash === keyHash)) {
            markRevokedInCache(keyHash);
            return true;
        }
    }
    return false;
}

const verifyAccessInFlight = new Map();

async function verifyStoreAccess(shopifyDomain, storeKey = '') {
    const clean = canonicalDomain(shopifyDomain);
    const keyHash = hashStoreKey(storeKey);

    if (keyHash && revokedKeyCache.has(keyHash)) {
        return {
            allowed: false,
            code: 'STORE_KEY_REVOKED',
            message: 'This store key has been permanently disabled and cannot be used.'
        };
    }

    if (!clean && !keyHash) {
        return { allowed: true };
    }

    const cacheKey = `${clean}::${keyHash}`;
    const cached = storeStatusCache.get(cacheKey);
    if (cached && (Date.now() - cached.checkedAt < STATUS_CACHE_TTL_MS)) {
        return {
            allowed: cached.allowed,
            code: cached.code,
            message: cached.message,
            platform: cached.platform || '',
            active_config_key: cached.active_config_key || '',
            db_shopify_domain: cached.db_shopify_domain || '',
            db_source_url: cached.db_source_url || '',
            public_server_url: cached.public_server_url || '',
            allowed_domains: cached.allowed_domains || [],
            require_app_proxy_hmac: Boolean(cached.require_app_proxy_hmac)
        };
    }

    if (verifyAccessInFlight.has(cacheKey)) {
        return verifyAccessInFlight.get(cacheKey);
    }

    const flight = (async () => {
        let result = {
            allowed: true,
            platform: '',
            active_config_key: '',
            db_shopify_domain: '',
            db_source_url: '',
            public_server_url: '',
            allowed_domains: [],
            require_app_proxy_hmac: false
        };
        let shouldCache = true;
        const hasSupabase = await isSupabaseAvailable();

        const applyStoreRow = (row) => {
            if (row.status !== 'enabled') {
                return {
                    allowed: false,
                    code: 'STORE_DISABLED',
                    message: 'This store has been suspended or disabled by the administrator. Please contact support.'
                };
            }
            const rowDetails = (row.details && typeof row.details === 'object') ? row.details : {};
            const rowPlatform = normalizePlatform(row.platform || rowDetails.platform || 'shopify');
            const rowPublicUrl = tryNormalizePublicServerUrl(row.public_server_url || rowDetails.public_server_url || '');
            return {
                allowed: true,
                platform: rowPlatform,
                active_config_key: rowDetails.active_config_key || '',
                db_shopify_domain: row.shopify_domain || '',
                db_source_url: row.source_url || '',
                public_server_url: rowPublicUrl,
                allowed_domains: canonicalDomainList(rowDetails.allowed_domains || []),
                require_app_proxy_hmac: rowPlatform === 'shopify' ? Boolean(rowDetails.require_app_proxy_hmac) : false
            };
        };

        const loadStoreRow = async () => {
            if (hasSupabase) {
                let row = null;
                if (clean) {
                    const { data } = await fetchStoreForAccess(`shopify_domain=eq.${encodeURIComponent(clean)}`);
                    if (data && data.length > 0) row = data[0];
                }
                if (!row && storeKey && String(storeKey).trim()) {
                    const { data: keyMatch } = await fetchStoreForAccess(`store_key=eq.${encodeURIComponent(String(storeKey).trim())}`);
                    if (keyMatch && keyMatch.length > 0) row = keyMatch[0];
                }
                return { row, source: 'supabase' };
            }
            const db = ensureLocalDb();
            let store = clean ? db.stores.find(s => canonicalDomain(s.shopify_domain) === clean) : null;
            if (!store && storeKey && String(storeKey).trim()) {
                store = db.stores.find(s => s.store_key === String(storeKey).trim());
            }
            return { row: store || null, source: 'memory' };
        };

        const [revoked, storeLookup] = await Promise.all([
            keyHash ? isKeyRevoked(storeKey) : Promise.resolve(false),
            loadStoreRow().catch((e) => {
                shouldCache = false;
                console.error('[Database] verifyStoreAccess error:', e.message);
                return { row: null, source: 'error' };
            })
        ]);

        if (revoked) {
            const res = {
                allowed: false,
                code: 'STORE_KEY_REVOKED',
                message: 'This store key has been permanently disabled and cannot be used.'
            };
            setStatusCache(cacheKey, res);
            return res;
        }

        if (storeLookup.row) {
            result = applyStoreRow(storeLookup.row);
        } else if (storeLookup.source === 'supabase' && keyHash) {
            result = {
                allowed: false,
                code: 'STORE_KEY_REVOKED',
                message: 'This store has been deleted and its store key is permanently disabled.'
            };
        }

        if (shouldCache) {
            setStatusCache(cacheKey, result);
        }
        return result;
    })().finally(() => {
        verifyAccessInFlight.delete(cacheKey);
    });

    verifyAccessInFlight.set(cacheKey, flight);
    return flight;
}

async function isStoreEnabled(shopifyDomain, storeKey = '') {
    const access = await verifyStoreAccess(shopifyDomain, storeKey);
    return access.allowed;
}

let registeredHostsCache = { hosts: new Set(), checkedAt: 0 };
let registeredHostsInFlight = null;
let statusCacheEpoch = 1;

function getStatusCacheEpoch() {
    return statusCacheEpoch;
}

function invalidateStoreStatusCache(shopifyDomain, extraDomain = '', storeKey = '') {
    statusCacheEpoch++;
    registeredHostsCache = { hosts: new Set(), checkedAt: 0 };
    if (!shopifyDomain && !extraDomain && !storeKey) {
        storeStatusCache.clear();
        return;
    }
    const cleanA = canonicalDomain(shopifyDomain);
    const cleanB = canonicalDomain(extraDomain);
    const keyHash = hashStoreKey(storeKey);
    for (const key of storeStatusCache.keys()) {
        if (
            (cleanA && (key === cleanA || key.startsWith(`${cleanA}::`))) ||
            (cleanB && (key === cleanB || key.startsWith(`${cleanB}::`))) ||
            (keyHash && key.endsWith(`::${keyHash}`))
        ) {
            storeStatusCache.delete(key);
        }
    }
}

async function isShopifyDomainTakenByOtherStore(shopifyDomain, excludeStoreId = '') {
    const clean = canonicalDomain(shopifyDomain);
    if (!clean) return false;
    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`stores?shopify_domain=eq.${encodeURIComponent(clean)}&select=id&limit=1`);
            return Boolean(data && data.length > 0 && String(data[0].id) !== String(excludeStoreId || ''));
        } catch {
            return false;
        }
    }
    const db = ensureLocalDb();
    return (db.stores || []).some(s => canonicalDomain(s.shopify_domain) === clean && String(s.id) !== String(excludeStoreId || ''));
}

async function isHostRegisteredInDb(hostname) {
    const clean = canonicalDomain(hostname);
    if (!clean) return false;
    if (registeredHostsCache.hosts.size > 0 && (Date.now() - registeredHostsCache.checkedAt < 60000)) {
        return registeredHostsCache.hosts.has(clean);
    }

    if (!registeredHostsInFlight) {
        registeredHostsInFlight = (async () => {
            const hostSet = new Set();
            const hasSupabase = await isSupabaseAvailable();
            if (hasSupabase) {
                try {
                    const { data } = await supabaseRequest('stores?status=eq.enabled&select=shopify_domain,details');
                    for (const row of (data || [])) {
                        const sd = canonicalDomain(row.shopify_domain);
                        if (sd) hostSet.add(sd);
                        for (const d of canonicalDomainList(row.details?.allowed_domains || [])) {
                            hostSet.add(d);
                        }
                    }
                    registeredHostsCache = { hosts: hostSet, checkedAt: Date.now() };
                    return hostSet;
                } catch {
                    return null;
                }
            }

            const db = ensureLocalDb();
            for (const s of (db.stores || [])) {
                if (s.status !== 'enabled') continue;
                const sd = canonicalDomain(s.shopify_domain);
                if (sd) hostSet.add(sd);
                for (const d of canonicalDomainList(s.details?.allowed_domains || [])) {
                    hostSet.add(d);
                }
            }
            registeredHostsCache = { hosts: hostSet, checkedAt: Date.now() };
            return hostSet;
        })().finally(() => {
            registeredHostsInFlight = null;
        });
    }

    const hostSet = await registeredHostsInFlight;
    return Boolean(hostSet && hostSet.has(clean));
}

function formatStoreListRow(s, user = {}) {
    const rawDetails = (s.details && typeof s.details === 'object') ? s.details : {};
    const { active_config_key, ...details } = rawDetails;
    const platform = normalizePlatform(s.platform || details.platform || 'shopify');
    const publicServerUrl = tryNormalizePublicServerUrl(s.public_server_url || details.public_server_url || '');
    return {
        id: s.id,
        platform,
        store_name: s.store_name,
        shopify_domain: s.shopify_domain,
        source_url: s.source_url,
        public_server_url: publicServerUrl,
        store_key: s.store_key,
        status: s.status,
        created_at: s.created_at,
        has_overrides: Boolean(active_config_key),
        details,
        missing_scopes: platform === 'shopify' && Array.isArray(details.missing_scopes) ? details.missing_scopes : [],
        allowed_domains: canonicalDomainList(details.allowed_domains || []),
        require_app_proxy_hmac: platform === 'shopify' ? Boolean(details.require_app_proxy_hmac) : false,
        webhook_status: details.webhook_status || null,
        token_error: platform === 'shopify' ? (details.token_error || null) : null,
        user_name: user?.name || details.merchant_name || 'N/A',
        user_email: user?.email || details.merchant_email || 'N/A',
        user_phone: user?.phone || details.merchant_phone || ''
    };
}

async function listUsersAndStores({ search = '', status = 'all', platform = 'all', page = 1, limit = 20 } = {}) {
    const offset = (Math.max(1, page) - 1) * limit;
    const cleanSearch = (search || '').toLowerCase().trim();
    const cleanPlatform = platform && platform !== 'all' ? normalizePlatform(platform) : 'all';

    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        try {
            let filter = 'select=*,user:users(*)&order=created_at.desc';
            if (status === 'enabled' || status === 'disabled') {
                filter += `&status=eq.${status}`;
            }
            if (cleanSearch) {
                filter += `&or=(store_name.ilike.*${cleanSearch}*,shopify_domain.ilike.*${cleanSearch}*)`;
            }
            const { data } = await supabaseRequest(`stores?${filter}`);
            let all = data || [];
            if (cleanPlatform !== 'all') {
                all = all.filter(s => normalizePlatform(s.platform || s.details?.platform || 'shopify') === cleanPlatform);
            }
            const paginated = all.slice(offset, offset + limit);

            return {
                total: all.length,
                page,
                limit,
                has_more: offset + limit < all.length,
                stores: paginated.map(s => formatStoreListRow(s, s.user || {}))
            };
        } catch (e) {
            console.error('[Database] listUsersAndStores Supabase error:', e.message);
        }
    }

    // Local DB fallback
    const db = ensureLocalDb();
    let stores = db.stores || [];

    if (status === 'enabled' || status === 'disabled') {
        stores = stores.filter(s => s.status === status);
    }
    if (cleanPlatform !== 'all') {
        stores = stores.filter(s => normalizePlatform(s.platform || s.details?.platform || 'shopify') === cleanPlatform);
    }
    if (cleanSearch) {
        stores = stores.filter(s => {
            const user = db.users.find(u => u.id === s.user_id) || {};
            return (
                (s.store_name || '').toLowerCase().includes(cleanSearch) ||
                (s.shopify_domain || '').toLowerCase().includes(cleanSearch) ||
                (user.name || '').toLowerCase().includes(cleanSearch) ||
                (user.email || '').toLowerCase().includes(cleanSearch)
            );
        });
    }

    const total = stores.length;
    const paginated = stores.slice(offset, offset + limit);

    return {
        total,
        page,
        limit,
        has_more: offset + limit < total,
        stores: paginated.map(s => formatStoreListRow(s, db.users.find(u => u.id === s.user_id) || {}))
    };
}

async function updateStoreStatus(storeId, newStatus) {
    if (!['enabled', 'disabled'].includes(newStatus)) {
        throw new Error('Invalid status. Must be "enabled" or "disabled"');
    }

    let affectedDomain = null;
    let affectedKey = '';
    const hasSupabase = await isSupabaseAvailable();

    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`stores?id=eq.${storeId}`, {
                method: 'PATCH',
                body: { status: newStatus, updated_at: new Date().toISOString() }
            });
            if (data && data.length > 0) {
                affectedDomain = data[0].shopify_domain;
                affectedKey = data[0].store_key || '';
            }
        } catch (e) {
            console.error('[Database] updateStoreStatus Supabase error:', e.message);
            throw e;
        }
    } else {
        const db = ensureLocalDb();
        const store = db.stores.find(s => s.id === storeId);
        if (!store) {
            throw new Error(`Store not found for ID: ${storeId}`);
        }
        store.status = newStatus;
        store.updated_at = new Date().toISOString();
        affectedDomain = store.shopify_domain;
        affectedKey = store.store_key || '';
        saveLocalDb();
    }

    // Immediately bust in-memory cache so storefront rejects requests at once
    if (affectedDomain || affectedKey) {
        invalidateStoreStatusCache(affectedDomain, '', affectedKey);
    }

    return { store_id: storeId, status: newStatus, domain: affectedDomain };
}

async function getStoreById(storeId) {
    if (!storeId) return null;
    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`stores?id=eq.${encodeURIComponent(storeId)}&select=*&limit=1`);
            return (data && data.length > 0) ? data[0] : null;
        } catch (e) {
            console.error('[Database] getStoreById Supabase error:', e.message);
            throw e;
        }
    }
    const db = ensureLocalDb();
    return (db.stores || []).find(s => s.id === storeId) || null;
}

async function updateStoreDetails(storeId, detailsPatch = {}) {
    const existing = await getStoreById(storeId);
    if (!existing) {
        const err = new Error('Store not found');
        err.statusCode = 404;
        throw err;
    }

    const mergedDetails = {
        ...((existing.details && typeof existing.details === 'object') ? existing.details : {}),
        ...detailsPatch
    };

    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        const { data } = await supabaseRequest(`stores?id=eq.${encodeURIComponent(storeId)}`, {
            method: 'PATCH',
            body: {
                details: mergedDetails,
                updated_at: new Date().toISOString()
            }
        });
        invalidateStoreStatusCache(existing.shopify_domain);
        return (data && data.length > 0) ? data[0] : { ...existing, details: mergedDetails };
    }

    const db = ensureLocalDb();
    const store = (db.stores || []).find(s => s.id === storeId);
    if (store) {
        store.details = mergedDetails;
        store.updated_at = new Date().toISOString();
        saveLocalDb();
    }
    invalidateStoreStatusCache(existing.shopify_domain);
    return store || { ...existing, details: mergedDetails };
}

/**
 * Updates editable store metadata & encrypted runtime overrides WITHOUT changing `store_key`.
 */
async function updateStoreInfo(storeId, { platform, store_name, shopify_domain, source_url, public_server_url, user_name, user_email, user_phone, details = {} } = {}) {
    const existing = await getStoreById(storeId);
    if (!existing) {
        const err = new Error('Store not found');
        err.statusCode = 404;
        throw err;
    }

    const storePlatform = normalizePlatform(
        platform || existing.platform || existing.details?.platform || 'shopify',
        { strict: Boolean(platform) }
    );
    const nextStoreName = store_name !== undefined && String(store_name).trim()
        ? String(store_name).trim()
        : existing.store_name;
    const nextShopifyDomain = storePlatform === 'shopify'
        ? (shopify_domain !== undefined && String(shopify_domain).trim()
            ? canonicalDomain(shopify_domain)
            : canonicalDomain(existing.shopify_domain))
        : canonicalDomain(shopify_domain || existing.shopify_domain);
    const nextSourceUrl = source_url !== undefined && String(source_url).trim()
        ? String(source_url).trim()
        : existing.source_url;
    const nextPublicServerUrl = public_server_url !== undefined
        ? normalizePublicServerUrl(public_server_url, { allowEmpty: true })
        : tryNormalizePublicServerUrl(existing.public_server_url || existing.details?.public_server_url || '');

    if (nextShopifyDomain && nextShopifyDomain !== canonicalDomain(existing.shopify_domain)) {
        const taken = await isShopifyDomainTakenByOtherStore(nextShopifyDomain, storeId);
        if (taken) {
            const err = new Error(`Another store is already connected with Shopify domain "${nextShopifyDomain}".`);
            err.statusCode = 409;
            throw err;
        }
    }

    const mergedDetails = {
        ...((existing.details && typeof existing.details === 'object') ? existing.details : {}),
        ...details,
        platform: storePlatform,
        public_server_url: nextPublicServerUrl
    };
    if (mergedDetails.allowed_domains !== undefined) {
        mergedDetails.allowed_domains = canonicalDomainList(mergedDetails.allowed_domains);
    }

    const cleanEmail = user_email !== undefined ? String(user_email).trim().toLowerCase() : '';
    const cleanName = user_name !== undefined ? String(user_name).trim() : '';
    const cleanPhone = user_phone !== undefined ? (String(user_phone).trim() || null) : undefined;
    let nextUserId = existing.user_id || null;
    let linkedUser = null;

    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        if (cleanEmail) {
            const { data: existingUser } = await supabaseRequest(`users?email=eq.${encodeURIComponent(cleanEmail)}&limit=1`);
            if (existingUser && existingUser.length > 0) {
                nextUserId = existingUser[0].id;
                const userPatch = {
                    ...(cleanName ? { name: cleanName } : {}),
                    ...(cleanPhone !== undefined ? { phone: cleanPhone } : {}),
                    updated_at: new Date().toISOString()
                };
                const { data: updatedUser } = await supabaseRequest(`users?id=eq.${encodeURIComponent(nextUserId)}`, {
                    method: 'PATCH',
                    body: userPatch
                });
                linkedUser = (updatedUser && updatedUser[0]) || existingUser[0];
            } else {
                const { data: createdUser } = await supabaseRequest('users', {
                    method: 'POST',
                    body: {
                        name: cleanName || nextStoreName || 'Store Owner',
                        email: cleanEmail,
                        phone: cleanPhone !== undefined ? cleanPhone : null
                    }
                });
                if (createdUser && createdUser[0]) {
                    nextUserId = createdUser[0].id;
                    linkedUser = createdUser[0];
                }
            }
        } else if (nextUserId && (cleanName || cleanPhone !== undefined)) {
            const userPatch = {
                ...(cleanName ? { name: cleanName } : {}),
                ...(cleanPhone !== undefined ? { phone: cleanPhone } : {}),
                updated_at: new Date().toISOString()
            };
            const { data: updatedUser } = await supabaseRequest(`users?id=eq.${encodeURIComponent(nextUserId)}`, {
                method: 'PATCH',
                body: userPatch
            });
            linkedUser = (updatedUser && updatedUser[0]) || null;
        }

        const { data } = await supabaseStoreMutation(`stores?id=eq.${encodeURIComponent(storeId)}`, 'PATCH', {
            user_id: nextUserId,
            platform: storePlatform,
            store_name: nextStoreName,
            shopify_domain: nextShopifyDomain,
            source_url: nextSourceUrl,
            public_server_url: nextPublicServerUrl,
            details: mergedDetails,
            updated_at: new Date().toISOString()
        });
        invalidateStoreStatusCache(existing.shopify_domain, nextShopifyDomain, existing.store_key);
        const updatedRow = (data && data[0]) || {
            ...existing,
            user_id: nextUserId,
            platform: storePlatform,
            store_name: nextStoreName,
            shopify_domain: nextShopifyDomain,
            source_url: nextSourceUrl,
            public_server_url: nextPublicServerUrl,
            details: mergedDetails
        };
        return formatStoreListRow(updatedRow, linkedUser || {});
    }

    const db = ensureLocalDb();
    if (cleanEmail) {
        let user = db.users.find(u => u.email.toLowerCase() === cleanEmail);
        if (!user) {
            user = {
                id: crypto.randomUUID(),
                name: cleanName || nextStoreName || 'Store Owner',
                email: cleanEmail,
                phone: cleanPhone !== undefined ? cleanPhone : null,
                created_at: new Date().toISOString()
            };
            db.users.push(user);
        } else {
            if (cleanName) user.name = cleanName;
            if (cleanPhone !== undefined) user.phone = cleanPhone;
            user.updated_at = new Date().toISOString();
        }
        nextUserId = user.id;
        linkedUser = user;
    } else if (nextUserId) {
        const user = db.users.find(u => u.id === nextUserId);
        if (user) {
            if (cleanName) user.name = cleanName;
            if (cleanPhone !== undefined) user.phone = cleanPhone;
            user.updated_at = new Date().toISOString();
            linkedUser = user;
        }
    }

    const store = (db.stores || []).find(s => s.id === storeId);
    if (store) {
        store.user_id = nextUserId;
        store.platform = storePlatform;
        store.store_name = nextStoreName;
        store.shopify_domain = nextShopifyDomain;
        store.source_url = nextSourceUrl;
        store.public_server_url = nextPublicServerUrl;
        store.details = mergedDetails;
        store.updated_at = new Date().toISOString();
        saveLocalDb();
    }
    invalidateStoreStatusCache(existing.shopify_domain, nextShopifyDomain, existing.store_key);
    return formatStoreListRow(store || existing, linkedUser || {});
}

async function deleteStore(storeId) {
    const store = await getStoreById(storeId);
    if (!store) {
        const err = new Error('Store not found');
        err.statusCode = 404;
        throw err;
    }

    const keyHash = hashStoreKey(store.store_key);
    const cleanDomain = canonicalDomain(store.shopify_domain);
    markRevokedInCache(keyHash);
    invalidateStoreStatusCache(cleanDomain, '', store.store_key);

    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        if (keyHash) {
            try {
                const { data: existingRevoked } = await supabaseRequest(`revoked_keys?key_hash=eq.${keyHash}&select=id&limit=1`);
                if (!existingRevoked || existingRevoked.length === 0) {
                    await supabaseRequest('revoked_keys', {
                        method: 'POST',
                        body: {
                            key_hash: keyHash,
                            shopify_domain: cleanDomain,
                            store_name: store.store_name
                        }
                    });
                }
            } catch (e) {
                console.warn('[Database] Could not persist to revoked_keys table (run schema.sql in Supabase):', e.message);
            }
        }

        await supabaseRequest(`stores?id=eq.${encodeURIComponent(storeId)}`, { method: 'DELETE' });

        if (store.user_id) {
            try {
                const { data: remaining } = await supabaseRequest(`stores?user_id=eq.${encodeURIComponent(store.user_id)}&select=id&limit=1`);
                if (Array.isArray(remaining) && remaining.length === 0) {
                    await supabaseRequest(`users?id=eq.${encodeURIComponent(store.user_id)}`, { method: 'DELETE' });
                }
            } catch (e) {
                console.warn('[Database] Orphan user cleanup warning:', e.message);
            }
        }
    } else {
        const db = ensureLocalDb();
        if (keyHash && !(db.revoked_keys || []).some(r => r.key_hash === keyHash)) {
            db.revoked_keys = db.revoked_keys || [];
            db.revoked_keys.push({
                id: crypto.randomUUID(),
                key_hash: keyHash,
                shopify_domain: cleanDomain,
                store_name: store.store_name,
                revoked_at: new Date().toISOString()
            });
        }
        db.stores = (db.stores || []).filter(s => s.id !== storeId);
        if (store.user_id && !db.stores.some(s => s.user_id === store.user_id)) {
            db.users = (db.users || []).filter(u => u.id !== store.user_id);
        }
        saveLocalDb();
    }

    return {
        store_id: store.id,
        store_name: store.store_name,
        shopify_domain: cleanDomain,
        key_revoked: true
    };
}

async function saveStoreSetup({ platform, store_name, shopify_domain, source_url, public_server_url = '', store_key, user_name, user_email, user_phone, details = {} }) {
    const cleanDomain = canonicalDomain(shopify_domain);
    const storePlatform = normalizePlatform(platform || details?.platform || 'shopify', { strict: Boolean(platform) });
    const cleanPublicServerUrl = normalizePublicServerUrl(
        public_server_url !== undefined ? public_server_url : (details?.public_server_url || ''),
        { allowEmpty: true }
    );
    const mergedDetails = {
        ...((details && typeof details === 'object') ? details : {}),
        platform: storePlatform,
        public_server_url: cleanPublicServerUrl
    };
    const hasSupabase = await isSupabaseAvailable();

    let userId = null;
    let storeId = crypto.randomUUID();

    if (hasSupabase) {
        try {
            // Find or create user
            if (user_email) {
                const { data: existingUser } = await supabaseRequest(`users?email=eq.${encodeURIComponent(user_email)}&limit=1`);
                if (existingUser && existingUser.length > 0) {
                    userId = existingUser[0].id;
                } else {
                    const { data: newUser } = await supabaseRequest('users', {
                        method: 'POST',
                        body: {
                            name: user_name || store_name || 'Store Owner',
                            email: user_email,
                            phone: user_phone || null
                        }
                    });
                    if (newUser && newUser.length > 0) userId = newUser[0].id;
                }
            }

            // Upsert store by internal domain/store_id
            const { data: existingStore } = await supabaseRequest(`stores?shopify_domain=eq.${encodeURIComponent(cleanDomain)}&limit=1`);
            if (existingStore && existingStore.length > 0) {
                storeId = existingStore[0].id;
                await supabaseStoreMutation(`stores?id=eq.${storeId}`, 'PATCH', {
                    platform: storePlatform,
                    store_name,
                    source_url,
                    public_server_url: cleanPublicServerUrl,
                    store_key,
                    details: mergedDetails,
                    updated_at: new Date().toISOString()
                });
            } else {
                await supabaseStoreMutation('stores', 'POST', {
                    id: storeId,
                    user_id: userId,
                    platform: storePlatform,
                    store_name,
                    shopify_domain: cleanDomain,
                    source_url,
                    public_server_url: cleanPublicServerUrl,
                    store_key,
                    status: 'enabled',
                    details: mergedDetails
                });
            }
        } catch (e) {
            console.error('[Database] saveStoreSetup Supabase error:', e.message);
        }
    } else {
        const db = ensureLocalDb();
        if (user_email) {
            let user = db.users.find(u => u.email.toLowerCase() === user_email.toLowerCase());
            if (!user) {
                user = {
                    id: crypto.randomUUID(),
                    name: user_name || store_name || 'Store Owner',
                    email: user_email,
                    phone: user_phone || null,
                    created_at: new Date().toISOString()
                };
                db.users.push(user);
            }
            userId = user.id;
        }

        let store = db.stores.find(s => canonicalDomain(s.shopify_domain) === cleanDomain);
        if (store) {
            store.platform = storePlatform;
            store.store_name = store_name;
            store.source_url = source_url;
            store.public_server_url = cleanPublicServerUrl;
            store.store_key = store_key;
            store.details = mergedDetails;
            store.updated_at = new Date().toISOString();
            storeId = store.id;
        } else {
            store = {
                id: storeId,
                user_id: userId,
                platform: storePlatform,
                store_name,
                shopify_domain: cleanDomain,
                source_url,
                public_server_url: cleanPublicServerUrl,
                store_key,
                status: 'enabled',
                details: mergedDetails,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
            };
            db.stores.push(store);
        }
        saveLocalDb();
    }

    invalidateStoreStatusCache(cleanDomain, '', store_key);

    return {
        store_id: storeId,
        platform: storePlatform,
        domain: cleanDomain,
        public_server_url: cleanPublicServerUrl,
        status: 'enabled'
    };
}

async function getDashboardStats() {
    const hasSupabase = await isSupabaseAvailable();

    if (hasSupabase) {
        try {
            const [storesRes, usersRes] = await Promise.all([
                supabaseRequest('stores?select=id,status,created_at'),
                supabaseRequest('users?select=id')
            ]);
            const stores = storesRes.data || [];
            const users = usersRes.data || [];

            const active = stores.filter(s => s.status === 'enabled').length;
            const disabled = stores.filter(s => s.status === 'disabled').length;

            return {
                total_users: users.length,
                total_stores: stores.length,
                active_stores: active,
                disabled_stores: disabled
            };
        } catch (e) {
            console.error('[Database] getDashboardStats Supabase error:', e.message);
        }
    }

    const db = ensureLocalDb();
    const stores = db.stores || [];
    const users = db.users || [];
    return {
        total_users: users.length,
        total_stores: stores.length,
        active_stores: stores.filter(s => s.status === 'enabled').length,
        disabled_stores: stores.filter(s => s.status === 'disabled').length
    };
}

const domainStoreKeyCache = new Map();

async function getStoreKeyByDomain(domain) {
    const clean = canonicalDomain(domain);
    if (!clean) return '';
    const cached = domainStoreKeyCache.get(clean);
    if (cached && (Date.now() - cached.at < 60000)) {
        return cached.storeKey;
    }
    let storeKey = '';
    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`stores?shopify_domain=eq.${encodeURIComponent(clean)}&select=store_key,status&limit=1`);
            if (Array.isArray(data) && data[0]?.store_key) {
                storeKey = String(data[0].store_key).trim();
            }
        } catch {}
    } else {
        const db = ensureLocalDb();
        const found = (db.stores || []).find(s => canonicalDomain(s.shopify_domain) === clean);
        if (found?.store_key) storeKey = String(found.store_key).trim();
    }
    if (storeKey) {
        if (domainStoreKeyCache.size >= 500) domainStoreKeyCache.clear();
        domainStoreKeyCache.set(clean, { storeKey, at: Date.now() });
    }
    return storeKey;
}

module.exports = {
    ensureDefaultAdmin,
    getAdminByEmail,
    updateAdminPassword,
    verifyPassword,
    hashPassword,
    isStoreEnabled,
    verifyStoreAccess,
    isKeyRevoked,
    getStatusCacheEpoch,
    invalidateStoreStatusCache,
    listUsersAndStores,
    formatStoreListRow,
    getStoreById,
    updateStoreStatus,
    updateStoreDetails,
    updateStoreInfo,
    deleteStore,
    saveStoreSetup,
    getDashboardStats,
    getPublicServerUrl,
    getCachedPublicServerUrl,
    setPublicServerUrl,
    updateAllStoresPublicServerUrl,
    canonicalDomain,
    canonicalDomainList,
    isHostRegisteredInDb,
    isShopifyDomainTakenByOtherStore,
    isSupabaseAvailable,
    normalizePlatform,
    getStoreKeyByDomain
};

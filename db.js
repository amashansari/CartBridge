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
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'amash@gmail.com').toLowerCase().trim();
const ADMIN_INITIAL_PASSWORD = process.env.ADMIN_INITIAL_PASSWORD || 'Amash@(#%(';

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
    revoked_keys: []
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

        const req = https.request(fullUrl, { method, headers, timeout: 8000 }, (res) => {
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
    d = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return d;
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
            active_config_key: cached.active_config_key || '',
            db_source_url: cached.db_source_url || ''
        };
    }

    if (keyHash && await isKeyRevoked(storeKey)) {
        const res = {
            allowed: false,
            code: 'STORE_KEY_REVOKED',
            message: 'This store key has been permanently disabled and cannot be used.'
        };
        setStatusCache(cacheKey, res);
        return res;
    }

    let result = { allowed: true, active_config_key: '', db_source_url: '' };
    let shouldCache = true;
    const hasSupabase = await isSupabaseAvailable();

    if (hasSupabase) {
        if (clean) {
            try {
                const { data } = await supabaseRequest(`stores?shopify_domain=eq.${encodeURIComponent(clean)}&select=status,source_url,details&limit=1`);
                if (data && data.length > 0) {
                    const row = data[0];
                    if (row.status !== 'enabled') {
                        result = {
                            allowed: false,
                            code: 'STORE_DISABLED',
                            message: 'This store has been suspended or disabled by the administrator. Please contact support.'
                        };
                    } else {
                        const rowDetails = (row.details && typeof row.details === 'object') ? row.details : {};
                        result = {
                            allowed: true,
                            active_config_key: rowDetails.active_config_key || '',
                            db_source_url: row.source_url || ''
                        };
                    }
                } else if (keyHash) {
                    result = {
                        allowed: false,
                        code: 'STORE_KEY_REVOKED',
                        message: 'This store has been deleted and its store key is permanently disabled.'
                    };
                }
            } catch (e) {
                shouldCache = false;
                console.error('[Database] verifyStoreAccess error:', e.message);
            }
        }
    } else if (clean) {
        const db = ensureLocalDb();
        const store = db.stores.find(s => canonicalDomain(s.shopify_domain) === clean);
        if (store && store.status !== 'enabled') {
            result = {
                allowed: false,
                code: 'STORE_DISABLED',
                message: 'This store has been suspended or disabled by the administrator. Please contact support.'
            };
        } else if (store) {
            const rowDetails = (store.details && typeof store.details === 'object') ? store.details : {};
            result = {
                allowed: true,
                active_config_key: rowDetails.active_config_key || '',
                db_source_url: store.source_url || ''
            };
        }
    }

    if (shouldCache) {
        setStatusCache(cacheKey, result);
    }
    return result;
}

async function isStoreEnabled(shopifyDomain, storeKey = '') {
    const access = await verifyStoreAccess(shopifyDomain, storeKey);
    return access.allowed;
}

function invalidateStoreStatusCache(shopifyDomain) {
    if (!shopifyDomain) {
        storeStatusCache.clear();
        return;
    }
    const clean = canonicalDomain(shopifyDomain);
    for (const key of storeStatusCache.keys()) {
        if (key === clean || key.startsWith(`${clean}::`)) {
            storeStatusCache.delete(key);
        }
    }
}

function formatStoreListRow(s, user = {}) {
    const rawDetails = (s.details && typeof s.details === 'object') ? s.details : {};
    const { active_config_key, ...details } = rawDetails;
    return {
        id: s.id,
        store_name: s.store_name,
        shopify_domain: s.shopify_domain,
        source_url: s.source_url,
        store_key: s.store_key,
        status: s.status,
        created_at: s.created_at,
        has_overrides: Boolean(active_config_key),
        details,
        missing_scopes: Array.isArray(details.missing_scopes) ? details.missing_scopes : [],
        webhook_status: details.webhook_status || null,
        token_error: details.token_error || null,
        user_name: user?.name || details.merchant_name || 'N/A',
        user_email: user?.email || details.merchant_email || 'N/A',
        user_phone: user?.phone || details.merchant_phone || ''
    };
}

async function listUsersAndStores({ search = '', status = 'all', page = 1, limit = 20 } = {}) {
    const offset = (Math.max(1, page) - 1) * limit;
    const cleanSearch = (search || '').toLowerCase().trim();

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
            const all = data || [];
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
    const hasSupabase = await isSupabaseAvailable();

    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`stores?id=eq.${storeId}`, {
                method: 'PATCH',
                body: { status: newStatus, updated_at: new Date().toISOString() }
            });
            if (data && data.length > 0) {
                affectedDomain = data[0].shopify_domain;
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
        saveLocalDb();
    }

    // Immediately bust in-memory cache so storefront rejects requests at once
    if (affectedDomain) {
        invalidateStoreStatusCache(affectedDomain);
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
async function updateStoreInfo(storeId, { store_name, source_url, user_name, user_email, user_phone, details = {} } = {}) {
    const existing = await getStoreById(storeId);
    if (!existing) {
        const err = new Error('Store not found');
        err.statusCode = 404;
        throw err;
    }

    const nextStoreName = store_name !== undefined && String(store_name).trim()
        ? String(store_name).trim()
        : existing.store_name;
    const nextSourceUrl = source_url !== undefined && String(source_url).trim()
        ? String(source_url).trim()
        : existing.source_url;

    const mergedDetails = {
        ...((existing.details && typeof existing.details === 'object') ? existing.details : {}),
        ...details
    };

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

        const { data } = await supabaseRequest(`stores?id=eq.${encodeURIComponent(storeId)}`, {
            method: 'PATCH',
            body: {
                user_id: nextUserId,
                store_name: nextStoreName,
                source_url: nextSourceUrl,
                details: mergedDetails,
                updated_at: new Date().toISOString()
            }
        });
        invalidateStoreStatusCache(existing.shopify_domain);
        const updatedRow = (data && data[0]) || {
            ...existing,
            user_id: nextUserId,
            store_name: nextStoreName,
            source_url: nextSourceUrl,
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
        store.store_name = nextStoreName;
        store.source_url = nextSourceUrl;
        store.details = mergedDetails;
        store.updated_at = new Date().toISOString();
        saveLocalDb();
    }
    invalidateStoreStatusCache(existing.shopify_domain);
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
    invalidateStoreStatusCache(cleanDomain);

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

async function saveStoreSetup({ store_name, shopify_domain, source_url, store_key, user_name, user_email, user_phone, details = {} }) {
    const cleanDomain = canonicalDomain(shopify_domain);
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

            // Upsert store by domain
            const { data: existingStore } = await supabaseRequest(`stores?shopify_domain=eq.${encodeURIComponent(cleanDomain)}&limit=1`);
            if (existingStore && existingStore.length > 0) {
                storeId = existingStore[0].id;
                await supabaseRequest(`stores?id=eq.${storeId}`, {
                    method: 'PATCH',
                    body: {
                        store_name,
                        source_url,
                        store_key,
                        details,
                        updated_at: new Date().toISOString()
                    }
                });
            } else {
                await supabaseRequest('stores', {
                    method: 'POST',
                    body: {
                        id: storeId,
                        user_id: userId,
                        store_name,
                        shopify_domain: cleanDomain,
                        source_url,
                        store_key,
                        status: 'enabled',
                        details
                    }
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
            store.store_name = store_name;
            store.source_url = source_url;
            store.store_key = store_key;
            store.details = details;
            store.updated_at = new Date().toISOString();
            storeId = store.id;
        } else {
            store = {
                id: storeId,
                user_id: userId,
                store_name,
                shopify_domain: cleanDomain,
                source_url,
                store_key,
                status: 'enabled',
                details,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
            };
            db.stores.push(store);
        }
        saveLocalDb();
    }

    invalidateStoreStatusCache(cleanDomain);

    return { store_id: storeId, domain: cleanDomain, status: 'enabled' };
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

module.exports = {
    ensureDefaultAdmin,
    getAdminByEmail,
    updateAdminPassword,
    verifyPassword,
    hashPassword,
    isStoreEnabled,
    verifyStoreAccess,
    isKeyRevoked,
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
    canonicalDomain,
    isSupabaseAvailable
};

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

// Environment configurations
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'amash@gmail.com').toLowerCase().trim();
const ADMIN_INITIAL_PASSWORD = process.env.ADMIN_INITIAL_PASSWORD || 'Amash@(#%(';

// Local fallback database file
const DATA_DIR = path.join(__dirname, 'data');
const LOCAL_DB_PATH = path.join(DATA_DIR, 'local_db.json');

// In-memory cache for store enabled/disabled status: domain -> { enabled: boolean, checkedAt: timestamp }
const STATUS_CACHE_TTL_MS = 60 * 1000; // 60 seconds
const storeStatusCache = new Map();

// Local DB in-memory cache
let localDbState = null;

function ensureLocalDb() {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(LOCAL_DB_PATH)) {
        const initial = {
            admins: [],
            users: [],
            stores: [],
            audit_logs: []
        };
        fs.writeFileSync(LOCAL_DB_PATH, JSON.stringify(initial, null, 2), 'utf8');
        localDbState = initial;
    } else if (!localDbState) {
        try {
            localDbState = JSON.parse(fs.readFileSync(LOCAL_DB_PATH, 'utf8'));
        } catch (e) {
            localDbState = { admins: [], users: [], stores: [], audit_logs: [] };
        }
    }
    return localDbState;
}

function saveLocalDb() {
    if (!localDbState) return;
    try {
        fs.writeFileSync(LOCAL_DB_PATH, JSON.stringify(localDbState, null, 2), 'utf8');
    } catch (e) {
        console.error('[LocalDB] Failed to persist state:', e.message);
    }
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
 * Audit Logging
 */
async function logAudit({ admin_id, admin_email, action, target_type, target_id, details, ip_address }) {
    const logItem = {
        id: crypto.randomUUID(),
        admin_id: admin_id || null,
        admin_email: admin_email || 'system',
        action: String(action),
        target_type: String(target_type),
        target_id: target_id ? String(target_id) : null,
        details: details || {},
        ip_address: ip_address || null,
        created_at: new Date().toISOString()
    };

    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        try {
            await supabaseRequest('audit_logs', { method: 'POST', body: logItem });
            return logItem;
        } catch (e) {
            console.error('[Database] logAudit Supabase error:', e.message);
        }
    }

    const db = ensureLocalDb();
    db.audit_logs.unshift(logItem);
    if (db.audit_logs.length > 500) db.audit_logs.pop(); // keep recent 500
    saveLocalDb();
    return logItem;
}

async function listAuditLogs(limit = 50) {
    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`audit_logs?order=created_at.desc&limit=${limit}`);
            return data || [];
        } catch (e) {
            console.error('[Database] listAuditLogs Supabase error:', e.message);
        }
    }

    const db = ensureLocalDb();
    return (db.audit_logs || []).slice(0, limit);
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

async function isStoreEnabled(shopifyDomain) {
    const clean = canonicalDomain(shopifyDomain);
    if (!clean) return true; // If domain is unknown, default permit or let store_key handle it

    // Check fast in-memory cache
    const cached = storeStatusCache.get(clean);
    if (cached && (Date.now() - cached.checkedAt < STATUS_CACHE_TTL_MS)) {
        return cached.enabled;
    }

    let enabled = true;
    const hasSupabase = await isSupabaseAvailable();
    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`stores?shopify_domain=eq.${encodeURIComponent(clean)}&select=status&limit=1`);
            if (data && data.length > 0) {
                enabled = data[0].status === 'enabled';
            }
        } catch (e) {
            // On DB error, don't break existing stores, use fallback
            console.error('[Database] isStoreEnabled error:', e.message);
        }
    } else {
        const db = ensureLocalDb();
        const store = db.stores.find(s => canonicalDomain(s.shopify_domain) === clean);
        if (store) {
            enabled = store.status === 'enabled';
        }
    }

    storeStatusCache.set(clean, { enabled, checkedAt: Date.now() });
    return enabled;
}

function invalidateStoreStatusCache(shopifyDomain) {
    if (!shopifyDomain) {
        storeStatusCache.clear();
    } else {
        storeStatusCache.delete(canonicalDomain(shopifyDomain));
    }
}

async function listUsersAndStores({ search = '', status = 'all', page = 1, limit = 20 }) {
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
                stores: paginated.map(s => ({
                    id: s.id,
                    store_name: s.store_name,
                    shopify_domain: s.shopify_domain,
                    source_url: s.source_url,
                    store_key: s.store_key,
                    status: s.status,
                    created_at: s.created_at,
                    details: s.details,
                    user_name: s.user?.name || s.details?.merchant_name || 'N/A',
                    user_email: s.user?.email || s.details?.merchant_email || 'N/A',
                    user_phone: s.user?.phone || 'N/A'
                }))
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
        stores: paginated.map(s => {
            const user = db.users.find(u => u.id === s.user_id) || {};
            return {
                id: s.id,
                store_name: s.store_name,
                shopify_domain: s.shopify_domain,
                source_url: s.source_url,
                store_key: s.store_key,
                status: s.status,
                created_at: s.created_at,
                details: s.details,
                user_name: user.name || s.details?.merchant_name || 'N/A',
                user_email: user.email || s.details?.merchant_email || 'N/A',
                user_phone: user.phone || 'N/A'
            };
        })
    };
}

async function updateStoreStatus(storeId, newStatus, adminInfo, reason = '') {
    if (!['enabled', 'disabled'].includes(newStatus)) {
        throw new Error('Invalid status. Must be "enabled" or "disabled"');
    }

    let affectedDomain = null;
    let storeName = '';
    const hasSupabase = await isSupabaseAvailable();

    if (hasSupabase) {
        try {
            const { data } = await supabaseRequest(`stores?id=eq.${storeId}`, {
                method: 'PATCH',
                body: { status: newStatus, updated_at: new Date().toISOString() }
            });
            if (data && data.length > 0) {
                affectedDomain = data[0].shopify_domain;
                storeName = data[0].store_name;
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
        storeName = store.store_name;
        saveLocalDb();
    }

    // Immediately bust in-memory cache so storefront rejects requests at once
    if (affectedDomain) {
        invalidateStoreStatusCache(affectedDomain);
    }

    // Log the sensitive action
    await logAudit({
        admin_id: adminInfo?.id,
        admin_email: adminInfo?.email,
        action: newStatus === 'enabled' ? 'STORE_ENABLE' : 'STORE_DISABLE',
        target_type: 'store',
        target_id: storeId,
        details: { store_name: storeName, shopify_domain: affectedDomain, reason },
        ip_address: adminInfo?.ip
    });

    return { store_id: storeId, status: newStatus, domain: affectedDomain };
}

async function saveStoreSetup({ store_name, shopify_domain, source_url, store_key, user_name, user_email, user_phone, details = {}, adminInfo = {} }) {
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

    await logAudit({
        admin_id: adminInfo?.id,
        admin_email: adminInfo?.email,
        action: 'STORE_SETUP',
        target_type: 'store',
        target_id: storeId,
        details: { store_name, shopify_domain: cleanDomain, source_url },
        ip_address: adminInfo?.ip
    });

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
    invalidateStoreStatusCache,
    listUsersAndStores,
    updateStoreStatus,
    saveStoreSetup,
    getDashboardStats,
    logAudit,
    listAuditLogs,
    canonicalDomain,
    isSupabaseAvailable
};

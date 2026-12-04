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
const { dynamicApiRequest, discoverStorePublicConfig } = require('./client');
const { getHomePageData, getBanners, normalizeProduct, normalizeSort } = require('./home');
const { getProductDetail } = require('./product');
const { getProductsByCategory } = require('./category_products');
const { searchProducts } = require('./search');
const {
    HttpError,
    decodeStoreKey,
    resolveMerchantConfig,
    applyMerchantAccessOverrides,
    extractRawSessionToken,
    normalizeUrl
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
    handleShopifyOrderWebhook,
    inspectShopifyAccessScopes,
    verifyMerchantSetupAndGenerateKey,
    verifyAndPrepareStoreEdit,
    removeShopifyWebhooksBestEffort
} = require('./shopify_bridge');
const { renderSetupPage } = require('./setup_ui');
const db = require('./db');
const auth = require('./auth');
const { renderAdminLoginPage, renderAdminDashboardPage } = require('./admin_ui');

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Store-URL, X-CB-Session, X-CB-Store-Key, X-Shopify-Domain'
};

const SECURITY_HEADERS = {
    ...CORS_HEADERS,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "default-src 'self' 'unsafe-inline' https:; img-src * data: blob:; connect-src *;"
};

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
    if (process.env.NODE_ENV === 'test') return; // Bypass during automated unit/load benchmark testing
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

function sendJson(res, statusCode, data) {
    const jsonStr = JSON.stringify(data, null, 2);
    res.writeHead(statusCode, {
        ...SECURITY_HEADERS,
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
 * Resolves merchant config from query, store_key, body, or headers and enforces active & non-revoked access.
 */
async function resolveActiveMerchant(req, query, body = {}) {
    let merchant = resolveMerchantConfig({ query, headers: req.headers, body });
    const targetDomain = merchant.shopify_store || query.shop || req.headers['x-shopify-domain'] || req.headers['x-shopify-shop-domain'] || '';
    if (targetDomain || merchant.store_key) {
        const access = await db.verifyStoreAccess(targetDomain, merchant.store_key);
        if (!access.allowed) {
            throw new HttpError(403, access.message || 'This store has been suspended or disabled by the administrator.', { code: access.code || 'STORE_DISABLED' });
        }
        merchant = applyMerchantAccessOverrides(merchant, access);
    }
    return merchant;
}

/**
 * Resolves source store URL from query, store_key, body, header, or default.
 * Enforces store active/disabled status and key revocation.
 */
async function resolveStoreUrl(req, query, body = {}) {
    const merchant = await resolveActiveMerchant(req, query, body);
    return merchant.source_url;
}

/**
 * Resolves both merchant config (for Shopify Draft Orders) and shopper session context.
 * Enforces store active/disabled status and key revocation.
 */
async function resolveShopperAndMerchant(req, query, body = {}) {
    const merchant = await resolveActiveMerchant(req, query, body);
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
    if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        return res.end();
    }

    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname.replace(/\/$/, '') || '/';
    const query = parsedUrl.query;

    // Static browser probes (no-op)
    if (pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
    }
    if (pathname === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('User-agent: *\nDisallow: /admin\n');
    }
    if (pathname === '/cb-storefront.js' && req.method === 'GET') {
        try {
            const sdkPath = path.join(__dirname, 'storefront_direct.js');
            const sdkBody = fs.readFileSync(sdkPath, 'utf8');
            res.writeHead(200, {
                ...SECURITY_HEADERS,
                'Content-Type': 'application/javascript; charset=utf-8',
                'Cache-Control': 'public, max-age=300',
                'Content-Length': Buffer.byteLength(sdkBody)
            });
            return res.end(sdkBody);
        } catch (err) {
            return sendJson(res, 500, { status: 'error', message: 'Failed to load storefront direct client' });
        }
    }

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

        // Resolve storeUrl only for storefront catalog/product routes
        let storeUrl = '';
        const isStorefrontRoute = pathname.startsWith('/api/') &&
                                  !pathname.startsWith('/api/admin');
        if (isStorefrontRoute) {
            storeUrl = await resolveStoreUrl(req, query, body);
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

            const proto = req.headers['x-forwarded-proto'] || 'https';
            const host = req.headers.host || '';
            const defaultBase = host ? `${proto}://${host}` : '';

            const prepared = await verifyAndPrepareStoreEdit({
                existingStore: existing,
                store_name: body.store_name,
                source_url: body.source_url,
                shopify_token: body.shopify_token,
                webhook_secret: body.webhook_secret,
                callback_base_url: body.callback_base_url !== undefined ? body.callback_base_url : defaultBase
            });

            const updated = await db.updateStoreInfo(storeId, {
                store_name: prepared.store_name,
                source_url: prepared.source_url,
                user_name: body.user_name,
                user_email: body.user_email,
                user_phone: body.user_phone,
                details: {
                    ...prepared.detailsPatch,
                    ...(body.user_name ? { merchant_name: String(body.user_name).trim() } : {}),
                    ...(body.user_email ? { merchant_email: String(body.user_email).trim() } : {}),
                    ...(body.user_phone !== undefined ? { merchant_phone: String(body.user_phone).trim() } : {})
                }
            });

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
            await removeShopifyWebhooksBestEffort(existing.store_key, existing.details?.active_config_key || '');
            const result = await db.deleteStore(storeId);
            return sendJson(res, 200, { status: 'success', data: result });
        }

        // Admin API: Live Check Shopify Scopes for a Store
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
            try {
                const effectiveKey = store.details?.active_config_key || store.store_key;
                const config = decodeStoreKey(effectiveKey);
                const scopeInfo = await inspectShopifyAccessScopes(config.shopify_store, config.shopify_token);
                await db.updateStoreDetails(storeId, {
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

            const proto = req.headers['x-forwarded-proto'] || 'https';
            const host = req.headers.host || '';
            const defaultBase = host ? `${proto}://${host}` : '';
            const result = await verifyMerchantSetupAndGenerateKey({
                source_url: body.source_url,
                shopify_store: body.shopify_store,
                shopify_token: body.shopify_token,
                webhook_secret: body.webhook_secret || '',
                callback_base_url: body.callback_base_url || defaultBase
            });

            // Automatically persist connected store and merchant user in database
            await db.saveStoreSetup({
                store_name: body.store_name || result.shopify_shop_name || 'Shopify Store',
                shopify_domain: result.shopify_domain || body.shopify_store,
                source_url: body.source_url,
                store_key: result.store_key,
                user_name: body.user_name || body.store_name || 'Store Owner',
                user_email: body.user_email || '',
                user_phone: body.user_phone || null,
                details: {
                    currency: result.shopify_currency,
                    categories_found: result.categories_found,
                    webhook_status: result.webhook_status,
                    granted_scopes: result.granted_scopes,
                    ready_for_checkout: result.ready_for_checkout,
                    missing_scopes: result.missing_scopes,
                    token_error: null,
                    scopes_checked_at: new Date().toISOString()
                }
            });

            return sendJson(res, 200, { status: 'success', data: result });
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
        // CATALOG READ ROUTES (Unchanged behavior)
        // ============================================================
        if (pathname === '/api/products' && req.method === 'GET') {
            if (query.category) {
                const result = await getProductsByCategory(storeUrl, query.category, query);
                return sendJson(res, 200, { status: 'success', data: result });
            }
            if (query.q || query.query) {
                const result = await searchProducts(storeUrl, query.q || query.query, query);
                return sendJson(res, 200, { status: 'success', data: result });
            }

            const page = Math.max(1, parseInt(query.page, 10) || 1);
            const limit = Math.min(100, Math.max(1, parseInt(query.limit || query.per_page, 10) || 20));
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

            const response = await dynamicApiRequest(storeUrl, 'category-products', payload, true);
            if (response.status >= 400 || response.data?.status === false || response.error) {
                const upstreamMsg = response.data?.message || response.error || 'Failed to fetch catalog from source store';
                const errorStatus = response.error ? 502 : (response.status >= 500 ? 502 : (response.status || 502));
                throw new HttpError(errorStatus, upstreamMsg);
            }
            const rawList = response.data?.data || [];
            const products = rawList.map(normalizeProduct);
            const total = response.data?.in_stock_count ?? response.data?.total_product ?? products.length;

            return sendJson(res, 200, {
                status: 'success',
                data: {
                    store_url: storeUrl,
                    pagination: { page, limit, total_in_stock: total, has_more: page * limit < total },
                    products
                }
            });
        }

        if (pathname === '/api/search' && req.method === 'GET') {
            const searchTerm = query.q || query.query || query.search || '';
            const result = await searchProducts(storeUrl, searchTerm, query);
            return sendJson(res, 200, { status: 'success', data: result });
        }

        const categoryMatch = pathname.match(/^\/api\/categor(?:y|ies)\/([^\/]+)\/products$/);
        if (categoryMatch && req.method === 'GET') {
            const identifier = decodeURIComponent(categoryMatch[1]);
            const result = await getProductsByCategory(storeUrl, identifier, query);
            return sendJson(res, 200, { status: 'success', data: result });
        }

        if (pathname === '/api/product' && req.method === 'GET') {
            const target = query.url || query.slug;
            if (!target) {
                throw new HttpError(400, 'Missing parameter: ?url=<full_product_url> or ?slug=<slug>');
            }
            const overrideStore = query.store ? normalizeUrl(query.store) : (String(target).startsWith('http') ? null : storeUrl);
            const product = await getProductDetail(target, overrideStore);
            return sendJson(res, 200, { status: 'success', data: product });
        }

        if (pathname.startsWith('/api/product/') && req.method === 'GET') {
            const pathSlug = decodeURIComponent(pathname.replace('/api/product/', ''));
            const product = await getProductDetail(pathSlug, storeUrl);
            return sendJson(res, 200, { status: 'success', data: product });
        }

        if (pathname === '/api/storefront/bootstrap' && req.method === 'GET') {
            const publicConfig = await discoverStorePublicConfig(storeUrl);
            const originBase = publicConfig.store_url;
            const bootstrapPayload = assertPublicBootstrapSafe({
                store_url: originBase,
                aes_key: publicConfig.aes_key,
                cdn: publicConfig.cdn,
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
            });

            return sendJson(res, 200, { status: 'success', data: bootstrapPayload });
        }

        if (pathname === '/api/home' && req.method === 'GET') {
            const homeData = await getHomePageData(storeUrl);
            return sendJson(res, 200, { status: 'success', data: homeData });
        }

        if (pathname === '/api/home/banners' && req.method === 'GET') {
            const banners = await getBanners(storeUrl);
            return sendJson(res, 200, { status: 'success', total: banners.length, data: banners });
        }

        if (pathname === '/api/categories' && req.method === 'GET') {
            const categories = await getCategories(storeUrl);
            return sendJson(res, 200, { status: 'success', total: categories.length, data: categories });
        }

        if (pathname === '/api/categories/tree' && req.method === 'GET') {
            const tree = await getCategoryTree(storeUrl);
            return sendJson(res, 200, { status: 'success', total: tree.length, data: tree });
        }

        // ============================================================
        // SHOPPER AUTH ROUTES (OTP Login)
        // ============================================================
        if (pathname === '/api/auth/send-otp' && req.method === 'POST') {
            checkRateLimit(`otp_send_${getClientIp(req)}_${body.mobile_no || ''}`, 5, 60000);
            const { session } = await resolveShopperAndMerchant(req, query, body);
            const result = await sendOtp(session, { mobile_no: body.mobile_no, resend: body.resend });
            return sendJson(res, 200, { status: 'success', data: result });
        }

        if (pathname === '/api/auth/verify-otp' && req.method === 'POST') {
            checkRateLimit(`otp_verify_${getClientIp(req)}_${body.mobile_no || ''}`, 10, 60000);
            const { session } = await resolveShopperAndMerchant(req, query, body);
            const result = await verifyOtp(session, { mobile_no: body.mobile_no, otp: body.otp });
            return sendJson(res, 200, {
                status: 'success',
                data: {
                    user: result.user,
                    session_token: result.session_token,
                    message: result.message
                }
            });
        }

        if (pathname === '/api/auth/me' && req.method === 'GET') {
            const { session } = await resolveShopperAndMerchant(req, query, body);
            if (!session.isAuthenticated) {
                return sendJson(res, 200, { status: 'success', data: { authenticated: false, user: null, address: null } });
            }
            const profile = await getSavedAddress(session);
            return sendJson(res, 200, {
                status: 'success',
                data: {
                    authenticated: true,
                    user: profile.session?.user || session.user,
                    address: profile.address,
                    session_token: profile.session_token
                }
            });
        }

        if (pathname === '/api/geo/pincode' && req.method === 'GET') {
            const cleanPin = String(query.pincode || query.pin || '').replace(/\D/g, '');
            if (!/^\d{6}$/.test(cleanPin)) {
                throw new HttpError(400, 'Please enter a valid 6-digit pincode.');
            }
            const { session } = await resolveShopperAndMerchant(req, query, body);
            const geo = await lookupPincode(storeUrl, cleanPin, session);
            return sendJson(res, 200, {
                status: 'success',
                data: geo || { city: '', state: '' }
            });
        }

        // ============================================================
        // LIVE CART ROUTES
        // ============================================================
        if (pathname === '/api/cart' && req.method === 'GET') {
            const { session } = await resolveShopperAndMerchant(req, query, body);
            const result = await getCart(session);
            return sendJson(res, 200, {
                status: 'success',
                data: {
                    ...result.cart,
                    authenticated: result.session.isAuthenticated,
                    session_token: result.session_token
                }
            });
        }

        if (pathname === '/api/cart/add' && req.method === 'POST') {
            const { session } = await resolveShopperAndMerchant(req, query, body);
            const result = await addToCart(session, {
                product_id: body.product_id,
                slug: body.slug,
                size_id: body.size_id,
                size_name: body.size_name || body.size,
                qty: body.qty || body.quantity || 1,
                color: body.color || 0
            });
            return sendJson(res, 200, {
                status: 'success',
                message: result.message,
                data: {
                    ...result.cart,
                    session_token: result.session_token
                }
            });
        }

        if (pathname === '/api/cart/update' && req.method === 'POST') {
            const { session } = await resolveShopperAndMerchant(req, query, body);
            const cartId = body.cart_id || body.id;
            const quantity = body.qty || body.quantity || 1;
            const result = await updateCartQty(session, { cart_id: cartId, qty: quantity });
            return sendJson(res, 200, {
                status: 'success',
                message: result.message,
                data: {
                    ...result.cart,
                    session_token: result.session_token
                }
            });
        }

        if (pathname === '/api/cart/remove' && req.method === 'POST') {
            const { session } = await resolveShopperAndMerchant(req, query, body);
            const cartId = body.cart_id || body.id || body.add_to_cart_id;
            const result = await removeCartItem(session, { cart_id: cartId });
            return sendJson(res, 200, {
                status: 'success',
                message: result.message,
                data: {
                    ...result.cart,
                    session_token: result.session_token
                }
            });
        }

        // ============================================================
        // PAST ORDERS ROUTES
        // ============================================================
        if (pathname === '/api/orders' && req.method === 'GET') {
            const { session } = await resolveShopperAndMerchant(req, query, body);
            const result = await getPastOrders(session, {
                page: query.page,
                orderBy: query.orderBy || 'desc'
            });
            return sendJson(res, 200, { status: 'success', data: result });
        }

        if (pathname === '/api/orders/cancel' && req.method === 'POST') {
            const { session } = await resolveShopperAndMerchant(req, query, body);
            const result = await cancelOrder(session, { order_id: body.order_id });
            return sendJson(res, 200, { status: 'success', data: result });
        }

        // ============================================================
        // CHECKOUT & ORDER PLACEMENT ROUTES
        // ============================================================
        if (pathname === '/api/checkout/shopify-draft' && req.method === 'POST') {
            const { merchant, session } = await resolveShopperAndMerchant(req, query, body);
            const draft = await createShopifyDraftCheckout(merchant, session, {
                payment_mode: body.payment_mode || 'cod',
                shipping_address: body.shipping_address || null
            });
            return sendJson(res, 200, { status: 'success', data: draft });
        }

        if (pathname === '/api/checkout/order' && req.method === 'POST') {
            const { session } = await resolveShopperAndMerchant(req, query, body);
            const placed = await placeSourceOrder(session, {
                shippingAddress: body.shipping_address || body,
                paymentMode: body.payment_mode || 'cod',
                expectedItems: body.expected_items || [],
                coupon: body.coupon || {}
            });
            return sendJson(res, 200, {
                status: 'success',
                data: {
                    message: placed.message,
                    payment_mode: placed.payment_mode,
                    order: placed.source_response,
                    session_token: placed.session_token
                }
            });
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
        if (statusCode >= 500 && statusCode !== 501) {
            console.error(`[SERVER ERROR] ${req.method} ${pathname}:`, err);
        } else {
            const detailStr = err.details ? ` ${JSON.stringify(err.details)}` : '';
            console.warn(`[CLIENT NOTICE ${statusCode}] ${req.method} ${pathname}: ${err.message}${detailStr}`);
        }

        // Sanitize internal error messages in production to prevent information disclosure
        const clientMessage = (statusCode === 500)
            ? 'Internal Server Error'
            : (err.message || 'Internal Server Error');

        sendJson(res, statusCode, {
            status: 'error',
            message: clientMessage,
            ...(err.details ? { details: err.details } : {})
        });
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

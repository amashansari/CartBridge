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
const { dynamicApiRequest } = require('./client');
const { getHomePageData, getBanners, normalizeProduct, normalizeSort } = require('./home');
const { getProductDetail } = require('./product');
const { getProductsByCategory } = require('./category_products');
const { searchProducts } = require('./search');
const {
    HttpError,
    resolveMerchantConfig,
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
    verifyMerchantSetupAndGenerateKey
} = require('./shopify_bridge');
const { renderSetupPage } = require('./setup_ui');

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

function parseJsonBuffer(rawBuf) {
    const str = rawBuf.toString('utf8').trim();
    if (!str) return {};
    try {
        return JSON.parse(str);
    } catch {
        throw new HttpError(400, 'Invalid JSON payload');
    }
}

/**
 * Resolves source store URL from query, store_key, body, header, or default.
 */
function resolveStoreUrl(req, query, body = {}) {
    const merchant = resolveMerchantConfig({ query, headers: req.headers, body });
    return merchant.source_url;
}

/**
 * Resolves both merchant config (for Shopify Draft Orders) and shopper session context.
 */
function resolveShopperAndMerchant(req, query, body = {}) {
    const merchant = resolveMerchantConfig({ query, headers: req.headers, body });
    const rawSession = extractRawSessionToken(req, body, query);
    const session = buildSessionContext({
        sessionToken: rawSession,
        storeUrl: merchant.source_url
    });
    return { merchant, session };
}

const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        return res.end();
    }

    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname.replace(/\/$/, '') || '/';
    const query = parsedUrl.query;

    try {
        // ------------------------------------------------------------
        // Shopify Orders Webhook (MUST verify raw body bytes before JSON parse)
        // ------------------------------------------------------------
        if (pathname === '/api/webhooks/shopify/orders-create' && req.method === 'POST') {
            const rawBody = await readRawBody(req);
            const result = await handleShopifyOrderWebhook(rawBody, req.headers, query);
            return sendJson(res, 200, { status: 'success', data: result });
        }

        const rawBody = req.method === 'POST' ? await readRawBody(req) : Buffer.alloc(0);
        const body = req.method === 'POST' ? parseJsonBuffer(rawBody) : {};
        const storeUrl = resolveStoreUrl(req, query, body);

        console.log(`[${new Date().toISOString()}] ${req.method} ${pathname} (Store: ${storeUrl})`);

        // Health Check
        if (pathname === '/health' && req.method === 'GET') {
            return sendJson(res, 200, { status: 'healthy', uptime: process.uptime() });
        }

        // Merchant Onboarding UI
        if (pathname === '/setup' && req.method === 'GET') {
            const proto = req.headers['x-forwarded-proto'] || 'https';
            const host = req.headers.host || '';
            const callbackBase = host ? `${proto}://${host}` : '';
            return sendHtml(res, 200, renderSetupPage(callbackBase));
        }

        if (pathname === '/api/setup/store-key' && req.method === 'POST') {
            checkRateLimit(`setup_${getClientIp(req)}`, 15, 60000);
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
            return sendJson(res, 200, { status: 'success', data: result });
        }

        // Welcome / Endpoint Directory
        if (pathname === '/' && req.method === 'GET') {
            return sendJson(res, 200, {
                status: 'success',
                message: 'CartBridge Multi-Brand Catalog, Login & Order Gateway is running!',
                endpoints: [
                    { method: 'GET', path: '/setup', description: 'Stateless multi-store merchant setup & store_key generator' },
                    { method: 'GET', path: '/api/products?url=<store_url>&page=1&limit=20', description: 'Live catalog products' },
                    { method: 'GET', path: '/api/categories?url=<store_url>', description: 'Live categories' },
                    { method: 'GET', path: '/api/categories/:slugOrId/products?url=<store_url>', description: 'Category products' },
                    { method: 'GET', path: '/api/search?url=<store_url>&q=<keyword>', description: 'Catalog search' },
                    { method: 'GET', path: '/api/product?url=<slug_or_url>', description: 'Full product details & sizes' },
                    { method: 'GET', path: '/api/home?url=<store_url>', description: 'Homepage banners & trending' },
                    { method: 'POST', path: '/api/auth/send-otp', description: 'Send 4-digit OTP to shopper mobile number' },
                    { method: 'POST', path: '/api/auth/verify-otp', description: 'Verify OTP and return stateless cb_session' },
                    { method: 'GET', path: '/api/auth/me', description: 'Current shopper profile & saved shipping address' },
                    { method: 'GET', path: '/api/geo/pincode?pincode=400050', description: 'Resolve city & state from 6-digit Indian pincode' },
                    { method: 'GET', path: '/api/cart', description: 'Fetch live cart items & payment flags' },
                    { method: 'POST', path: '/api/cart/add', description: 'Add item/size to live source cart' },
                    { method: 'POST', path: '/api/cart/update', description: 'Update item quantity in live source cart' },
                    { method: 'POST', path: '/api/cart/remove', description: 'Remove item from live source cart' },
                    { method: 'GET', path: '/api/orders', description: 'Fetch logged-in shopper past orders' },
                    { method: 'POST', path: '/api/orders/cancel', description: 'Cancel an eligible order' },
                    { method: 'POST', path: '/api/checkout/shopify-draft', description: 'Create zero-storage Shopify Draft Order (invoice_url)' },
                    { method: 'POST', path: '/api/checkout/order', description: 'Place source COD order directly (Phase 2 Prepaid hook ready)' },
                    { method: 'POST', path: '/api/webhooks/shopify/orders-create', description: 'Shopify orders/create webhook relay -> Source Store' }
                ]
            });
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
            const { session } = resolveShopperAndMerchant(req, query, body);
            const result = await sendOtp(session, { mobile_no: body.mobile_no, resend: body.resend });
            return sendJson(res, 200, { status: 'success', data: result });
        }

        if (pathname === '/api/auth/verify-otp' && req.method === 'POST') {
            checkRateLimit(`otp_verify_${getClientIp(req)}_${body.mobile_no || ''}`, 10, 60000);
            const { session } = resolveShopperAndMerchant(req, query, body);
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
            const { session } = resolveShopperAndMerchant(req, query, body);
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
            const { session } = resolveShopperAndMerchant(req, query, body);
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
            const { session } = resolveShopperAndMerchant(req, query, body);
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
            const { session } = resolveShopperAndMerchant(req, query, body);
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
            const { session } = resolveShopperAndMerchant(req, query, body);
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
            const { session } = resolveShopperAndMerchant(req, query, body);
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
            const { session } = resolveShopperAndMerchant(req, query, body);
            const result = await getPastOrders(session, {
                page: query.page,
                orderBy: query.orderBy || 'desc'
            });
            return sendJson(res, 200, { status: 'success', data: result });
        }

        if (pathname === '/api/orders/cancel' && req.method === 'POST') {
            const { session } = resolveShopperAndMerchant(req, query, body);
            const result = await cancelOrder(session, { order_id: body.order_id });
            return sendJson(res, 200, { status: 'success', data: result });
        }

        // ============================================================
        // CHECKOUT & ORDER PLACEMENT ROUTES
        // ============================================================
        if (pathname === '/api/checkout/shopify-draft' && req.method === 'POST') {
            const { merchant, session } = resolveShopperAndMerchant(req, query, body);
            const draft = await createShopifyDraftCheckout(merchant, session, {
                payment_mode: body.payment_mode || 'cod',
                shipping_address: body.shipping_address || null
            });
            return sendJson(res, 200, { status: 'success', data: draft });
        }

        if (pathname === '/api/checkout/order' && req.method === 'POST') {
            const { session } = resolveShopperAndMerchant(req, query, body);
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
            console.error('[SERVER ERROR]', err);
        } else {
            console.warn(`[CLIENT NOTICE ${statusCode}]:`, err.message);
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

server.listen(PORT, HOST, () => {
    console.log(`\n======================================================`);
    console.log(` CartBridge Multi-Brand Gateway running at http://${HOST}:${PORT}`);
    console.log(` Live Catalog + OTP Login + Cart + Shopify Order Relay`);
    console.log(`======================================================\n`);
});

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

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
    console.error('[UNHANDLED REJECTION]', reason);
});

process.on('uncaughtException', (err) => {
    console.error('[UNCAUGHT EXCEPTION]', err);
});

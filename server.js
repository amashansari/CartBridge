/**
 * CartBridge — Stateless Multi-Store Catalog & Checkout Gateway
 * Ready for Render deployment & zero-storage Shopify storefront integration.
 *
 * Option A Architecture:
 * - Zero local database / files (stateless AES-256-GCM `cb_key_v1_...` token)
 * - Zero products stored in Shopify (custom line-item Draft Orders -> `invoice_url`)
 * - Single Render deployment serves unlimited independent brands & Shopify stores
 */

const fs = require('fs');
const path = require('path');

// Load .env locally (zero dependencies); real env vars on Render take precedence.
function loadEnv() {
    const envPath = path.join(__dirname, '.env');
    if (fs.existsSync(envPath)) {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx > 0) {
                const key = trimmed.slice(0, eqIdx).trim();
                const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
                if (!process.env[key]) {
                    process.env[key] = val;
                }
            }
        }
    }
}
loadEnv();

const http = require('http');
const url = require('url');
const { dynamicApiRequest } = require('./client');
const { getCategories, getCategoryTree } = require('./categories');
const { getHomePageData, getBanners, normalizeProduct } = require('./home');
const { getProductDetail } = require('./product');
const { getProductsByCategory } = require('./category_products');
const { searchProducts } = require('./search');
const { createStoreKey, decodeStoreKey, isMasterKeyConfigured } = require('./store_key');
const { verifyMerchantSetup, createDraftOrderCheckout } = require('./shopify_checkout');
const { renderSetupHtml } = require('./setup_ui');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0'; // Essential for Render container binding

function sendJson(res, statusCode, data) {
    const jsonStr = JSON.stringify(data, null, 2);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(jsonStr),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Store-URL, X-Store-Key'
    });
    res.end(jsonStr);
}

function sendHtml(res, statusCode, html) {
    res.writeHead(statusCode, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html)
    });
    res.end(html);
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => {
            body += chunk;
            if (body.length > 1e6) {
                req.destroy();
                const err = new Error('Request body too large');
                err.statusCode = 413;
                reject(err);
            }
        });
        req.on('end', () => {
            if (!body) return resolve({});
            try {
                resolve(JSON.parse(body));
            } catch {
                const err = new Error('Invalid JSON body');
                err.statusCode = 400;
                reject(err);
            }
        });
        req.on('error', reject);
    });
}

function redactReqUrl(rawUrl) {
    return String(rawUrl || '').replace(/(store_key=)[^&]+/gi, '$1[REDACTED]');
}

/**
 * Resolves the source brand URL cleanly from:
 * 1) Encrypted `store_key` (?store_key= or X-Store-Key header) — decrypted in RAM
 * 2) Direct `?url=` / `?store=` query param or `X-Store-URL` header (read-only mode)
 * 3) Default fallback `https://shoegasm.in`
 */
function resolveReadContext(req, query) {
    const storeKey = query.store_key || req.headers['x-store-key'];
    if (storeKey) {
        const decoded = decodeStoreKey(storeKey);
        return {
            storeUrl: decoded.source_url,
            fromStoreKey: true
        };
    }

    const fallbackUrl = query.url
        || query.store
        || req.headers['x-store-url']
        || process.env.SOURCE_STORE_URL
        || 'https://shoegasm.in';

    return {
        storeUrl: fallbackUrl,
        fromStoreKey: false
    };
}

const server = http.createServer(async (req, res) => {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Store-URL, X-Store-Key'
        });
        return res.end();
    }

    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname.replace(/\/$/, '') || '/';
    const query = parsedUrl.query;

    try {
        // Health check for Render
        if (pathname === '/health' && req.method === 'GET') {
            return sendJson(res, 200, {
                status: 'healthy',
                architecture: 'stateless-multi-store',
                zero_storage: true,
                master_key_configured: isMasterKeyConfigured(),
                uptime: process.uptime()
            });
        }

        // Self-Service Onboarding UI (Merchant generates cb_key_v1_... here)
        if (pathname === '/setup' && req.method === 'GET') {
            return sendHtml(res, 200, renderSetupHtml({
                masterKeyConfigured: isMasterKeyConfigured()
            }));
        }

        // Merchant Onboarding Verification + Stateless Store Key Minting
        if (pathname === '/api/connect' && req.method === 'POST') {
            console.log(`[${new Date().toISOString()}] POST /api/connect`);
            const body = await readJsonBody(req);
            const setup = await verifyMerchantSetup({
                source_url: body.source_url,
                shopify_store: body.shopify_store,
                shopify_token: body.shopify_token
            });

            const storeKey = createStoreKey({
                source_url: setup.source_url,
                shopify_store: setup.shopify_store,
                shopify_token: setup.shopify_token
            });

            return sendJson(res, 200, {
                status: 'success',
                data: {
                    store_key: storeKey,
                    verified: setup.verified,
                    master_key_configured: isMasterKeyConfigured()
                }
            });
        }

        // Option A Live Checkout -> Shopify Draft Order Custom Line Items (Zero Products Stored)
        if (pathname === '/api/checkout' && req.method === 'POST') {
            console.log(`[${new Date().toISOString()}] POST /api/checkout`);
            const body = await readJsonBody(req);
            const storeKey = body.store_key || query.store_key || req.headers['x-store-key'];
            const credentials = decodeStoreKey(storeKey);
            const result = await createDraftOrderCheckout(credentials, body.items);

            return sendJson(res, 200, {
                status: 'success',
                data: result
            });
        }

        // Welcome / Documentation Index
        if (pathname === '/' && req.method === 'GET') {
            return sendJson(res, 200, {
                status: 'success',
                message: 'CartBridge Stateless Multi-Store Catalog & Checkout API is running!',
                setup_portal: '/setup',
                usage_tip: 'Merchants connect at /setup to receive a stateless store_key (`cb_key_v1_...`), or pass ?url=<brand_store_url> for read-only catalog access.',
                endpoints: [
                    {
                        method: 'GET',
                        path: '/setup',
                        description: 'Merchant onboarding portal to verify credentials & generate encrypted cb_key_v1_...'
                    },
                    {
                        method: 'POST',
                        path: '/api/connect',
                        body: '{ source_url, shopify_store, shopify_token }',
                        description: 'Verify Shopify write_draft_orders scope & source catalog, returns stateless store_key'
                    },
                    {
                        method: 'POST',
                        path: '/api/checkout',
                        body: '{ store_key, items: [{ slug, size, quantity }] }',
                        description: 'Re-verifies live pricing/stock & creates Shopify Draft Order returning invoice_url'
                    },
                    {
                        method: 'GET',
                        path: '/api/products?store_key=<cb_key>&page=1&limit=20',
                        params: 'store_key or url, page, limit, sort, minPrice, maxPrice, category',
                        description: 'Fetch paginated live catalog products on demand'
                    },
                    {
                        method: 'GET',
                        path: '/api/categories?store_key=<cb_key>',
                        description: 'Fetch all product categories for any store'
                    },
                    {
                        method: 'GET',
                        path: '/api/home?store_key=<cb_key>',
                        description: 'Fetch full homepage (banners, top categories, trending products)'
                    },
                    {
                        method: 'GET',
                        path: '/api/search?store_key=<cb_key>&q=<keyword>',
                        params: 'q, page, limit, sort, minPrice, maxPrice',
                        description: 'Search live catalog by keyword'
                    },
                    {
                        method: 'GET',
                        path: '/api/categories/:slugOrId/products?store_key=<cb_key>',
                        params: 'page, limit, sort, minPrice, maxPrice, search',
                        description: 'Fetch products inside a category by slug or numeric ID'
                    },
                    {
                        method: 'GET',
                        path: '/api/product/:slug?store_key=<cb_key>',
                        description: 'Fetch complete product details with variants and full CDN gallery'
                    }
                ]
            });
        }

        const { storeUrl, fromStoreKey } = resolveReadContext(req, query);
        console.log(`[${new Date().toISOString()}] ${req.method} ${redactReqUrl(req.url)} (Store: ${storeUrl}${fromStoreKey ? ' via store_key' : ''})`);

        // 0. Paginated All Products (supports optional ?category=... or ?q=...)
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
            const sort = query.sort || query.orderby || 'new';

            const payload = { page, per_page: limit, orderby: sort, with_count: 1 };
            if (query.minPrice !== undefined && query.minPrice !== '') payload.min_price = Number(query.minPrice);
            if (query.maxPrice !== undefined && query.maxPrice !== '') payload.max_price = Number(query.maxPrice);

            const response = await dynamicApiRequest(storeUrl, 'category-products', payload, true);
            const rawList = response.data?.data || [];
            const products = rawList.map(normalizeProduct);
            const total = response.data?.in_stock_count ?? response.data?.total_product ?? products.length;

            return sendJson(res, 200, {
                status: 'success',
                data: {
                    store_url: storeUrl,
                    pagination: {
                        page,
                        limit,
                        total_in_stock: total,
                        has_more: page * limit < total
                    },
                    products
                }
            });
        }

        // 1. Search Endpoint
        if (pathname === '/api/search' && req.method === 'GET') {
            const searchTerm = query.q || query.query || query.search || '';
            const result = await searchProducts(storeUrl, searchTerm, query);
            return sendJson(res, 200, { status: 'success', data: result });
        }

        // 2. Products by Category Endpoint
        const categoryMatch = pathname.match(/^\/api\/categor(?:y|ies)\/([^\/]+)\/products$/);
        if (categoryMatch && req.method === 'GET') {
            const identifier = decodeURIComponent(categoryMatch[1]);
            const result = await getProductsByCategory(storeUrl, identifier, query);
            return sendJson(res, 200, { status: 'success', data: result });
        }

        // 3. Product Detail Endpoint (supports ?url=<full_product_url> or ?slug=...)
        if (pathname === '/api/product' && req.method === 'GET') {
            const target = query.url || query.slug;
            if (!target) {
                return sendJson(res, 400, {
                    status: 'error',
                    message: 'Missing parameter: ?url=<full_product_url> or ?slug=<slug>'
                });
            }
            const explicitStore = query.store || (fromStoreKey ? storeUrl : null);
            const product = await getProductDetail(target, explicitStore);
            return sendJson(res, 200, { status: 'success', data: product });
        }

        if (pathname.startsWith('/api/product/') && req.method === 'GET') {
            const pathSlug = decodeURIComponent(pathname.replace('/api/product/', ''));
            const product = await getProductDetail(pathSlug, storeUrl);
            return sendJson(res, 200, { status: 'success', data: product });
        }

        // 4. Homepage Endpoint
        if (pathname === '/api/home' && req.method === 'GET') {
            const homeData = await getHomePageData(storeUrl);
            return sendJson(res, 200, { status: 'success', data: homeData });
        }

        if (pathname === '/api/home/banners' && req.method === 'GET') {
            const banners = await getBanners(storeUrl);
            return sendJson(res, 200, { status: 'success', total: banners.length, data: banners });
        }

        // 5. Categories Endpoint
        if (pathname === '/api/categories' && req.method === 'GET') {
            const categories = await getCategories(storeUrl);
            return sendJson(res, 200, { status: 'success', total: categories.length, data: categories });
        }

        if (pathname === '/api/categories/tree' && req.method === 'GET') {
            const tree = await getCategoryTree(storeUrl);
            return sendJson(res, 200, { status: 'success', total: tree.length, data: tree });
        }

        // 404 Fallback
        sendJson(res, 404, {
            status: 'error',
            message: `Endpoint not found: ${req.method} ${pathname}`
        });

    } catch (err) {
        const statusCode = Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 600
            ? err.statusCode
            : 500;
        console.error(`[Server Error ${statusCode}]`, err.message);
        sendJson(res, statusCode, {
            status: 'error',
            message: err.message || 'Internal Server Error'
        });
    }
});

server.listen(PORT, HOST, () => {
    console.log(`\n======================================================`);
    console.log(` CartBridge Stateless Multi-Store API: http://${HOST}:${PORT}`);
    console.log(` Onboarding UI: http://${HOST}:${PORT}/setup`);
    console.log(`======================================================\n`);
});

/**
 * Universal Multi-Brand Catalog API Server
 * Ready for Render deployment & on-demand Shopify storefront integration.
 * 
 * Simply pass `?url=https://targetstore.com` to query ANY brand.
 * Auto-discovers AES-GCM keys on the fly.
 */

const http = require('http');
const url = require('url');
const { dynamicApiRequest } = require('./client');
const { getCategories, getCategoryTree } = require('./categories');
const { getHomePageData, getBanners, normalizeProduct } = require('./home');
const { getProductDetail } = require('./product');
const { getProductsByCategory } = require('./category_products');
const { searchProducts } = require('./search');
const { prepareCartVariant } = require('./shopify_sync');

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0'; // Essential for Render container binding

function sendJson(res, statusCode, data) {
    const jsonStr = JSON.stringify(data, null, 2);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(jsonStr),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Store-URL'
    });
    res.end(jsonStr);
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => {
            body += chunk;
            if (body.length > 1e6) {
                req.destroy();
                reject(new Error('Request body too large'));
            }
        });
        req.on('end', () => {
            if (!body) return resolve({});
            try {
                resolve(JSON.parse(body));
            } catch {
                reject(new Error('Invalid JSON body'));
            }
        });
        req.on('error', reject);
    });
}

/**
 * Extracts store URL from request query (?url=... or ?store=...) or header (X-Store-URL).
 */
function resolveStoreUrl(req, query) {
    return query.url || query.store || req.headers['x-store-url'] || process.env.SOURCE_STORE_URL || 'https://shoegasm.in';
}

const server = http.createServer(async (req, res) => {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Store-URL'
        });
        return res.end();
    }

    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname.replace(/\/$/, '') || '/';
    const query = parsedUrl.query;
    const storeUrl = resolveStoreUrl(req, query);

    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url} (Store: ${storeUrl})`);

    try {
        // Health check for Render
        if (pathname === '/health' && req.method === 'GET') {
            return sendJson(res, 200, { status: 'healthy', uptime: process.uptime() });
        }

        // Welcome / Documentation Index
        if (pathname === '/' && req.method === 'GET') {
            return sendJson(res, 200, {
                status: 'success',
                message: 'Universal Multi-Brand Catalog API is running!',
                usage_tip: 'Pass ?url=<brand_store_url> on any endpoint to query that brand. Defaults to https://shoegasm.in if omitted.',
                endpoints: [
                    {
                        method: 'GET',
                        path: '/api/products?url=<store_url>&page=1&limit=20',
                        params: 'page, limit, sort, minPrice, maxPrice, category',
                        description: 'Fetch paginated catalog products on demand'
                    },
                    {
                        method: 'GET',
                        path: '/api/categories?url=<store_url>',
                        description: 'Fetch all product categories for any store'
                    },
                    {
                        method: 'GET',
                        path: '/api/home?url=<store_url>',
                        description: 'Fetch full homepage (banners, top categories, trending products) for any store'
                    },
                    {
                        method: 'GET',
                        path: '/api/search?url=<store_url>&q=<keyword>',
                        params: 'q, page, limit, sort, minPrice, maxPrice',
                        description: 'Search catalog by keyword for any store'
                    },
                    {
                        method: 'GET',
                        path: '/api/categories/:slugOrId/products?url=<store_url>',
                        params: 'page, limit, sort, minPrice, maxPrice, search',
                        description: 'Fetch products inside a category by slug or numeric ID'
                    },
                    {
                        method: 'GET',
                        path: '/api/product?url=<full_product_url_or_slug>',
                        description: 'Fetch complete product details with Shopify variants and full CDN gallery'
                    },
                    {
                        method: 'POST',
                        path: '/api/shopify/prepare-cart',
                        body: '{ slug, size, url }',
                        description: 'Just-in-time Shopify variant lookup/creation for native Add to Cart'
                    }
                ]
            });
        }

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

        // 3. Product Detail Endpoint (supports ?url=<full_link_or_slug> or ?slug=...)
        if (pathname === '/api/product' && req.method === 'GET') {
            const target = query.url || query.slug;
            if (!target) {
                return sendJson(res, 400, {
                    status: 'error',
                    message: 'Missing parameter: ?url=<full_product_url> or ?slug=<slug>'
                });
            }
            const product = await getProductDetail(target, query.store);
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

        // 6. Just-In-Time Shopify Cart Preparation (Customer clicks Add to Cart / Buy Now)
        if (pathname === '/api/shopify/prepare-cart' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const target = body.slug || body.url;
            if (!target) {
                return sendJson(res, 400, {
                    status: 'error',
                    message: 'Missing required field: slug or url'
                });
            }
            const customSource = body.store_url || storeUrl;
            const cartInfo = await prepareCartVariant(target, body.size || null, customSource);
            return sendJson(res, 200, {
                status: 'success',
                data: cartInfo
            });
        }

        // 404 Fallback
        sendJson(res, 404, {
            status: 'error',
            message: `Endpoint not found: ${req.method} ${pathname}`
        });

    } catch (err) {
        console.error('Server error:', err);
        sendJson(res, 500, {
            status: 'error',
            message: err.message || 'Internal Server Error'
        });
    }
});

server.listen(PORT, HOST, () => {
    console.log(`\n======================================================`);
    console.log(` Multi-Brand Catalog API running at http://${HOST}:${PORT}`);
    console.log(` Ready for Render deployment & on-demand Shopify storefront!`);
    console.log(`======================================================\n`);
});

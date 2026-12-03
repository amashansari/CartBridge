/**
 * Multi-Brand Homepage Service
 * Serves trending products for any store URL.
 */

const { dynamicApiRequest, CDN } = require('./client');
const dailyCache = require('./daily_cache');
const { normalizeUrl } = require('./store_key');

function normalizeSort(sort) {
    if (!sort) return 'new';
    const s = String(sort).toLowerCase().trim();
    if (s === 'price_low' || s === 'price_low_high' || s === 'price_asc' || s === 'low_to_high' || s === 'price-ascending') {
        return 'price_low';
    }
    if (s === 'price_high' || s === 'price_high_low' || s === 'price_desc' || s === 'high_to_low' || s === 'price-descending') {
        return 'price_high';
    }
    if (s === 'featured' || s === 'popular' || s === 'manual') {
        return 'featured';
    }
    return 'new';
}

function normalizeProduct(raw) {
    const margin = Number(raw.wpMarginAmount) || Number(raw.marginAmount) || 0;
    const basePrice = Number(raw.basicPrice) || 0;
    const basicPrice = margin > 0
        ? basePrice + margin
        : (Number(raw.wpBasicPrice) || basePrice);
    const rawOldPrice = Number(raw.oldPrice) || 0;
    const oldPrice = rawOldPrice > 0 ? rawOldPrice + margin : 0;
    const discount = oldPrice > basicPrice ? Math.round(((oldPrice - basicPrice) / oldPrice) * 100) : 0;

    return {
        id: raw.id,
        name: raw.productName,
        slug: raw.siteSlug,
        brand: raw.brand || raw.brandName || raw.brand_name || raw.vendor || null,
        price: basicPrice,
        base_price: basePrice,
        margin_amount: margin,
        compare_at_price: oldPrice,
        discount_percent: discount,
        image_url: raw.image ? `${CDN.PRODUCT_LG}${raw.image}` : null,
        sizes: (raw.sizes || []).map(s => s.sizeName || s.size).filter(Boolean),
        category_id: raw.categoryId,
        in_stock: raw.stock !== 0
    };
}

async function getStoreInfo(storeUrl, options = {}) {
    if (!storeUrl) throw new Error('Source store URL is required');
    const origin = normalizeUrl(storeUrl);

    return dailyCache.getOrFetchDaily(
        `site-info:${origin}`,
        async () => {
            const res = await dynamicApiRequest(origin, 'home/site-info', {}, true);
            if (!res || !res.data || res.status >= 400 || res.error) {
                const msg = res?.data?.message || res?.error || `Failed to fetch store info (HTTP ${res?.status})`;
                throw new Error(msg);
            }
            const vendor = res.data?.data?.vendor || {};

            return {
                vendor_id: vendor.vendor_id || null,
                store_name: vendor.store_name || null,
                logo_url: vendor.logo ? `${CDN.LOGO}${vendor.logo}` : null
            };
        },
        {
            forceRefresh: Boolean(options?.forceRefresh),
            shouldCache: (info) => Boolean(info && typeof info === 'object')
        }
    );
}

/**
 * Fetches Trending (featured/pinned) products for a store URL.
 * Cached separately per store and refreshed once daily at 12:00 AM IST.
 */
async function getFeaturedProducts(storeUrl, limit = 8, options = {}) {
    if (!storeUrl) throw new Error('Source store URL is required');
    const origin = normalizeUrl(storeUrl);

    return dailyCache.getOrFetchDaily(
        `trending:${origin}:limit=${limit}`,
        async () => {
            const res = await dynamicApiRequest(origin, 'category-products', {
                page: 1,
                per_page: limit,
                pinStatus: 1,
                with_count: 0
            }, true);

            if (!res || !res.data || res.status >= 400 || res.error) {
                const msg = res?.data?.message || res?.error || `Failed to fetch trending products (HTTP ${res?.status})`;
                throw new Error(msg);
            }

            const rawList = res.data?.data || [];
            return rawList.map(normalizeProduct);
        },
        {
            forceRefresh: Boolean(options?.forceRefresh),
            shouldCache: (products) => Array.isArray(products)
        }
    );
}

async function getNewArrivals(storeUrl, limit = 8) {
    if (!storeUrl) throw new Error('Source store URL is required');
    const res = await dynamicApiRequest(storeUrl, 'category-products', {
        page: 1,
        per_page: limit,
        orderBy: 'new',
        with_count: 0
    }, true);

    const rawList = res.data?.data || [];
    return rawList.map(normalizeProduct);
}

/**
 * Fetches Home Page payload using ONLY the single Trending Products API call.
 * Subsequent requests reuse the store's daily 12:00 AM IST cache.
 */
async function getHomePageData(storeUrl) {
    if (!storeUrl) throw new Error('Source store URL is required');
    const trendingProducts = await getFeaturedProducts(storeUrl, 8);

    return {
        trending_products: trendingProducts,
        featured_products: trendingProducts
    };
}

module.exports = {
    getHomePageData,
    getStoreInfo,
    getFeaturedProducts,
    getNewArrivals,
    normalizeProduct,
    normalizeSort
};

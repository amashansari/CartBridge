/**
 * Multi-Brand Homepage Service
 * Aggregates banners, categories, and trending products for any store URL.
 */

const { dynamicApiRequest, buildUpstreamError, createTtlCache, CDN } = require('./client');
const { getCategories } = require('./categories');

const bannersCache = createTtlCache({ ttlMs: 3 * 60 * 1000, maxSize: 300 });
const storeInfoCache = createTtlCache({ ttlMs: 5 * 60 * 1000, maxSize: 300 });
const featuredCache = createTtlCache({ ttlMs: 60 * 1000, maxSize: 300 });
const newArrivalsCache = createTtlCache({ ttlMs: 60 * 1000, maxSize: 300 });
const homeCache = createTtlCache({ ttlMs: 60 * 1000, maxSize: 300 });

function storeCacheKey(storeUrl, extra = '') {
    const clean = String(storeUrl || '').trim().replace(/\/+$/, '').toLowerCase();
    return extra ? `${clean}::${extra}` : clean;
}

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

async function getBanners(storeUrl) {
    if (!storeUrl) throw new Error('Source store URL is required');
    return bannersCache.getOrLoad(storeCacheKey(storeUrl), async () => {
        const res = await dynamicApiRequest(storeUrl, 'home/slider', {}, true, { retryable: true });
        if (res.error || res.isTransientError || res.status >= 400) {
            throw buildUpstreamError(res, 'Failed to fetch banners');
        }
        const rawSliders = res.data?.data?.web_slider || [];

        return rawSliders.map(s => ({
            title: s.title || null,
            image_url: s.image ? `${CDN.BANNER}${s.image}` : null,
            link: s.link || null
        }));
    });
}

async function getStoreInfo(storeUrl) {
    if (!storeUrl) throw new Error('Source store URL is required');
    return storeInfoCache.getOrLoad(storeCacheKey(storeUrl), async () => {
        const res = await dynamicApiRequest(storeUrl, 'home/site-info', {}, true, { retryable: true });
        if (res.error || res.isTransientError || res.status >= 400) {
            throw buildUpstreamError(res, 'Failed to fetch store info');
        }
        const vendor = res.data?.data?.vendor || {};

        return {
            vendor_id: vendor.vendor_id || null,
            store_name: vendor.store_name || null,
            logo_url: vendor.logo ? `${CDN.LOGO}${vendor.logo}` : null
        };
    });
}

async function getFeaturedProducts(storeUrl, limit = 8) {
    if (!storeUrl) throw new Error('Source store URL is required');
    const clampedLimit = Math.min(24, Math.max(1, parseInt(limit, 10) || 8));
    return featuredCache.getOrLoad(storeCacheKey(storeUrl, clampedLimit), async () => {
        const res = await dynamicApiRequest(storeUrl, 'category-products', {
            page: 1,
            per_page: clampedLimit,
            pinStatus: 1,
            with_count: 0
        }, true, { retryable: true });
        if (res.error || res.isTransientError || res.status >= 400) {
            throw buildUpstreamError(res, 'Failed to fetch featured products');
        }

        const rawList = res.data?.data || [];
        return rawList.map(normalizeProduct);
    });
}

async function getNewArrivals(storeUrl, limit = 8) {
    if (!storeUrl) throw new Error('Source store URL is required');
    const clampedLimit = Math.min(24, Math.max(1, parseInt(limit, 10) || 8));
    return newArrivalsCache.getOrLoad(storeCacheKey(storeUrl, clampedLimit), async () => {
        const res = await dynamicApiRequest(storeUrl, 'category-products', {
            page: 1,
            per_page: clampedLimit,
            orderBy: 'new',
            with_count: 0
        }, true, { retryable: true });
        if (res.error || res.isTransientError || res.status >= 400) {
            throw buildUpstreamError(res, 'Failed to fetch new arrivals');
        }

        const rawList = res.data?.data || [];
        return rawList.map(normalizeProduct);
    });
}

async function getHomePageData(storeUrl) {
    if (!storeUrl) throw new Error('Source store URL is required');
    return homeCache.getOrLoad(storeCacheKey(storeUrl), async () => {
        const [store, banners, allCategories, featuredProducts, newArrivals] = await Promise.all([
            getStoreInfo(storeUrl),
            getBanners(storeUrl),
            getCategories(storeUrl),
            getFeaturedProducts(storeUrl, 8),
            getNewArrivals(storeUrl, 8)
        ]);

        return {
            store,
            banners,
            featured_categories: allCategories.slice(0, 10),
            featured_products: featuredProducts,
            new_arrivals: newArrivals
        };
    });
}

module.exports = {
    getHomePageData,
    getBanners,
    getStoreInfo,
    getFeaturedProducts,
    getNewArrivals,
    normalizeProduct,
    normalizeSort
};

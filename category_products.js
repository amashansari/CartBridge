/**
 * Multi-Brand Category Products Service
 * Fetches products for a category for any store URL.
 */

const { dynamicApiRequest, buildUpstreamError, createTtlCache } = require('./client');
const { getCategories } = require('./categories');
const { normalizeProduct, normalizeSort } = require('./home');

const categoryProductsCache = createTtlCache({ ttlMs: 30 * 1000, maxSize: 300 });
const catalogProductsCache = createTtlCache({ ttlMs: 30 * 1000, maxSize: 300 });

function buildSizeArray(sizeVal) {
    if (!sizeVal) return [];
    return Array.isArray(sizeVal) ? sizeVal : String(sizeVal).split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * Fetches generic (unscoped) catalog listing pages with 30s cache & request coalescing.
 */
async function listCatalogProducts(storeUrl, options = {}) {
    if (!storeUrl) {
        throw new Error('Source store URL is required');
    }
    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const limit = Math.min(24, Math.max(1, parseInt(options.limit || options.per_page, 10) || 20));
    const sort = normalizeSort(options.sort || options.orderby);
    const minPrice = (options.minPrice !== undefined && options.minPrice !== '') ? Number(options.minPrice) : '';
    const maxPrice = (options.maxPrice !== undefined && options.maxPrice !== '') ? Number(options.maxPrice) : '';
    const searchTerm = (options.brand || options.search || options.search_key || '').trim();
    const sizes = buildSizeArray(options.size || options.sizes || options.size_id);

    const cacheKey = [
        String(storeUrl).trim().replace(/\/+$/, '').toLowerCase(),
        page, limit, sort, minPrice, maxPrice, searchTerm.toLowerCase(), sizes.join(',')
    ].join('::');

    return catalogProductsCache.getOrLoad(cacheKey, async () => {
        const payload = { page, per_page: limit, orderby: sort, with_count: 1 };
        if (minPrice !== '') payload.min_price = minPrice;
        if (maxPrice !== '') payload.max_price = maxPrice;
        if (searchTerm) payload.search_key = searchTerm;
        if (sizes.length > 0) payload.size_id = sizes;

        const response = await dynamicApiRequest(storeUrl, 'category-products', payload, true, { retryable: true });
        if (response.error || response.isTransientError || response.status >= 400 || !response.data || response.data?.status === false) {
            throw buildUpstreamError(response, 'Failed to fetch catalog');
        }
        const rawList = response.data?.data || [];
        const products = rawList.map(normalizeProduct);
        const total = response.data?.in_stock_count ?? response.data?.total_product ?? products.length;

        return {
            pagination: { page, limit, total_in_stock: total, has_more: page * limit < total },
            products
        };
    });
}

/**
 * Fetches products belonging to a specific category in any store.
 */
async function getProductsByCategory(storeUrl, categorySlugOrId, options = {}) {
    if (!storeUrl) {
        throw new Error('Source store URL is required');
    }
    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const limit = Math.min(24, Math.max(1, parseInt(options.limit || options.per_page, 10) || 20));
    const sort = normalizeSort(options.sort || options.orderby);

    const allCategories = await getCategories(storeUrl);

    let matchedCategory = null;

    if (!isNaN(categorySlugOrId)) {
        const idNum = parseInt(categorySlugOrId, 10);
        matchedCategory = allCategories.find(c => c.id === idNum);
    } else {
        const normCat = s => String(s || '').replace(/[\u2018\u2019]/g, "'").trim().toLowerCase();
        const target = normCat(categorySlugOrId);
        matchedCategory = allCategories.find(c => normCat(c.slug) === target || normCat(c.name) === target);
    }

    if (!matchedCategory) {
        const err = new Error(`Category not found for identifier: "${categorySlugOrId}"`);
        err.statusCode = 404;
        throw err;
    }

    const minPrice = (options.minPrice !== undefined && options.minPrice !== '') ? Number(options.minPrice) : '';
    const maxPrice = (options.maxPrice !== undefined && options.maxPrice !== '') ? Number(options.maxPrice) : '';
    const searchVal = (options.brand || options.search || options.q || options.query || options.search_key || '').trim();
    const sizes = buildSizeArray(options.size || options.sizes || options.size_id);

    const cacheKey = [
        String(storeUrl).trim().replace(/\/+$/, '').toLowerCase(),
        matchedCategory.slug, page, limit, sort, minPrice, maxPrice, searchVal.toLowerCase(), sizes.join(',')
    ].join('::');

    return categoryProductsCache.getOrLoad(cacheKey, async () => {
        const payload = {
            slug: [matchedCategory.slug],
            category_type: [matchedCategory.type || 'category'],
            page,
            per_page: limit,
            orderby: sort,
            with_count: 1
        };

        if (minPrice !== '') payload.min_price = minPrice;
        if (maxPrice !== '') payload.max_price = maxPrice;
        if (searchVal) payload.search_key = searchVal;
        if (sizes.length > 0) payload.size_id = sizes;

        const response = await dynamicApiRequest(storeUrl, 'category-products', payload, true, { retryable: true });

        if (response.error || response.isTransientError || response.status >= 400 || !response.data || response.data?.status === false) {
            throw buildUpstreamError(response, 'Failed to fetch category products');
        }

        const rawList = response.data.data || [];
        const products = rawList.map(normalizeProduct);

        return {
            category: {
                id: matchedCategory.id,
                name: matchedCategory.name,
                slug: matchedCategory.slug,
                image_url: matchedCategory.image_url
            },
            pagination: {
                page,
                limit,
                total_in_stock: response.data.in_stock_count ?? response.data.total_product ?? products.length,
                has_more: products.length >= limit
            },
            products
        };
    });
}

module.exports = {
    getProductsByCategory,
    listCatalogProducts
};

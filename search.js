/**
 * Multi-Brand Search Service
 * Searches across any brand store catalog by keyword.
 */

const { dynamicApiRequest, buildUpstreamError, createTtlCache } = require('./client');
const { normalizeProduct, normalizeSort } = require('./home');

const searchCache = createTtlCache({ ttlMs: 30 * 1000, maxSize: 250 });

/**
 * Searches a brand's catalog by keyword.
 * @param {string} storeUrl
 * @param {string} query
 * @param {object} options
 */
async function searchProducts(storeUrl, query = '', options = {}) {
    if (!storeUrl) {
        throw new Error('Source store URL is required to search products');
    }
    const searchTerm = (query || '').trim();

    if (!searchTerm) {
        return {
            query: '',
            pagination: { page: 1, limit: 0, total_results: 0, has_more: false },
            products: []
        };
    }

    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const limit = Math.min(24, Math.max(1, parseInt(options.limit || options.per_page, 10) || 20));
    const sort = normalizeSort(options.sort || options.orderby);
    const minPrice = (options.minPrice !== undefined && options.minPrice !== '') ? Number(options.minPrice) : '';
    const maxPrice = (options.maxPrice !== undefined && options.maxPrice !== '') ? Number(options.maxPrice) : '';
    const sizeVal = options.size || options.sizes || options.size_id;
    const sizes = sizeVal ? (Array.isArray(sizeVal) ? sizeVal : String(sizeVal).split(',').map(s => s.trim()).filter(Boolean)) : [];

    const cacheKey = [
        String(storeUrl).trim().replace(/\/+$/, '').toLowerCase(),
        searchTerm.toLowerCase(), page, limit, sort, minPrice, maxPrice, sizes.join(',')
    ].join('::');

    return searchCache.getOrLoad(cacheKey, async () => {
        const payload = {
            search_key: searchTerm,
            page,
            per_page: limit,
            orderby: sort,
            with_count: 1
        };

        if (minPrice !== '') payload.min_price = minPrice;
        if (maxPrice !== '') payload.max_price = maxPrice;
        if (sizes.length > 0) payload.size_id = sizes;

        const response = await dynamicApiRequest(storeUrl, 'category-products', payload, true, { retryable: true });

        if (response.error || response.isTransientError || response.status >= 400 || !response.data || response.data?.status === false) {
            throw buildUpstreamError(response, 'Failed to search products');
        }

        const rawList = response.data.data || [];
        const products = rawList.map(normalizeProduct);
        const totalResults = response.data.in_stock_count ?? response.data.total_product ?? products.length;

        return {
            query: searchTerm,
            pagination: {
                page,
                limit,
                total_results: totalResults,
                has_more: page * limit < totalResults
            },
            products
        };
    });
}

module.exports = {
    searchProducts
};

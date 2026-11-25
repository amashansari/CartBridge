/**
 * Multi-Brand Search Service
 * Searches across any brand store catalog by keyword.
 */

const { dynamicApiRequest } = require('./client');
const { normalizeProduct, normalizeSort } = require('./home');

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
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || options.per_page, 10) || 20));
    const sort = normalizeSort(options.sort || options.orderby);

    const payload = {
        search_key: searchTerm,
        page,
        per_page: limit,
        orderby: sort,
        with_count: 1
    };

    if (options.minPrice !== undefined && options.minPrice !== '') {
        payload.min_price = Number(options.minPrice);
    }
    if (options.maxPrice !== undefined && options.maxPrice !== '') {
        payload.max_price = Number(options.maxPrice);
    }
    if (options.size || options.sizes || options.size_id) {
        const sizeVal = options.size || options.sizes || options.size_id;
        const sizes = Array.isArray(sizeVal) ? sizeVal : String(sizeVal).split(',').map(s => s.trim()).filter(Boolean);
        if (sizes.length > 0) payload.size_id = sizes;
    }

    const response = await dynamicApiRequest(storeUrl, 'category-products', payload, true);

    if (!response.data || response.status >= 400 || response.data?.status === false || response.error) {
        const msg = response.data?.message || response.error || `Failed to search products (HTTP ${response.status})`;
        throw new Error(msg);
    }

    const rawList = response.data.data || [];
    const products = rawList.map(normalizeProduct);
    const totalResults = response.data.in_stock_count ?? response.data.total_product ?? products.length;

    return {
        store_url: storeUrl,
        query: searchTerm,
        pagination: {
            page,
            limit,
            total_results: totalResults,
            has_more: page * limit < totalResults
        },
        products
    };
}

module.exports = {
    searchProducts
};

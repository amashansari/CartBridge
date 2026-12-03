/**
 * Multi-Brand Category Products Service
 * Fetches products for a category for any store URL.
 */

const { dynamicApiRequest } = require('./client');
const { getCategories } = require('./categories');
const { normalizeProduct, normalizeSort } = require('./home');

/**
 * Fetches live products belonging to a specific category in any store.
 * Category resolution reuses the per-store daily category cache; products always fetch live.
 */
async function getProductsByCategory(storeUrl, categorySlugOrId, options = {}) {
    if (!storeUrl) {
        throw new Error('Source store URL is required');
    }
    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(options.limit || options.per_page, 10) || 20));
    const sort = normalizeSort(options.sort || options.orderby);

    const allCategories = await getCategories(storeUrl);

    let matchedCategory = null;

    if (!isNaN(categorySlugOrId)) {
        const idNum = parseInt(categorySlugOrId, 10);
        matchedCategory = allCategories.find(c => c.id === idNum);
    } else {
        const cleanSlug = categorySlugOrId.trim().toLowerCase();
        matchedCategory = allCategories.find(c => c.slug.toLowerCase() === cleanSlug);
    }

    if (!matchedCategory) {
        throw new Error(`Category not found for identifier: "${categorySlugOrId}" in store ${storeUrl}`);
    }

    const payload = {
        slug: [matchedCategory.slug],
        category_type: [matchedCategory.type || 'category'],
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
    const searchVal = (options.brand || options.search || options.q || options.query || options.search_key || '').trim();
    if (searchVal) {
        payload.search_key = searchVal;
    }
    if (options.size || options.sizes || options.size_id) {
        const sizeVal = options.size || options.sizes || options.size_id;
        const sizes = Array.isArray(sizeVal) ? sizeVal : String(sizeVal).split(',').map(s => s.trim()).filter(Boolean);
        if (sizes.length > 0) payload.size_id = sizes;
    }

    const response = await dynamicApiRequest(storeUrl, 'category-products', payload, true);

    if (!response.data || response.status >= 400 || response.data?.status === false || response.error) {
        const msg = response.data?.message || response.error || `Failed to fetch category products (HTTP ${response.status})`;
        throw new Error(msg);
    }

    const rawList = response.data.data || [];
    const products = rawList.map(normalizeProduct);

    return {
        store_url: storeUrl,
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
}

module.exports = {
    getProductsByCategory
};

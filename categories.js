/**
 * Multi-Brand Category Service
 * Fetches and normalizes product categories for any store URL.
 */

const { dynamicApiRequest, buildUpstreamError, createTtlCache, CDN } = require('./client');

const categoriesCache = createTtlCache({ ttlMs: 10 * 60 * 1000, maxSize: 500 });
const categoryTreeCache = createTtlCache({ ttlMs: 10 * 60 * 1000, maxSize: 500 });

function normalizeStoreCacheKey(storeUrl) {
    return String(storeUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Fetches all product categories for a given store URL.
 * @param {string} storeUrl
 * @param {object} options
 */
async function getCategories(storeUrl, options = {}) {
    if (!storeUrl) {
        throw new Error('Source store URL is required');
    }
    return categoriesCache.getOrLoad(normalizeStoreCacheKey(storeUrl), async () => {
        const response = await dynamicApiRequest(storeUrl, 'all-category', {}, true, { retryable: true });

        if (response.error || response.isTransientError || response.status >= 400 || !response.data || !response.data.success) {
            throw buildUpstreamError(response, 'Failed to fetch categories');
        }

        const rawCategories = response.data?.data?.categories || [];

        return rawCategories.map(cat => ({
            id: cat.category_id,
            name: cat.category_name,
            slug: cat.slug,
            image_url: cat.image ? `${CDN.CATEGORY_IMG}${cat.image}` : null,
            type: cat.type || 'category'
        }));
    }, { bypassCache: Boolean(options?.bypassCache) });
}

/**
 * Fetches the navigation hierarchy.
 * @param {string} storeUrl
 * @param {object} options
 */
async function getCategoryTree(storeUrl, options = {}) {
    if (!storeUrl) {
        throw new Error('Source store URL is required');
    }
    return categoryTreeCache.getOrLoad(normalizeStoreCacheKey(storeUrl), async () => {
        const response = await dynamicApiRequest(storeUrl, 'header-menu-category', {}, true, { retryable: true });

        if (response.error || response.isTransientError || response.status >= 400 || !response.data || !response.data.status) {
            throw buildUpstreamError(response, 'Failed to fetch category tree');
        }

        const menu = response.data?.data || [];
        return menu.map(item => ({
            id: item.category_id,
            name: item.category_name,
            children: (item.child_categories || []).map(child => ({
                id: child.category_id,
                name: child.category_name,
                slug: child.slug || null
            }))
        }));
    }, { bypassCache: Boolean(options?.bypassCache) });
}

module.exports = {
    getCategories,
    getCategoryTree
};

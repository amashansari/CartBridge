/**
 * Multi-Brand Category Service
 * Fetches and normalizes product categories for any store URL.
 */

const { dynamicApiRequest, CDN } = require('./client');
const dailyCache = require('./daily_cache');
const { normalizeUrl } = require('./store_key');

/**
 * Fetches all product categories for a given store URL.
 * Cached per store and refreshed once daily at 12:00 AM IST.
 * @param {string} storeUrl
 * @param {object} [options] - Optional { forceRefresh }
 */
async function getCategories(storeUrl, options = {}) {
    if (!storeUrl) {
        throw new Error('Source store URL is required');
    }
    const origin = normalizeUrl(storeUrl);

    return dailyCache.getOrFetchDaily(
        `categories:${origin}`,
        async () => {
            const response = await dynamicApiRequest(origin, 'all-category', {}, true);

            if (!response.data || !response.data.success) {
                throw new Error(response.data?.message || `Failed to fetch categories (HTTP ${response.status})`);
            }

            const rawCategories = response.data?.data?.categories || [];

            return rawCategories.map(cat => ({
                id: cat.category_id,
                name: cat.category_name,
                slug: cat.slug,
                image_url: cat.image ? `${CDN.CATEGORY_IMG}${cat.image}` : null,
                type: cat.type || 'category'
            }));
        },
        {
            forceRefresh: Boolean(options?.forceRefresh),
            shouldCache: (cats) => Array.isArray(cats)
        }
    );
}

module.exports = {
    getCategories
};

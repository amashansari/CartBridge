/**
 * Multi-Brand Category Service
 * Fetches and normalizes product categories for any store URL.
 */

const { dynamicApiRequest, CDN } = require('./client');

/**
 * Fetches all product categories for a given store URL.
 * @param {string} [storeUrl='https://shoegasm.in']
 */
async function getCategories(storeUrl = 'https://shoegasm.in') {
    const response = await dynamicApiRequest(storeUrl, 'all-category', {}, true);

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
}

/**
 * Fetches the navigation hierarchy.
 * @param {string} [storeUrl='https://shoegasm.in']
 */
async function getCategoryTree(storeUrl = 'https://shoegasm.in') {
    const response = await dynamicApiRequest(storeUrl, 'header-menu-category', {}, true);

    if (!response.data || !response.data.status) {
        throw new Error(response.data?.message || `Failed to fetch category tree (HTTP ${response.status})`);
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
}

module.exports = {
    getCategories,
    getCategoryTree
};

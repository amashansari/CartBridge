/**
 * Multi-Platform Setup & Edit Service
 * Validates source catalogs and issues sealed store_keys for Custom (Next.js)
 * and WordPress stores without requiring Shopify domains or Admin API tokens.
 */

const { getCategories } = require('./categories');
const {
    HttpError,
    normalizeUrl,
    normalizePublicServerUrl,
    normalizeAllowedDomains,
    normalizePlatform,
    generatePlatformStoreId,
    createStoreKey
} = require('./store_key');

function deriveDisplayName(storeName, sourceUrl) {
    const trimmed = String(storeName || '').trim();
    if (trimmed) return trimmed;
    try {
        return new URL(sourceUrl).hostname.replace(/^www\./i, '');
    } catch {
        return 'CartBridge Store';
    }
}

async function verifySourceCatalog(sourceUrl) {
    try {
        const categories = await getCategories(sourceUrl, { bypassCache: true });
        return Array.isArray(categories) ? categories : [];
    } catch (err) {
        if (err instanceof HttpError) {
            throw err;
        }
        throw new HttpError(400, `Unable to verify source store catalog: ${err.message}`);
    }
}

/**
 * Validates a Custom (Next.js) or WordPress store registration against the
 * upstream source catalog and generates a sealed CartBridge store_key.
 */
async function verifyCustomOrWordpressSetup({
    platform,
    store_name = '',
    source_url,
    allowed_domains = [],
    public_server_url,
    callback_base_url = ''
}) {
    const cleanPlatform = normalizePlatform(platform, { strict: true });
    if (cleanPlatform !== 'custom' && cleanPlatform !== 'wordpress') {
        throw new HttpError(400, 'Shopify stores must use the Shopify setup verifier.');
    }

    const cleanSource = normalizeUrl(source_url);
    if (!cleanSource) {
        throw new HttpError(400, 'source_url is required.');
    }

    const rawServerUrl = public_server_url !== undefined ? public_server_url : callback_base_url;
    const cleanPublicServerUrl = normalizePublicServerUrl(rawServerUrl, { allowEmpty: true });

    const cleanStoreName = deriveDisplayName(store_name, cleanSource);
    const cleanAllowedDomains = normalizeAllowedDomains(allowed_domains || []);
    const categories = await verifySourceCatalog(cleanSource);

    const storeId = generatePlatformStoreId(cleanStoreName || cleanSource, cleanPlatform);
    const storeKey = createStoreKey({
        platform: cleanPlatform,
        store_id: storeId,
        store_name: cleanStoreName,
        source_url: cleanSource,
        allowed_domains: cleanAllowedDomains
    });

    return {
        platform: cleanPlatform,
        store_id: storeId,
        shopify_store: storeId,
        source_url: cleanSource,
        public_server_url: cleanPublicServerUrl,
        allowed_domains: cleanAllowedDomains,
        store_key: storeKey,
        store_name: cleanStoreName,
        categories_found: categories.length,
        webhook_status: 'not_applicable',
        granted_scopes: [],
        missing_scopes: [],
        ready_for_checkout: true
    };
}

/**
 * Validates updates to a Custom (Next.js) or WordPress store and prepares
 * an updated sealed override config key when source_url or allowed_domains change.
 */
async function prepareCustomOrWordpressEdit({
    existingStore,
    store_name,
    source_url,
    allowed_domains,
    public_server_url,
    callback_base_url
}) {
    const rawPlatform = existingStore?.platform || existingStore?.details?.platform || 'custom';
    const cleanPlatform = normalizePlatform(rawPlatform, { strict: true });
    if (cleanPlatform !== 'custom' && cleanPlatform !== 'wordpress') {
        throw new HttpError(400, 'Store platform mismatch for non-Shopify edit.');
    }

    const hasExplicitUrl = public_server_url !== undefined || callback_base_url !== undefined;
    const rawServerUrl = public_server_url !== undefined ? public_server_url : callback_base_url;
    const nextPublicServerUrl = hasExplicitUrl
        ? normalizePublicServerUrl(rawServerUrl, { allowEmpty: true })
        : normalizePublicServerUrl(existingStore?.public_server_url || existingStore?.details?.public_server_url || '', { allowEmpty: true });

    const existingSource = normalizeUrl(existingStore?.source_url || '');
    const nextSource = source_url !== undefined && String(source_url).trim() !== ''
        ? normalizeUrl(source_url)
        : existingSource;

    if (!nextSource) {
        throw new HttpError(400, 'source_url is required.');
    }

    let categoriesFound = existingStore?.details?.categories_found;
    if (nextSource !== existingSource) {
        const categories = await verifySourceCatalog(nextSource);
        categoriesFound = categories.length;
    }

    const nextStoreName = deriveDisplayName(
        store_name !== undefined ? store_name : existingStore?.store_name,
        nextSource
    );
    const existingAllowed = existingStore?.details?.allowed_domains || [];
    const nextAllowedDomains = allowed_domains !== undefined
        ? normalizeAllowedDomains(allowed_domains)
        : normalizeAllowedDomains(existingAllowed);

    const storeId = String(existingStore?.shopify_domain || '').trim().toLowerCase()
        || generatePlatformStoreId(nextStoreName || nextSource, cleanPlatform);

    const overrideKey = createStoreKey({
        platform: cleanPlatform,
        store_id: storeId,
        store_name: nextStoreName,
        source_url: nextSource,
        allowed_domains: nextAllowedDomains
    });

    return {
        platform: cleanPlatform,
        store_id: storeId,
        shopify_domain: storeId,
        store_name: nextStoreName,
        source_url: nextSource,
        public_server_url: nextPublicServerUrl,
        allowed_domains: nextAllowedDomains,
        categories_found: categoriesFound,
        override_key: overrideKey
    };
}

module.exports = {
    verifyCustomOrWordpressSetup,
    prepareCustomOrWordpressEdit
};

/**
 * Stateless Shopify Draft Order Checkout & Merchant Onboarding Verifier
 *
 * Implements Option A:
 * - Zero products/variants stored in Shopify catalog
 * - Zero merchant tokens/URLs stored on disk or in database
 * - Authoritative server-side price & availability check via getProductDetail()
 * - Creates Shopify Draft Order custom line items and returns `invoice_url`
 */

const { getProductDetail } = require('./product');
const { getCategories } = require('./categories');
const { getStoreInfo } = require('./home');
const { normalizeUrl, normalizeShopifyDomain } = require('./store_key');

const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2024-01';
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

class HttpError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.name = 'HttpError';
        this.statusCode = statusCode;
    }
}

/**
 * Formats Shopify REST error payloads cleanly without leaking sensitive headers.
 */
function formatShopifyErrors(errorsPayload) {
    if (!errorsPayload) return 'Unknown Shopify error';
    if (typeof errorsPayload === 'string') return errorsPayload;
    try {
        return JSON.stringify(errorsPayload);
    } catch {
        return String(errorsPayload);
    }
}

/**
 * Executes a dynamic Shopify Admin API request using runtime credentials.
 * Handles 429 rate limits and normalizes error responses.
 */
async function shopifyAdminRequest(shopifyStore, shopifyToken, method, endpoint, body = null, retries = 3) {
    const cleanShop = normalizeShopifyDomain(shopifyStore);
    const cleanToken = String(shopifyToken || '').trim();

    if (!cleanShop || !cleanToken) {
        throw new HttpError(400, 'Shopify store domain and Admin API token are required');
    }

    const url = `https://${cleanShop}/admin/api/${SHOPIFY_API_VERSION}/${endpoint.replace(/^\//, '')}`;
    const headers = {
        'X-Shopify-Access-Token': cleanToken,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
    };

    const options = {
        method,
        headers,
        signal: AbortSignal.timeout(20000)
    };
    if (body !== null && method !== 'GET') {
        options.body = JSON.stringify(body);
    }

    let res;
    try {
        res = await fetch(url, options);
    } catch (err) {
        throw new HttpError(502, `Could not connect to Shopify store "${cleanShop}": ${err.message}`);
    }

    if (res.status === 429 && retries > 0) {
        const retryAfterSec = parseFloat(res.headers.get('retry-after') || '1.5');
        await sleep(Math.min(10, Math.max(0.5, retryAfterSec)) * 1000);
        return shopifyAdminRequest(cleanShop, cleanToken, method, endpoint, body, retries - 1);
    }

    const rawText = await res.text();
    let parsed = null;
    try {
        parsed = rawText ? JSON.parse(rawText) : {};
    } catch {
        throw new HttpError(
            res.status >= 400 ? res.status : 502,
            `Shopify store "${cleanShop}" returned an unexpected non-JSON response (HTTP ${res.status}). Check that you entered your .myshopify.com domain.`
        );
    }

    if (!res.ok) {
        const detail = formatShopifyErrors(parsed?.errors || parsed?.error);
        if (res.status === 401) {
            throw new HttpError(401, 'Shopify rejected your Admin API token (Unauthorized). Verify your shpat_ token and store domain.');
        }
        if (res.status === 403) {
            throw new HttpError(403, `Shopify permission denied: ${detail}. Ensure "write_draft_orders" Admin API scope is enabled.`);
        }
        if (res.status === 404) {
            throw new HttpError(404, `Shopify resource not found on "${cleanShop}". Verify the .myshopify.com domain.`);
        }
        throw new HttpError(res.status, `Shopify API error (${res.status}): ${detail}`);
    }

    return { status: res.status, data: parsed };
}

/**
 * Verifies Shopify credentials, required `write_draft_orders` scope,
 * and live reachability + auto-discovery on the source catalog URL.
 */
async function verifyMerchantSetup({ source_url, shopify_store, shopify_token }) {
    let cleanSource;
    let cleanShop;
    try {
        cleanSource = normalizeUrl(source_url);
        cleanShop = normalizeShopifyDomain(shopify_store);
    } catch (err) {
        throw new HttpError(400, err.message);
    }

    const cleanToken = String(shopify_token || '').trim();

    if (!cleanSource || !cleanShop || !cleanToken) {
        throw new HttpError(400, 'All three fields are required: source_url, shopify_store, shopify_token');
    }

    if (cleanToken.startsWith('shpss_')) {
        throw new HttpError(
            400,
            'You pasted an API Secret Key (shpss_...). Please paste your Admin API Access Token (starts with shpat_) instead.'
        );
    }

    if (cleanToken.length < 16) {
        throw new HttpError(400, 'Shopify Admin API token looks too short. Paste the full shpat_... token.');
    }

    // Verify Shopify store, app scopes, and Source store catalog in parallel
    const shopPromise = shopifyAdminRequest(cleanShop, cleanToken, 'GET', 'shop.json');
    const scopesPromise = shopifyAdminRequest(cleanShop, cleanToken, 'POST', 'graphql.json', {
        query: '{ currentAppInstallation { accessScopes { handle } } }'
    }).catch(() => null);

    const categoriesPromise = getCategories(cleanSource).catch(err => {
        throw new HttpError(400, `Could not reach or decrypt source catalog at "${cleanSource}": ${err.message}`);
    });
    const storeInfoPromise = getStoreInfo(cleanSource).catch(() => null);

    const [shopRes, scopesRes, categories, storeInfo] = await Promise.all([
        shopPromise,
        scopesPromise,
        categoriesPromise,
        storeInfoPromise
    ]);

    const shop = shopRes.data?.shop;
    if (!shop || !shop.name) {
        throw new HttpError(502, `Unexpected Shopify shop response for "${cleanShop}"`);
    }

    const scopes = scopesRes?.data?.data?.currentAppInstallation?.accessScopes?.map(s => s.handle) || null;
    if (Array.isArray(scopes) && !scopes.includes('write_draft_orders')) {
        throw new HttpError(
            403,
            `Connected to "${shop.name}", but your token is missing the required "write_draft_orders" Admin API scope (enabled: ${scopes.join(', ') || 'none'}). Enable "write_draft_orders" in Shopify Dev Dashboard / App configuration, save & reinstall/update token, then try again.`
        );
    }

    const canonicalShopDomain = shop.myshopify_domain || cleanShop;

    return {
        source_url: cleanSource,
        shopify_store: canonicalShopDomain,
        shopify_token: cleanToken,
        verified: {
            shop: {
                name: shop.name,
                myshopify_domain: canonicalShopDomain,
                primary_domain: shop.domain || canonicalShopDomain,
                currency: shop.currency || 'USD'
            },
            source: {
                url: cleanSource,
                store_name: storeInfo?.store_name || new URL(cleanSource).hostname,
                categories_count: Array.isArray(categories) ? categories.length : 0
            },
            scopes
        }
    };
}

/**
 * Validates requested items against live source store pricing/stock and creates
 * a Shopify Draft Order (`invoice_url`) without creating products in Shopify.
 */
async function createDraftOrderCheckout(credentials, rawItems) {
    const { source_url, shopify_store, shopify_token } = credentials || {};

    if (!source_url || !shopify_store || !shopify_token) {
        throw new HttpError(400, 'Decrypted store credentials are incomplete');
    }

    if (!Array.isArray(rawItems) || rawItems.length === 0) {
        throw new HttpError(400, 'Your cart is empty. Add at least one item before checking out.');
    }

    if (rawItems.length > 50) {
        throw new HttpError(400, 'Too many distinct line items in a single checkout (max 50).');
    }

    const normalizedItems = rawItems.map((item, index) => {
        const slug = String(item?.slug || '').trim();
        if (!slug) {
            throw new HttpError(400, `Item #${index + 1} is missing a product slug.`);
        }
        const size = item?.size !== undefined && item?.size !== null ? String(item.size).trim() : '';
        const quantity = Math.floor(Number(item?.quantity ?? 1));
        if (!Number.isFinite(quantity) || quantity < 1 || quantity > 20) {
            throw new HttpError(400, `Invalid quantity for "${slug}". Must be between 1 and 20.`);
        }
        return { slug, size, quantity };
    });

    // Deduplicate product detail lookups per unique slug
    const uniqueSlugs = [...new Set(normalizedItems.map(i => i.slug))];
    const productMap = new Map();

    await Promise.all(
        uniqueSlugs.map(async (slug) => {
            try {
                const detail = await getProductDetail(slug, source_url);
                productMap.set(slug, detail);
            } catch (err) {
                throw new HttpError(400, `Could not load live product "${slug}" from ${source_url}: ${err.message}`);
            }
        })
    );

    const lineItems = normalizedItems.map(({ slug, size, quantity }) => {
        const product = productMap.get(slug);
        if (!product) {
            throw new HttpError(404, `Product not found: ${slug}`);
        }

        if (!product.in_stock) {
            throw new HttpError(400, `"${product.title}" is currently out of stock.`);
        }

        const variants = Array.isArray(product.variants) ? product.variants : [];
        const hasSizeOptions = Array.isArray(product.options)
            && product.options.length > 0
            && variants.some(v => v.option1 && v.option1 !== 'Default Title');

        let matchedVariant = null;
        if (size) {
            matchedVariant = variants.find(
                v => String(v.option1 || v.title || '').trim().toLowerCase() === size.toLowerCase()
            );
            if (!matchedVariant && hasSizeOptions) {
                throw new HttpError(400, `Size "${size}" is not available for "${product.title}".`);
            }
        }

        if (!matchedVariant) {
            if (hasSizeOptions && variants.length > 1) {
                throw new HttpError(400, `Please select a size for "${product.title}".`);
            }
            matchedVariant = variants[0] || null;
        }

        const tracksPerSize = hasSizeOptions && variants.some(v => Number(v.inventory_quantity) > 0);
        if (tracksPerSize && matchedVariant) {
            const availQty = Number(matchedVariant.inventory_quantity) || 0;
            if (availQty <= 0) {
                throw new HttpError(400, `"${product.title}" (Size ${matchedVariant.option1}) is out of stock.`);
            }
            if (quantity > availQty) {
                throw new HttpError(
                    400,
                    `Only ${availQty} unit(s) currently available for "${product.title}" (Size ${matchedVariant.option1}).`
                );
            }
        }

        const unitPrice = Number(matchedVariant?.price) || Number(product.price) || 0;
        if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
            throw new HttpError(400, `Product "${product.title}" currently has an unavailable price.`);
        }

        const resolvedSize = matchedVariant?.option1 || size;
        const properties = [];
        if (hasSizeOptions && resolvedSize && resolvedSize !== 'Default Title') {
            properties.push({ name: 'Size', value: String(resolvedSize) });
        }
        properties.push({ name: '_source_slug', value: String(product.slug) });
        properties.push({ name: '_source_store', value: String(source_url) });

        return {
            title: String(product.title),
            price: unitPrice.toFixed(2),
            quantity,
            sku: product.supplier_pid ? String(product.supplier_pid) : String(product.id || product.slug),
            requires_shipping: true,
            taxable: true,
            properties
        };
    });

    const draftPayload = {
        draft_order: {
            line_items: lineItems,
            note: `CartBridge Live Checkout | Source: ${source_url}`,
            tags: 'CartBridge'
        }
    };

    const res = await shopifyAdminRequest(shopify_store, shopify_token, 'POST', 'draft_orders.json', draftPayload);
    const draftOrder = res.data?.draft_order;

    if (!draftOrder || !draftOrder.invoice_url) {
        throw new HttpError(502, 'Shopify created the draft order, but no checkout invoice_url was returned.');
    }

    return {
        draft_order_id: draftOrder.id,
        name: draftOrder.name,
        status: draftOrder.status,
        invoice_url: draftOrder.invoice_url,
        subtotal_price: draftOrder.subtotal_price,
        total_price: draftOrder.total_price,
        currency: draftOrder.currency,
        items_count: lineItems.reduce((sum, li) => sum + li.quantity, 0),
        line_items: lineItems.map(li => ({
            title: li.title,
            price: li.price,
            quantity: li.quantity,
            size: li.properties.find(p => p.name === 'Size')?.value || null,
            sku: li.sku
        }))
    };
}

module.exports = {
    HttpError,
    shopifyAdminRequest,
    verifyMerchantSetup,
    createDraftOrderCheckout
};

/**
 * CartBridge -> Shopify Sync Engine
 * 
 * Mirrors live product data (exact titles, prices, variants, inventory, images)
 * from CartBridge / Shoegasm directly into your Shopify store.
 * 
 * Usage:
 *   node shopify_sync.js product <product_url_or_slug>
 *   node shopify_sync.js category <category_id_or_slug> [--page=1] [--limit=10]
 *   node shopify_sync.js search <keyword> [--page=1] [--limit=10]
 *   node shopify_sync.js cron [--limit=50]
 */

const fs = require('fs');
const path = require('path');

// 1. Load .env file cleanly with zero dependencies
function loadEnv() {
    const envPath = path.join(__dirname, '.env');
    if (fs.existsSync(envPath)) {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx > 0) {
                const key = trimmed.slice(0, eqIdx).trim();
                const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
                if (!process.env[key]) {
                    process.env[key] = val;
                }
            }
        }
    }
}

loadEnv();

const { getProductDetail } = require('./product');
const { getProductsByCategory } = require('./category_products');
const { searchProducts } = require('./search');
const { getCategories } = require('./categories');

const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2024-01';
const SOURCE_STORE_URL = process.env.SOURCE_STORE_URL || 'https://shoegasm.in';
const STATE_FILE = path.join(__dirname, 'sync_state.json');

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Helper for Shopify Admin REST API requests with automatic 429 rate-limit retry.
 */
async function shopifyRequest(method, endpoint, body = null, retries = 3) {
    if (!SHOPIFY_STORE || !SHOPIFY_ACCESS_TOKEN) {
        throw new Error('Missing SHOPIFY_STORE or SHOPIFY_ACCESS_TOKEN in .env');
    }

    const url = `https://${SHOPIFY_STORE}/admin/api/${SHOPIFY_API_VERSION}/${endpoint.replace(/^\//, '')}`;
    const options = {
        method,
        headers: {
            'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
            'Content-Type': 'application/json',
            'Accept': 'application/json'
        }
    };

    if (body !== null) {
        options.body = JSON.stringify(body);
    }

    const res = await fetch(url, options);

    if (res.status === 429 && retries > 0) {
        const retryAfter = parseFloat(res.headers.get('retry-after') || '2') * 1000;
        console.log(`  [Rate Limit] Waiting ${retryAfter}ms before retrying...`);
        await sleep(retryAfter);
        return shopifyRequest(method, endpoint, body, retries - 1);
    }

    const text = await res.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : {};
    } catch {
        json = { raw: text };
    }

    if (!res.ok) {
        const errMsg = json?.errors ? JSON.stringify(json.errors) : text;
        const err = new Error(`Shopify API ${res.status} (${method} ${endpoint}): ${errMsg}`);
        err.status = res.status;
        err.body = json;
        throw err;
    }

    return json;
}

/**
 * Load and save local sync state (maps source slug -> Shopify product ID)
 */
function loadState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        }
    } catch {}
    return { products: {}, collections: {}, lastCronRun: null };
}

function saveState(state) {
    try {
        fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    } catch {}
}

/**
 * Builds the exact 1:1 Shopify product payload from CartBridge product detail.
 */
function buildShopifyPayload(product, categoryName = 'Apparel & Footwear', trackInventory = true) {
    const cleanVariants = (product.variants || []).map(v => {
        const variantObj = {
            option1: v.option1 || 'Default Title',
            price: String(v.price ?? product.price ?? 0),
            compare_at_price: (v.compare_at_price && Number(v.compare_at_price) > Number(v.price))
                ? String(v.compare_at_price)
                : null,
            sku: `SG-${product.id}-${v.id || 'DEF'}`
        };

        if (trackInventory) {
            variantObj.inventory_management = 'shopify';
            variantObj.inventory_quantity = Number(v.inventory_quantity) || 0;
        }

        return variantObj;
    });

    // Deduplicate option1 names in case source has duplicate size labels
    const seenOptions = new Set();
    const uniqueVariants = [];
    for (const v of cleanVariants) {
        if (!seenOptions.has(v.option1)) {
            seenOptions.add(v.option1);
            uniqueVariants.push(v);
        }
    }

    const optionValues = uniqueVariants.map(v => v.option1);
    const hasCustomSizes = optionValues.length > 0 && !(optionValues.length === 1 && optionValues[0] === 'Default Title');

    return {
        product: {
            title: product.title,
            handle: product.slug,
            body_html: product.description || '',
            vendor: 'Shoegasm',
            product_type: categoryName,
            status: 'active',
            tags: `shoegasm, category_${product.category_id || 'all'}, source_id_${product.id}`,
            images: (product.gallery_images || []).slice(0, 20).map(src => ({ src })),
            options: hasCustomSizes ? [{ name: 'Size', values: optionValues }] : [{ name: 'Title', values: ['Default Title'] }],
            variants: uniqueVariants.length > 0 ? uniqueVariants : [{
                option1: 'Default Title',
                price: String(product.price ?? 0),
                sku: `SG-${product.id}-DEF`
            }]
        }
    };
}

/**
 * Finds an existing product in Shopify by its exact handle (slug).
 */
async function findShopifyProductByHandle(handle) {
    const res = await shopifyRequest('GET', `products.json?handle=${encodeURIComponent(handle)}&fields=id,handle,title,variants`);
    return res.products && res.products.length > 0 ? res.products[0] : null;
}

/**
 * Ensures a Shopify Custom Collection exists for the given category.
 */
async function ensureCollection(category, state) {
    if (!category || !category.slug) return null;
    if (state.collections[category.slug]) {
        return state.collections[category.slug];
    }

    try {
        const existing = await shopifyRequest('GET', `custom_collections.json?handle=${encodeURIComponent(category.slug)}`);
        if (existing.custom_collections && existing.custom_collections.length > 0) {
            const colId = existing.custom_collections[0].id;
            state.collections[category.slug] = colId;
            saveState(state);
            return colId;
        }

        const payload = {
            custom_collection: {
                title: category.name,
                handle: category.slug
            }
        };
        if (category.image_url) {
            payload.custom_collection.image = { src: category.image_url };
        }

        const created = await shopifyRequest('POST', 'custom_collections.json', payload);
        const colId = created.custom_collection.id;
        state.collections[category.slug] = colId;
        saveState(state);
        console.log(`  [+] Created Shopify Collection: "${category.name}" (ID: ${colId})`);
        return colId;
    } catch (err) {
        console.warn(`  [!] Could not ensure collection "${category.name}": ${err.message}`);
        return null;
    }
}

/**
 * Links a Shopify product to a Shopify Custom Collection.
 */
async function linkProductToCollection(productId, collectionId) {
    if (!productId || !collectionId) return;
    try {
        await shopifyRequest('POST', 'collects.json', {
            collect: { product_id: productId, collection_id: collectionId }
        });
    } catch (err) {
        // Ignore if already linked (422)
        if (err.status !== 422) {
            console.warn(`  [!] Link collection warning: ${err.message}`);
        }
    }
}

/**
 * Syncs (creates or updates) a single product into Shopify by slug or URL.
 */
async function syncSingleProduct(slugOrUrl, categoryObj = null, state = loadState(), customStoreUrl = SOURCE_STORE_URL) {
    const productDetail = await getProductDetail(slugOrUrl, customStoreUrl);
    const categoryName = categoryObj?.name || 'Apparel & Footwear';

    const existing = await findShopifyProductByHandle(productDetail.slug);
    let shopifyProduct;
    let newlyCreated = false;

    if (existing) {
        const updatePayload = buildShopifyPayload(productDetail, categoryName, false);
        delete updatePayload.product.images;

        const existingVarMap = new Map((existing.variants || []).map(v => [v.option1, v.id]));
        updatePayload.product.variants = updatePayload.product.variants.map(v => {
            const existingId = existingVarMap.get(v.option1);
            return existingId ? { id: existingId, ...v } : v;
        });

        const updated = await shopifyRequest('PUT', `products/${existing.id}.json`, updatePayload);
        shopifyProduct = updated.product;
        console.log(`  [UPDATED] "${shopifyProduct.title}" -> ID: ${shopifyProduct.id}`);
    } else {
        newlyCreated = true;
        let createPayload = buildShopifyPayload(productDetail, categoryName, true);
        try {
            const created = await shopifyRequest('POST', 'products.json', createPayload);
            shopifyProduct = created.product;
        } catch (err) {
            if (err.status === 403 || (err.message && err.message.toLowerCase().includes('inventory'))) {
                console.log('  [Note] Retrying product creation without inventory_management (needs write_inventory scope for stock tracking)...');
                createPayload = buildShopifyPayload(productDetail, categoryName, false);
                const created = await shopifyRequest('POST', 'products.json', createPayload);
                shopifyProduct = created.product;
            } else {
                throw err;
            }
        }
        console.log(`  [CREATED] "${shopifyProduct.title}" -> ID: ${shopifyProduct.id} (₹${productDetail.price})`);
    }

    state.products[productDetail.slug] = {
        shopify_id: shopifyProduct.id,
        source_id: productDetail.id,
        price: productDetail.price,
        updated_at: new Date().toISOString()
    };
    saveState(state);

    if (categoryObj) {
        const colId = await ensureCollection(categoryObj, state);
        if (colId) {
            await linkProductToCollection(shopifyProduct.id, colId);
        }
    }

    shopifyProduct._newlyCreated = newlyCreated;
    return shopifyProduct;
}

/**
 * Just-In-Time (JIT) Cart Preparation for On-Demand Storefront:
 * Ensures the product exists in Shopify (with fresh price) and returns the exact Shopify Variant ID
 * for the size the customer clicked, ready for `/cart/add.js`.
 */
async function prepareCartVariant(slugOrUrl, requestedSize = null, customStoreUrl = SOURCE_STORE_URL) {
    const shopifyProduct = await syncSingleProduct(slugOrUrl, null, loadState(), customStoreUrl);
    const variants = shopifyProduct.variants || [];

    if (variants.length === 0) {
        throw new Error('No variants found for this product in Shopify');
    }

    let matched = variants[0];
    if (requestedSize) {
        const targetSize = String(requestedSize).trim().toLowerCase();
        const found = variants.find(v => String(v.option1 || v.title).trim().toLowerCase() === targetSize);
        if (found) matched = found;
    }

    // Small buffer if brand new so Shopify storefront /cart/add.js cache indexes the new variant
    if (shopifyProduct._newlyCreated) {
        await sleep(500);
    }

    return {
        product_id: shopifyProduct.id,
        variant_id: matched.id,
        handle: shopifyProduct.handle,
        title: shopifyProduct.title,
        size: matched.option1 || matched.title,
        price: matched.price
    };
}

/**
 * Syncs a paginated batch of products from a specific category.
 */
async function syncCategoryBatch(categoryIdentifier, page = 1, limit = 10) {
    const state = loadState();
    console.log(`\nFetching category "${categoryIdentifier}" (page ${page}, limit ${limit})...`);
    const result = await getProductsByCategory(SOURCE_STORE_URL, categoryIdentifier, { page, limit });

    console.log(`Category: "${result.category.name}" | Total in stock: ${result.pagination.total_in_stock}`);
    console.log(`Syncing ${result.products.length} products to ${SHOPIFY_STORE}...\n`);

    let successCount = 0;
    let failCount = 0;

    for (let i = 0; i < result.products.length; i++) {
        const item = result.products[i];
        console.log(`[${i + 1}/${result.products.length}] Processing: ${item.name}`);
        try {
            await syncSingleProduct(item.slug, result.category, state);
            successCount++;
        } catch (err) {
            console.error(`  [ERROR] Failed "${item.name}": ${err.message}`);
            failCount++;
        }
        // Respect Shopify's 2 calls/sec REST rate limit
        await sleep(600);
    }

    console.log(`\nBatch complete! Success: ${successCount}, Failed: ${failCount}`);
    return { successCount, failCount, pagination: result.pagination };
}

/**
 * Syncs products matching a search keyword.
 */
async function syncSearchBatch(keyword, page = 1, limit = 10) {
    const state = loadState();
    console.log(`\nSearching "${keyword}" (page ${page}, limit ${limit})...`);
    const result = await searchProducts(SOURCE_STORE_URL, keyword, { page, limit });

    console.log(`Found ${result.pagination.total_results} matches. Syncing ${result.products.length} products...\n`);

    let successCount = 0;
    let failCount = 0;

    for (let i = 0; i < result.products.length; i++) {
        const item = result.products[i];
        console.log(`[${i + 1}/${result.products.length}] Processing: ${item.name}`);
        try {
            await syncSingleProduct(item.slug, null, state);
            successCount++;
        } catch (err) {
            console.error(`  [ERROR] Failed "${item.name}": ${err.message}`);
            failCount++;
        }
        await sleep(600);
    }

    console.log(`\nSearch batch complete! Success: ${successCount}, Failed: ${failCount}`);
    return { successCount, failCount, pagination: result.pagination };
}

/**
 * Daily 3:00 AM IST Cron Sync:
 * 1. Updates prices/details of previously synced products.
 * 2. Pulls latest new arrivals (up to limit).
 */
async function runCronSync(newArrivalLimit = 25) {
    console.log(`\n======================================================`);
    console.log(` [CRON SYNC STARTED] ${new Date().toISOString()}`);
    console.log(` Target Store: ${SHOPIFY_STORE}`);
    console.log(`======================================================\n`);

    const state = loadState();
    const existingSlugs = Object.keys(state.products);
    console.log(`Phase 1: Updating ${existingSlugs.length} existing synced products...`);

    for (const slug of existingSlugs) {
        try {
            await syncSingleProduct(slug, null, state);
        } catch (err) {
            console.error(`  [Cron Update Error] ${slug}: ${err.message}`);
        }
        await sleep(600);
    }

    console.log(`\nPhase 2: Fetching latest ${newArrivalLimit} new arrivals...`);
    const categories = await getCategories(SOURCE_STORE_URL);
    const catMap = new Map(categories.map(c => [c.id, c]));

    const { getNewArrivals } = require('./home');
    const newItems = await getNewArrivals(SOURCE_STORE_URL, newArrivalLimit);

    for (const item of newItems) {
        try {
            const cat = catMap.get(item.category_id) || null;
            await syncSingleProduct(item.slug, cat, state);
        } catch (err) {
            console.error(`  [Cron New Arrival Error] ${item.slug}: ${err.message}`);
        }
        await sleep(600);
    }

    state.lastCronRun = new Date().toISOString();
    saveState(state);
    console.log(`\n[CRON SYNC FINISHED] ${state.lastCronRun}`);
}

// CLI Entrypoint
if (require.main === module) {
    const args = process.argv.slice(2);
    const command = args[0];

    const getFlag = (name, defaultVal) => {
        const found = args.find(a => a.startsWith(`--${name}=`));
        return found ? found.split('=')[1] : defaultVal;
    };

    (async () => {
        try {
            // Verify Shopify connection first
            const shopRes = await shopifyRequest('GET', 'shop.json');
            console.log(`Connected to Shopify: ${shopRes.shop.name} (${shopRes.shop.domain})`);

            if (command === 'product' && args[1]) {
                await syncSingleProduct(args[1]);
            } else if (command === 'category' && args[1]) {
                const page = parseInt(getFlag('page', '1'), 10);
                const limit = parseInt(getFlag('limit', '10'), 10);
                await syncCategoryBatch(args[1], page, limit);
            } else if (command === 'search' && args[1]) {
                const page = parseInt(getFlag('page', '1'), 10);
                const limit = parseInt(getFlag('limit', '10'), 10);
                await syncSearchBatch(args[1], page, limit);
            } else if (command === 'cron') {
                const limit = parseInt(getFlag('limit', '25'), 10);
                await runCronSync(limit);
            } else {
                console.log('\nUsage:');
                console.log('  node shopify_sync.js product <product_url_or_slug>');
                console.log('  node shopify_sync.js category <category_id_or_slug> --page=1 --limit=10');
                console.log('  node shopify_sync.js search <keyword> --page=1 --limit=10');
                console.log('  node shopify_sync.js cron --limit=25');
            }
        } catch (err) {
            console.error('\nSync Error:', err.message);
            process.exit(1);
        }
    })();
}

module.exports = {
    syncSingleProduct,
    prepareCartVariant,
    syncCategoryBatch,
    syncSearchBatch,
    runCronSync,
    shopifyRequest
};

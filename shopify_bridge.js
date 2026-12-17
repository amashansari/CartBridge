/**
 * CartBridge Shopify Draft Order & Webhook Relay Bridge
 *
 * - Zero Shopify product catalog storage (uses Shopify Draft Orders `invoice_url`).
 * - Verifies `orders/create` webhooks with timing-safe HMAC-SHA256.
 * - Relays confirmed COD Shopify orders directly to the shopper's source store account.
 * - Multi-store SaaS ready via stateless `cb_key_v1_...` + Phase 2 Prepaid-ready hook.
 */

const crypto = require('crypto');
const https = require('https');

const shopifyHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: 32,
    maxFreeSockets: 8
});
const {
    HttpError,
    createStoreKey,
    decodeStoreKey,
    resolveMerchantConfig,
    applyMerchantAccessOverrides,
    normalizeUrl,
    normalizePublicServerUrl,
    normalizeHostIdentifier,
    normalizeAllowedDomains,
    normalizeShopifyDomain,
    buildAllowedHostSet,
    decodeSessionToken,
    createSessionToken,
    createShippingToken,
    decodeShippingToken
} = require('./store_key');
const { verifyStoreAccess, isShopifyDomainTakenByOtherStore } = require('./db');
const { getCategories } = require('./categories');
const {
    getCart,
    getSavedAddress,
    normalizeShippingAddress,
    placeSourceOrder
} = require('./shopper_service');
const { recordOutboundMetric } = require('./perf_monitor');

const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2024-01';

// Bounded in-memory deduplication & synchronous mutex for Shopify webhook retries (zero disk/DB)
const processedOrders = new Map();
const inFlightOrders = new Map();
const MAX_PROCESSED_CACHE = 2000;

function markOrderProcessed(keys, result) {
    const keyList = Array.isArray(keys) ? keys : [keys];
    for (const rawKey of keyList) {
        if (!rawKey) continue;
        const key = String(rawKey);
        if (processedOrders.size >= MAX_PROCESSED_CACHE) {
            const oldestKey = processedOrders.keys().next().value;
            processedOrders.delete(oldestKey);
        }
        processedOrders.set(key, { at: Date.now(), status: result?.status || 'done', result });
    }
}

/**
 * Queries Shopify Order tags/note to prevent duplicate source placement after server restarts.
 */
async function checkShopifyOrderAlreadyPlaced(merchantConfig, shopifyOrderId) {
    if (!merchantConfig?.shopify_store || !merchantConfig?.shopify_token || !shopifyOrderId) {
        return false;
    }
    let timer;
    try {
        const res = await Promise.race([
            shopifyAdminRequest(
                merchantConfig.shopify_store,
                merchantConfig.shopify_token,
                'GET',
                `orders/${shopifyOrderId}.json?fields=id,tags,note`
            ),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(null), 1200);
            })
        ]);
        const ord = res?.data?.order;
        if (!ord) return false;
        const tags = String(ord.tags || '');
        const note = String(ord.note || '');
        return (
            tags.includes('Supplier-Placed') ||
            tags.includes('CartBridge-Prepaid-Pending') ||
            note.includes('[CartBridge] Placed COD order')
        );
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

function executeShopifyAdminAttempt(shopDomain, accessToken, method, apiPath, bodyStr) {
    return new Promise((resolve, reject) => {
        const headers = {
            'Accept': 'application/json',
            'X-Shopify-Access-Token': accessToken
        };
        if (bodyStr) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(bodyStr);
        }

        const startMs = Date.now();
        const req = https.request({
            hostname: shopDomain,
            port: 443,
            path: apiPath,
            method,
            headers,
            agent: shopifyHttpsAgent,
            timeout: 15000
        }, (res) => {
            let resBody = '';
            res.on('data', chunk => resBody += chunk);
            res.on('end', () => {
                const dur = Date.now() - startMs;
                const isRateLimited = res.statusCode === 429;
                const isErr = res.statusCode >= 400;
                recordOutboundMetric('shopify', {
                    durationMs: dur,
                    error: isErr,
                    rateLimited: isRateLimited
                });

                let parsed;
                try {
                    parsed = resBody ? JSON.parse(resBody) : {};
                } catch {
                    parsed = { raw: resBody };
                }

                if (res.statusCode >= 200 && res.statusCode < 300) {
                    return resolve({ status: res.statusCode, data: parsed });
                }

                const shopifyErr = typeof parsed.errors === 'string'
                    ? parsed.errors
                    : JSON.stringify(parsed.errors || parsed.error || parsed.raw || 'Shopify API error');

                if (res.statusCode === 403 && /scope|permission|merchant approval/i.test(shopifyErr)) {
                    return reject(new HttpError(
                        403,
                        `Shopify permission missing: ${shopifyErr}. Enable 'write_draft_orders' and 'read_orders' scopes on your Shopify app.`
                    ));
                }

                const httpErr = new HttpError(res.statusCode || 502, `Shopify API (${res.statusCode}): ${shopifyErr}`);
                httpErr.retryAfterHeader = res.headers['retry-after'] || '';
                reject(httpErr);
            });
        });

        req.on('timeout', () => {
            recordOutboundMetric('shopify', { durationMs: Date.now() - startMs, error: true, timeout: true });
            const err = new Error('Shopify API request timed out');
            err.isTimeout = true;
            req.destroy(err);
        });
        req.on('error', (err) => {
            if (!err.isTimeout) {
                recordOutboundMetric('shopify', { durationMs: Date.now() - startMs, error: true });
            }
            reject(new HttpError(502, `Shopify network error: ${err.message}`, { network: true }));
        });
        if (bodyStr) req.write(bodyStr);
        req.end();
    });
}

/**
 * Executes a Shopify Admin REST API request with bounded retry on idempotent GET 429/5xx rate limits.
 */
const refreshedShopifyTokens = new Map();

async function refreshShopifyClientCredentialsToken(shopDomain) {
    const clean = String(shopDomain || '').trim().toLowerCase();
    if (!clean) return '';
    try {
        const db = require('./db');
        const hasSupa = await db.isSupabaseAvailable();
        let clientId = '';
        let clientSecret = '';
        if (hasSupa) {
            const list = await db.listUsersAndStores();
            const match = (list?.stores || []).find(s => String(s.shopify_domain || '').toLowerCase() === clean);
            clientId = String(match?.details?.shopify_client_id || '').trim();
            clientSecret = String(match?.details?.shopify_client_secret || match?.details?.webhook_secret || '').trim();
        }
        if (!clientId || !clientSecret) return '';
        const res = await fetch(`https://${clean}/admin/oauth/access_token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials' }),
            signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) return '';
        const json = await res.json();
        const newToken = String(json?.access_token || '').trim();
        if (newToken) {
            refreshedShopifyTokens.set(clean, { token: newToken, at: Date.now() });
        }
        return newToken;
    } catch {
        return '';
    }
}

async function shopifyAdminRequest(shopDomain, accessToken, method, endpoint, body = null) {
    if (!shopDomain || !accessToken) {
        throw new HttpError(
            400,
            'Shopify credentials missing. Configure store_key in Shopify Theme settings (via /setup) or set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_TOKEN.'
        );
    }

    const cleanEndpoint = endpoint.replace(/^\/+/, '');
    const apiPath = cleanEndpoint.startsWith('oauth/')
        ? `/admin/${cleanEndpoint}`
        : `/admin/api/${SHOPIFY_API_VERSION}/${cleanEndpoint}`;
    const bodyStr = body ? JSON.stringify(body) : null;
    const upperMethod = String(method || 'GET').toUpperCase();
    const maxAttempts = upperMethod === 'GET' ? 2 : 1;

    const cleanShop = String(shopDomain || '').trim().toLowerCase();
    const cachedRefreshed = refreshedShopifyTokens.get(cleanShop);
    let activeToken = (cachedRefreshed && (Date.now() - cachedRefreshed.at < 20 * 3600 * 1000))
        ? cachedRefreshed.token
        : accessToken;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await executeShopifyAdminAttempt(shopDomain, activeToken, upperMethod, apiPath, bodyStr);
        } catch (err) {
            if (err.statusCode === 401 && attempt === 1) {
                const fresh = await refreshShopifyClientCredentialsToken(cleanShop);
                if (fresh && fresh !== activeToken) {
                    activeToken = fresh;
                    return await executeShopifyAdminAttempt(shopDomain, activeToken, upperMethod, apiPath, bodyStr);
                }
            }
            const retryableStatus = err.statusCode === 429 || err.statusCode === 502 || err.statusCode === 503;
            if (attempt >= maxAttempts || !retryableStatus) {
                throw err;
            }
            recordOutboundMetric('shopify', { retry: true });
            const rawRetry = Number(err.retryAfterHeader);
            const waitMs = (err.statusCode === 429 && Number.isFinite(rawRetry) && rawRetry > 0)
                ? Math.min(2500, Math.round(rawRetry * 1000))
                : 350;
            await new Promise(r => setTimeout(r, waitMs));
        }
    }
}

/**
 * Creates a Shopify Draft Order (`invoice_url`) from the shopper's live source-store cart.
 * Zero products are created or saved in Shopify's catalog.
 */
async function createShopifyDraftCheckout(merchantConfig, session, options = {}) {
    if (!session || !session.isAuthenticated) {
        throw new HttpError(401, 'Please log in with Mobile OTP before proceeding to checkout.');
    }

    const paymentMode = String(options.payment_mode || 'cod').toLowerCase();
    if (paymentMode !== 'cod') {
        throw new HttpError(501, 'Prepaid Shopify checkout is scheduled for Phase 2. Please use COD.');
    }

    // Fetch live source cart and saved delivery profile in parallel to minimize checkout wait
    const [cartResult, savedProfile] = await Promise.all([
        getCart(session),
        getSavedAddress(session).catch(() => null)
    ]);
    const items = cartResult.cart.items || [];
    if (items.length === 0) {
        throw new HttpError(400, 'Your cart is empty. Add an item before checking out.');
    }

    const outOfStock = items.find(i => !i.is_stock || i.available_qty <= 0);
    if (outOfStock) {
        throw new HttpError(400, `"${outOfStock.product_name}" is currently out of stock. Please remove it from cart.`);
    }

    const activeSession = {
        ...cartResult.session,
        ...(savedProfile?.session || {}),
        cookies: {
            ...(cartResult.session?.cookies || {}),
            ...(savedProfile?.session?.cookies || {})
        }
    };
    const latestSessionToken = createSessionToken(activeSession);

    const savedAddr = savedProfile?.address || {};
    const formAddr = (options.shipping_address && typeof options.shipping_address === 'object')
        ? options.shipping_address
        : {};
    const mergedRawShipping = {
        first_name: formAddr.first_name ?? savedAddr.first_name ?? activeSession.user?.first_name ?? '',
        last_name: formAddr.last_name ?? savedAddr.last_name ?? activeSession.user?.last_name ?? '',
        name: formAddr.name || '',
        email: formAddr.email ?? savedAddr.email ?? activeSession.user?.email ?? '',
        address: formAddr.address ?? formAddr.address1 ?? savedAddr.address ?? '',
        landmark: formAddr.landmark ?? formAddr.address2 ?? savedAddr.landmark ?? '',
        city: formAddr.city ?? savedAddr.city ?? '',
        state: formAddr.state ?? formAddr.province ?? savedAddr.state ?? '',
        pincode: formAddr.pincode ?? formAddr.zip_code ?? formAddr.zip ?? savedAddr.pincode ?? '',
        mobile_no: formAddr.mobile_no ?? formAddr.phone ?? savedProfile?.mobile_no ?? activeSession.user?.mobile_no ?? ''
    };

    const normalizedShipping = await normalizeShippingAddress(activeSession, mergedRawShipping);
    const sealedShippingToken = createShippingToken(normalizedShipping);

    const lineItems = items.map(item => {
        const properties = [];
        if (item.size_name) {
            properties.push({ name: 'Size', value: String(item.size_name) });
        }
        // Underscore-prefixed properties stay hidden on Shopify Checkout UI while traveling in webhooks
        properties.push({ name: '_cb_product_id', value: String(item.product_id) });
        properties.push({ name: '_cb_size_id', value: String(item.size_id || 0) });
        if (item.product_slug) {
            properties.push({ name: '_cb_slug', value: String(item.product_slug).slice(0, 240) });
        }

        return {
            title: String(item.product_name).slice(0, 250),
            price: Number(item.price).toFixed(2),
            quantity: Number(item.qty) || 1,
            sku: `${item.product_id}-${item.size_id || 0}`,
            requires_shipping: true,
            taxable: true,
            properties
        };
    });

    const draftOrderPayload = {
        draft_order: {
            line_items: lineItems,
            note: `CartBridge Live Checkout | Source: ${session.storeUrl}`,
            tags: 'CartBridge',
            note_attributes: [
                { name: '_cb_session', value: latestSessionToken },
                { name: '_cb_shipping', value: sealedShippingToken },
                { name: '_cb_store_url', value: session.storeUrl },
                { name: '_cb_payment_mode', value: paymentMode }
            ],
            shipping_address: {
                first_name: normalizedShipping.first_name,
                last_name: normalizedShipping.last_name,
                address1: normalizedShipping.address,
                address2: normalizedShipping.landmark || '',
                city: normalizedShipping.city,
                province: normalizedShipping.state,
                zip: normalizedShipping.pincode,
                country: 'India',
                phone: normalizedShipping.mobile_no
            }
        }
    };

    if (normalizedShipping.email && normalizedShipping.email.includes('@')) {
        draftOrderPayload.draft_order.email = normalizedShipping.email;
    }

    const res = await shopifyAdminRequest(
        merchantConfig.shopify_store,
        merchantConfig.shopify_token,
        'POST',
        'draft_orders.json',
        draftOrderPayload
    );

    const draftOrder = res.data?.draft_order;
    if (!draftOrder || !draftOrder.invoice_url) {
        throw new HttpError(502, 'Shopify created the draft order, but did not return an invoice_url.');
    }

    return {
        success: true,
        draft_order_id: draftOrder.id,
        name: draftOrder.name,
        invoice_url: draftOrder.invoice_url,
        subtotal_price: draftOrder.subtotal_price,
        total_price: draftOrder.total_price,
        currency: draftOrder.currency,
        items_count: cartResult.cart.total_units,
        session_token: latestSessionToken
    };
}

/**
 * Verifies Shopify X-Shopify-Hmac-Sha256 against one or more candidate secrets.
 */
function verifyShopifyWebhookHmac(rawBodyBuffer, hmacHeader, secrets = []) {
    const validSecrets = secrets.map(s => String(s || '').trim()).filter(Boolean);
    if (validSecrets.length === 0) {
        throw new HttpError(500, 'No Shopify webhook secret configured for HMAC verification.');
    }
    if (!hmacHeader || typeof hmacHeader !== 'string') {
        throw new HttpError(401, 'Missing X-Shopify-Hmac-Sha256 header.');
    }

    let providedBuf;
    try {
        providedBuf = Buffer.from(hmacHeader.trim(), 'base64');
    } catch {
        throw new HttpError(401, 'Malformed Shopify HMAC header.');
    }

    for (const secret of validSecrets) {
        const computedBuf = crypto.createHmac('sha256', secret).update(rawBodyBuffer).digest();
        if (computedBuf.length === providedBuf.length && crypto.timingSafeEqual(computedBuf, providedBuf)) {
            return true;
        }
    }

    throw new HttpError(401, 'Invalid Shopify webhook HMAC signature.');
}

/**
 * Verifies a Shopify App Proxy HMAC-SHA256 `signature` query parameter with constant-time comparison,
 * optional timestamp freshness window (anti-replay), and merchant shop binding.
 */
function verifyShopifyAppProxyHmac(queryParams = {}, secrets = [], options = {}) {
    const signature = String(queryParams?.signature || '').trim().toLowerCase();
    if (!signature || !/^[a-f0-9]{64}$/.test(signature)) {
        throw new HttpError(403, 'Forbidden: invalid or missing Shopify App Proxy signature', {
            code: 'INVALID_APP_PROXY_SIGNATURE'
        });
    }

    const validSecrets = (Array.isArray(secrets) ? secrets : [secrets])
        .map(s => String(s || '').trim())
        .filter(Boolean);
    if (validSecrets.length === 0) {
        throw new HttpError(403, 'Forbidden: Shopify App Proxy signing secret is not configured for this store', {
            code: 'MISSING_APP_PROXY_SECRET'
        });
    }

    const maxAgeSeconds = Number(options.maxAgeSeconds || process.env.APP_PROXY_MAX_AGE_SECONDS || 300);
    if (queryParams.timestamp !== undefined && String(queryParams.timestamp).trim() !== '') {
        const ts = Number(queryParams.timestamp);
        const nowSec = Math.floor(Date.now() / 1000);
        if (!Number.isFinite(ts) || ts <= 0 || Math.abs(nowSec - ts) > maxAgeSeconds) {
            throw new HttpError(403, 'Forbidden: expired Shopify App Proxy timestamp', {
                code: 'EXPIRED_APP_PROXY_TIMESTAMP'
            });
        }
    } else if (options.requireTimestamp || process.env.REQUIRE_APP_PROXY_TIMESTAMP === '1') {
        throw new HttpError(403, 'Forbidden: missing Shopify App Proxy timestamp', {
            code: 'MISSING_APP_PROXY_TIMESTAMP'
        });
    }

    if (queryParams.shop && options.authorizedStore) {
        const allowedSet = buildAllowedHostSet(options.authorizedStore, options.allowedDomains || []);
        let queryShop = normalizeHostIdentifier(queryParams.shop);
        if (!queryShop) {
            try {
                queryShop = normalizeShopifyDomain(queryParams.shop);
            } catch {
                queryShop = '';
            }
        }
        if (!queryShop || (allowedSet.size > 0 && !allowedSet.has(queryShop))) {
            throw new HttpError(403, 'Forbidden: Shopify App Proxy shop does not match this store_key', {
                code: 'APP_PROXY_SHOP_MISMATCH'
            });
        }
    }

    const sortedPairs = Object.keys(queryParams)
        .filter(k => k !== 'signature')
        .map((k) => {
            const rawVal = queryParams[k];
            const val = Array.isArray(rawVal) ? rawVal.join(',') : (rawVal ?? '');
            return `${k}=${val}`;
        })
        .sort()
        .join('');

    const providedBuf = Buffer.from(signature, 'hex');
    for (const secret of validSecrets) {
        const computedBuf = crypto.createHmac('sha256', secret).update(sortedPairs).digest();
        if (computedBuf.length === providedBuf.length && crypto.timingSafeEqual(computedBuf, providedBuf)) {
            return true;
        }
    }

    throw new HttpError(403, 'Forbidden: invalid Shopify App Proxy HMAC signature', {
        code: 'INVALID_APP_PROXY_SIGNATURE'
    });
}

function getNoteAttribute(order, name) {
    const attrs = Array.isArray(order?.note_attributes) ? order.note_attributes : [];
    const found = attrs.find(a => a && a.name === name);
    return found ? String(found.value || '') : '';
}

function getLineProperty(lineItem, name) {
    const props = Array.isArray(lineItem?.properties) ? lineItem.properties : [];
    const found = props.find(p => p && p.name === name);
    return found ? String(found.value || '') : '';
}

/**
 * Best-effort note/tag update on Shopify Order (requires optional `write_orders` scope).
 */
async function annotateShopifyOrderBestEffort(merchantConfig, shopifyOrderId, noteAppend, extraTag = 'Supplier-Placed') {
    if (!merchantConfig?.shopify_store || !merchantConfig?.shopify_token || !shopifyOrderId) return;
    try {
        await shopifyAdminRequest(
            merchantConfig.shopify_store,
            merchantConfig.shopify_token,
            'PUT',
            `orders/${shopifyOrderId}.json`,
            {
                order: {
                    id: shopifyOrderId,
                    tags: `CartBridge, ${extraTag}`,
                    note: noteAppend
                }
            }
        );
    } catch {
        // Ignore if app token does not have `write_orders` scope
    }
}

/**
 * Processes an incoming Shopify `orders/create` webhook:
 * Verifies HMAC -> extracts shopper session & shipping details -> places COD order on source store.
 */
async function handleShopifyOrderWebhook(rawBodyBuffer, headers = {}, query = {}, options = {}) {
    let merchantConfig = { store_key: '', shopify_store: '', shopify_token: '', webhook_secret: '' };
    if (query.store_key) {
        merchantConfig = resolveMerchantConfig({ storeKey: query.store_key, deferDomainBinding: true });
    } else {
        merchantConfig = resolveMerchantConfig({ query, deferDomainBinding: true });
    }

    const access = await verifyStoreAccess(merchantConfig.shopify_store, merchantConfig.store_key);
    if (!access.allowed) {
        throw new HttpError(403, access.message || 'This store has been suspended or deleted.', { code: access.code || 'STORE_DISABLED' });
    }
    merchantConfig = applyMerchantAccessOverrides(merchantConfig, access);

    const candidateSecrets = [
        merchantConfig.webhook_secret,
        process.env.SHOPIFY_WEBHOOK_SECRET,
        process.env.SHOPIFY_API_SECRET,
        process.env.SHOPIFY_CLIENT_SECRET
    ].filter(Boolean);

    verifyShopifyWebhookHmac(rawBodyBuffer, headers['x-shopify-hmac-sha256'], candidateSecrets);

    let order;
    try {
        order = JSON.parse(rawBodyBuffer.toString('utf8'));
    } catch {
        throw new HttpError(400, 'Invalid JSON body in Shopify webhook.');
    }

    const shopifyOrderId = order?.id;
    const checkoutKeyId = order?.checkout_id || order?.checkout_token || '';
    const shopPrefix = String(merchantConfig.shopify_store || 'default').toLowerCase();
    const lockKeys = [
        shopifyOrderId ? `${shopPrefix}:order:${shopifyOrderId}` : '',
        checkoutKeyId ? `${shopPrefix}:checkout:${checkoutKeyId}` : '',
        shopifyOrderId ? String(shopifyOrderId) : ''
    ].filter(Boolean);

    // Atomic synchronous idempotency check (must run before ANY async call)
    for (const k of lockKeys) {
        if (processedOrders.has(k)) {
            return {
                status: 'duplicate_ignored',
                shopify_order_id: shopifyOrderId,
                message: 'Webhook already processed.'
            };
        }
        if (inFlightOrders.has(k)) {
            return {
                status: 'duplicate_ignored',
                shopify_order_id: shopifyOrderId,
                in_flight: true,
                message: 'Order relay is already in progress for this Shopify order.'
            };
        }
    }

    const sealedSession = getNoteAttribute(order, '_cb_session');
    if (!sealedSession) {
        return {
            status: 'ignored',
            shopify_order_id: shopifyOrderId,
            reason: 'Order has no _cb_session note_attribute (not a CartBridge checkout).'
        };
    }

    let decodedSession;
    try {
        decodedSession = decodeSessionToken(sealedSession);
    } catch (err) {
        return {
            status: 'failed_invalid_session',
            shopify_order_id: shopifyOrderId,
            error: err.message
        };
    }

    const runPlacement = async () => {
        // Restart-safe Shopify Order tag check (prevents double placement across container restarts)
        if (await checkShopifyOrderAlreadyPlaced(merchantConfig, shopifyOrderId)) {
            const dupRes = {
                status: 'duplicate_ignored',
                shopify_order_id: shopifyOrderId,
                message: 'Shopify order is already marked Supplier-Placed.'
            };
            markOrderProcessed(lockKeys, dupRes);
            return dupRes;
        }

        const requestedMode = (getNoteAttribute(order, '_cb_payment_mode') || 'cod').toLowerCase();
        const financialStatus = String(order.financial_status || '').toLowerCase();

        // Prevent double-charging if customer paid online via Shopify Checkout while COD-only mode is active
        if (financialStatus === 'paid' && requestedMode === 'cod') {
            const res = {
                status: 'deferred_prepaid',
                shopify_order_id: shopifyOrderId,
                shopify_order_name: order.name,
                message: 'Shopify order is already paid online; skipping source store COD placement to avoid charging cash twice (Prepaid Phase 2 slot).'
            };
            markOrderProcessed(lockKeys, res);
            annotateShopifyOrderBestEffort(
                merchantConfig,
                shopifyOrderId,
                `${order.note ? order.note + '\n' : ''}[CartBridge] Paid online on Shopify — COD skipped (awaiting Prepaid Phase 2 / manual fulfillment).`,
                'CartBridge-Prepaid-Pending'
            ).catch(() => {});
            return res;
        }

        const expectedItems = (Array.isArray(order.line_items) ? order.line_items : []).map(li => ({
            product_id: Number(getLineProperty(li, '_cb_product_id')) || null,
            size_id: Number(getLineProperty(li, '_cb_size_id')) || 0,
            size_name: getLineProperty(li, 'Size') || '',
            slug: getLineProperty(li, '_cb_slug') || '',
            qty: Number(li.quantity) || 1
        })).filter(i => i.product_id || i.slug);

        const sealedShipping = getNoteAttribute(order, '_cb_shipping');
        let fallbackShipping = null;
        if (sealedShipping) {
            try {
                fallbackShipping = decodeShippingToken(sealedShipping);
            } catch {
                fallbackShipping = null;
            }
        }

        const sAddr = order.shipping_address || order.billing_address || {};
        const hasRealShopifyAddress = Boolean(sAddr.address1 && (sAddr.city || sAddr.zip));

        if (!hasRealShopifyAddress && !fallbackShipping) {
            try {
                const savedProfile = await getSavedAddress(decodedSession);
                if (savedProfile?.address) {
                    fallbackShipping = {
                        ...savedProfile.address,
                        mobile_no: savedProfile.mobile_no || decodedSession.user?.mobile_no || ''
                    };
                }
            } catch {
                fallbackShipping = null;
            }
        }

        const fb = fallbackShipping || {};
        const shippingAddress = hasRealShopifyAddress
            ? {
                first_name: sAddr.first_name || order.customer?.first_name || fb.first_name || '',
                last_name: sAddr.last_name || order.customer?.last_name || fb.last_name || '',
                name: sAddr.name || '',
                email: order.email || order.contact_email || order.customer?.email || fb.email || '',
                address: sAddr.address1 || fb.address || '',
                landmark: sAddr.address2 || fb.landmark || '',
                city: sAddr.city || fb.city || '',
                state: sAddr.province || sAddr.province_code || fb.state || '',
                pincode: sAddr.zip || fb.pincode || '',
                phone: sAddr.phone || order.phone || order.customer?.phone || fb.mobile_no || ''
            }
            : {
                first_name: fb.first_name || sAddr.first_name || order.customer?.first_name || '',
                last_name: fb.last_name || sAddr.last_name || order.customer?.last_name || '',
                name: sAddr.name || '',
                email: fb.email || order.email || order.contact_email || order.customer?.email || '',
                address: fb.address || '',
                landmark: fb.landmark || '',
                city: fb.city || '',
                state: fb.state || '',
                pincode: fb.pincode || '',
                phone: fb.mobile_no || sAddr.phone || order.phone || order.customer?.phone || ''
            };

        try {
            const placed = await placeSourceOrder(decodedSession, {
                shippingAddress,
                paymentMode: 'cod',
                expectedItems
            });

            const result = {
                status: 'placed',
                shopify_order_id: shopifyOrderId,
                shopify_order_name: order.name,
                source_store: decodedSession.storeUrl,
                payment_mode: 'cod',
                source_message: placed.message,
                source_response: placed.source_response
            };
            markOrderProcessed(lockKeys, result);

            // Fire annotation asynchronously so Shopify webhook ack doesn't block
            annotateShopifyOrderBestEffort(
                merchantConfig,
                shopifyOrderId,
                `${order.note ? order.note + '\n' : ''}[CartBridge] Placed COD order on ${decodedSession.storeUrl} for shopper ${decodedSession.user?.mobile_no || ''}.`,
                'Supplier-Placed'
            ).catch(() => {});

            return result;
        } catch (err) {
            const failResult = {
                status: 'source_order_failed',
                shopify_order_id: shopifyOrderId,
                shopify_order_name: order.name,
                source_store: decodedSession.storeUrl,
                error: err.message
            };
            // Cache business/client rejection so Shopify retries don't place duplicates later
            if (err.statusCode && err.statusCode < 500) {
                markOrderProcessed(lockKeys, failResult);
            }
            annotateShopifyOrderBestEffort(
                merchantConfig,
                shopifyOrderId,
                `${order.note ? order.note + '\n' : ''}[CartBridge] Failed to place order on ${decodedSession.storeUrl}: ${err.message}`,
                'CartBridge-Failed'
            ).catch(() => {});
            return failResult;
        }
    };

    const executionPromise = runPlacement().finally(() => {
        for (const k of lockKeys) {
            if (inFlightOrders.get(k) === executionPromise) {
                inFlightOrders.delete(k);
            }
        }
    });
    // Prevent unhandled rejection if caller timed out fastAckTimeoutMs first
    executionPromise.catch(() => {});

    for (const k of lockKeys) {
        inFlightOrders.set(k, executionPromise);
    }

    const fastAckMs = Number(options.fastAckTimeoutMs) || 0;
    if (fastAckMs > 0) {
        let timer;
        const result = await Promise.race([
            executionPromise.finally(() => clearTimeout(timer)),
            new Promise((resolve) => {
                timer = setTimeout(() => {
                    resolve({
                        status: 'accepted_processing',
                        shopify_order_id: shopifyOrderId,
                        shopify_order_name: order.name,
                        message: 'Webhook accepted; source order placement continuing safely in background.'
                    });
                }, fastAckMs);
            })
        ]);
        return result;
    }

    return await executionPromise;
}

/**
 * Queries Shopify shop metadata and granted Admin API access scopes.
 */
async function inspectShopifyAccessScopes(shopifyStore, shopifyToken) {
    const shopRes = await shopifyAdminRequest(shopifyStore, shopifyToken, 'GET', 'shop.json');
    const shop = shopRes.data?.shop || {};

    let scopes = [];
    try {
        const scopeRes = await shopifyAdminRequest(
            shopifyStore,
            shopifyToken,
            'GET',
            'oauth/access_scopes.json'
        );
        scopes = (scopeRes.data?.access_scopes || []).map(s => s.handle);
    } catch {
        scopes = [];
    }

    const hasDraftOrders = scopes.includes('write_draft_orders');
    const hasReadOrders = scopes.includes('read_orders') || scopes.includes('write_orders');
    const hasWriteOrders = scopes.includes('write_orders');
    const missingScopes = [
        ...(!hasDraftOrders ? ['write_draft_orders'] : []),
        ...(!hasReadOrders ? ['read_orders'] : [])
    ];

    return {
        shop,
        scopes,
        hasDraftOrders,
        hasReadOrders,
        hasWriteOrders,
        readyForCheckout: hasDraftOrders && hasReadOrders,
        missingScopes
    };
}

/**
 * Registers one canonical `orders/create` webhook on Shopify and deletes stale/duplicate
 * CartBridge `/api/webhooks/shopify/orders-create` webhooks on that store.
 */
async function syncShopifyOrderWebhook({
    shopify_store,
    shopify_token,
    webhook_secret = '',
    callback_base_url = '',
    webhook_store_key = '',
    has_read_orders = false
}) {
    let webhookStatus = 'skipped_missing_read_orders_scope';
    let webhookAddress = '';
    if (!has_read_orders) {
        return { webhookStatus, webhookAddress };
    }
    if (!webhook_secret) {
        return { webhookStatus: 'needs_webhook_secret', webhookAddress };
    }
    if (!callback_base_url || !webhook_store_key) {
        return { webhookStatus: 'skipped_missing_callback_url', webhookAddress };
    }

    webhookAddress = `${callback_base_url.replace(/\/$/, '')}/api/webhooks/shopify/orders-create?store_key=${encodeURIComponent(webhook_store_key)}`;
    try {
        const existing = await shopifyAdminRequest(shopify_store, shopify_token, 'GET', 'webhooks.json');
        const allWebhooks = existing.data?.webhooks || [];
        const cbOrderWebhooks = allWebhooks.filter(
            w => w.topic === 'orders/create' && String(w.address || '').includes('/api/webhooks/shopify/orders-create')
        );
        const exactMatch = cbOrderWebhooks.find(w => w.address === webhookAddress);

        for (const wh of cbOrderWebhooks) {
            if (exactMatch && wh.id === exactMatch.id) continue;
            try {
                await shopifyAdminRequest(shopify_store, shopify_token, 'DELETE', `webhooks/${wh.id}.json`);
            } catch {
                // Best-effort cleanup
            }
        }

        if (exactMatch) {
            webhookStatus = 'already_registered';
        } else {
            await shopifyAdminRequest(shopify_store, shopify_token, 'POST', 'webhooks.json', {
                webhook: {
                    topic: 'orders/create',
                    address: webhookAddress,
                    format: 'json'
                }
            });
            webhookStatus = 'registered';
        }
    } catch (err) {
        webhookStatus = `failed: ${err.message}`;
    }

    return { webhookStatus, webhookAddress };
}

/**
 * Verifies updated store settings (source_url, optional shpat_/shpss_, callback URL),
 * seals encrypted runtime overrides, and keeps the store's `store_key` unchanged.
 */
async function verifyAndPrepareStoreEdit({
    existingStore,
    store_name,
    shopify_domain,
    source_url,
    allowed_domains,
    shopify_token = '',
    webhook_secret,
    callback_base_url,
    public_server_url,
    fallback_callback_base = ''
}) {
    const baseKey = existingStore?.details?.active_config_key || existingStore?.store_key;
    const baseConfig = decodeStoreKey(baseKey);
    const nextSourceUrl = (source_url !== undefined && String(source_url).trim())
        ? normalizeUrl(source_url)
        : normalizeUrl(existingStore.source_url || baseConfig.source_url);
    const nextToken = (shopify_token !== undefined && String(shopify_token).trim())
        ? String(shopify_token).trim()
        : baseConfig.shopify_token;
    const nextSecret = (webhook_secret !== undefined && String(webhook_secret).trim() !== '')
        ? String(webhook_secret).trim()
        : (baseConfig.webhook_secret || '');

    const hasExplicitUrl = public_server_url !== undefined || callback_base_url !== undefined;
    const rawPublicUrl = public_server_url !== undefined ? public_server_url : callback_base_url;
    const savedPublicServerUrl = hasExplicitUrl
        ? normalizePublicServerUrl(rawPublicUrl, { allowEmpty: true })
        : normalizePublicServerUrl(existingStore?.public_server_url || existingStore?.details?.public_server_url || '', { allowEmpty: true });
    const effectiveWebhookBase = savedPublicServerUrl
        || normalizePublicServerUrl(fallback_callback_base, { allowEmpty: true });

    let prevShop = existingStore.shopify_domain || baseConfig.shopify_store;
    try {
        prevShop = normalizeShopifyDomain(prevShop);
    } catch {
        prevShop = String(prevShop || '').trim().toLowerCase();
    }

    const shopifyDomain = (shopify_domain !== undefined && String(shopify_domain).trim())
        ? normalizeShopifyDomain(shopify_domain)
        : prevShop;

    if (!shopifyDomain) {
        throw new HttpError(400, 'Shopify Store Domain is required.');
    }

    if (shopifyDomain !== prevShop) {
        const taken = await isShopifyDomainTakenByOtherStore(shopifyDomain, existingStore.id);
        if (taken) {
            throw new HttpError(409, `Another store is already connected with Shopify domain "${shopifyDomain}".`);
        }
    }

    if (!nextToken || !nextToken.startsWith('shpat_')) {
        throw new HttpError(400, "Invalid Shopify token format. Shopify Admin API access tokens must start with 'shpat_'.");
    }

    const cats = await getCategories(nextSourceUrl, { bypassCache: true });
    if (!Array.isArray(cats) || cats.length === 0) {
        throw new HttpError(400, `Could not load catalog categories from ${nextSourceUrl}. Verify this is a supported storefront.`);
    }

    const {
        shop,
        scopes,
        hasReadOrders,
        readyForCheckout,
        missingScopes
    } = await inspectShopifyAccessScopes(shopifyDomain, nextToken);

    const canonicalShop = shop.myshopify_domain ? normalizeShopifyDomain(shop.myshopify_domain) : shopifyDomain;
    const shopChanged = Boolean(canonicalShop && prevShop && canonicalShop !== prevShop);
    if (shopChanged) {
        const takenCanonical = await isShopifyDomainTakenByOtherStore(canonicalShop, existingStore.id);
        if (takenCanonical) {
            throw new HttpError(409, `Another store is already connected with Shopify domain "${canonicalShop}".`);
        }
        // Best-effort cleanup of CartBridge orders/create webhook from the previous store before migrating
        await removeShopifyWebhooksBestEffort(existingStore.store_key, existingStore.details?.active_config_key || '');
    }

    const requestedAllowed = allowed_domains !== undefined
        ? allowed_domains
        : (existingStore?.details?.allowed_domains || []);
    const cleanedAllowedList = (Array.isArray(requestedAllowed)
        ? requestedAllowed
        : String(requestedAllowed || '').split(/[\s,;]+/))
        .map(d => String(d || '').trim().toLowerCase())
        .filter(d => d && (!shopChanged || d !== prevShop));

    const mergedAllowedDomains = normalizeAllowedDomains(
        [canonicalShop, shop.domain || '', ...cleanedAllowedList],
        canonicalShop
    );

    const { webhookStatus, webhookAddress } = await syncShopifyOrderWebhook({
        shopify_store: canonicalShop,
        shopify_token: nextToken,
        webhook_secret: nextSecret,
        callback_base_url: effectiveWebhookBase,
        webhook_store_key: existingStore.store_key,
        has_read_orders: hasReadOrders
    });

    const activeConfigKey = createStoreKey({
        source_url: nextSourceUrl,
        shopify_store: canonicalShop,
        shopify_token: nextToken,
        webhook_secret: nextSecret,
        allowed_domains: mergedAllowedDomains
    });

    return {
        store_name: (store_name !== undefined && String(store_name).trim()) ? String(store_name).trim() : existingStore.store_name,
        source_url: nextSourceUrl,
        shopify_domain: canonicalShop,
        shopify_shop_name: shop.name || canonicalShop,
        public_server_url: savedPublicServerUrl,
        detailsPatch: {
            currency: shop.currency || existingStore.details?.currency || '',
            categories_found: cats.length,
            allowed_domains: mergedAllowedDomains,
            public_server_url: savedPublicServerUrl,
            webhook_status: webhookStatus,
            webhook_address: webhookAddress || existingStore.details?.webhook_address || '',
            granted_scopes: scopes,
            ready_for_checkout: readyForCheckout,
            missing_scopes: missingScopes,
            token_error: null,
            scopes_checked_at: new Date().toISOString(),
            active_config_key: activeConfigKey
        }
    };
}

/**
 * Verifies merchant credentials, checks Shopify scopes, optionally auto-registers the
 * `orders/create` webhook, and mints a stateless `cb_key_v1_...` token.
 */
async function verifyMerchantSetupAndGenerateKey({
    source_url,
    shopify_store,
    shopify_token,
    allowed_domains = [],
    webhook_secret = '',
    callback_base_url = '',
    public_server_url,
    fallback_callback_base = ''
}) {
    const rawServerUrl = public_server_url !== undefined ? public_server_url : callback_base_url;
    const cleanPublicServerUrl = normalizePublicServerUrl(rawServerUrl, { allowEmpty: true });
    const effectiveWebhookBase = cleanPublicServerUrl
        || normalizePublicServerUrl(fallback_callback_base, { allowEmpty: true });

    const cleanStoreKey = createStoreKey({
        source_url,
        shopify_store,
        shopify_token,
        allowed_domains,
        webhook_secret
    });

    const config = resolveMerchantConfig({ storeKey: cleanStoreKey, deferDomainBinding: true });

    // 1. Verify source store
    const cats = await getCategories(config.source_url, { bypassCache: true });
    if (!Array.isArray(cats) || cats.length === 0) {
        throw new HttpError(400, `Could not load catalog categories from ${config.source_url}. Verify this is a supported storefront.`);
    }

    // 2. Verify Shopify token format
    if (!config.shopify_token || !config.shopify_token.startsWith('shpat_')) {
        throw new HttpError(
            400,
            "Invalid Shopify token format. Shopify Admin API access tokens must start with 'shpat_'. It appears you pasted the App Client ID / API Key instead. In Shopify Admin -> Settings -> Apps and sales channels -> Develop apps -> [Your App] -> API credentials, click 'Install app' to generate and reveal your Admin API access token (starts with shpat_)."
        );
    }

    // 3. Verify Shopify shop + access scopes
    const {
        shop,
        scopes,
        hasReadOrders,
        readyForCheckout,
        missingScopes
    } = await inspectShopifyAccessScopes(config.shopify_store, config.shopify_token);

    const canonicalShop = shop.myshopify_domain || config.shopify_store;
    const mergedAllowedDomains = normalizeAllowedDomains(
        [canonicalShop, shop.domain || '', ...(config.allowed_domains || [])],
        canonicalShop
    );
    const finalStoreKey = (canonicalShop !== config.shopify_store || mergedAllowedDomains.length > 1)
        ? createStoreKey({
            source_url: config.source_url,
            shopify_store: canonicalShop,
            shopify_token: config.shopify_token,
            webhook_secret: config.webhook_secret,
            allowed_domains: mergedAllowedDomains
        })
        : cleanStoreKey;

    // 4. Auto-register single canonical `orders/create` webhook and deduplicate stale CartBridge webhooks
    const { webhookStatus, webhookAddress } = await syncShopifyOrderWebhook({
        shopify_store: canonicalShop,
        shopify_token: config.shopify_token,
        webhook_secret,
        callback_base_url: effectiveWebhookBase,
        webhook_store_key: finalStoreKey,
        has_read_orders: hasReadOrders
    });

    return {
        success: true,
        store_key: finalStoreKey,
        source_store: config.source_url,
        categories_found: cats.length,
        shopify_shop_name: shop.name || config.shopify_store,
        shopify_domain: canonicalShop,
        allowed_domains: mergedAllowedDomains,
        shopify_currency: shop.currency || '',
        public_server_url: cleanPublicServerUrl || effectiveWebhookBase,
        granted_scopes: scopes,
        ready_for_checkout: readyForCheckout,
        missing_scopes: missingScopes,
        webhook_status: webhookStatus,
        webhook_address: webhookAddress
    };
}

/**
 * Best-effort cleanup of CartBridge `orders/create` webhooks from Shopify when deleting a store.
 */
async function removeShopifyWebhooksBestEffort(storeKey, overrideAuthKey = '') {
    if (!storeKey) return { removed: 0 };
    try {
        const config = decodeStoreKey(overrideAuthKey || storeKey);
        if (!config.shopify_store || !config.shopify_token) return { removed: 0 };

        const existing = await shopifyAdminRequest(config.shopify_store, config.shopify_token, 'GET', 'webhooks.json');
        const webhooks = existing.data?.webhooks || [];
        const encodedKey = encodeURIComponent(storeKey);
        const targets = webhooks.filter(w =>
            w.topic === 'orders/create' &&
            typeof w.address === 'string' &&
            w.address.includes('/api/webhooks/shopify/orders-create') &&
            (w.address.includes(encodedKey) || w.address.includes(storeKey))
        );

        let removed = 0;
        for (const wh of targets) {
            try {
                await shopifyAdminRequest(config.shopify_store, config.shopify_token, 'DELETE', `webhooks/${wh.id}.json`);
                removed++;
            } catch {
                // Ignore per-webhook deletion failure
            }
        }
        return { removed };
    } catch {
        return { removed: 0 };
    }
}

async function sendWhatsAppOrderConfirmation(storeDetails, orderInfo = {}) {
    if (!storeDetails?.whatsapp_enabled) return { skipped: true, reason: 'disabled' };
    const phoneId = String(storeDetails.whatsapp_phone_number_id || '').trim();
    const token = String(storeDetails.whatsapp_access_token || '').trim();
    if (!phoneId || !token) return { skipped: true, reason: 'missing_credentials' };

    const rawPhone = String(orderInfo.phone || '').replace(/\D/g, '');
    if (rawPhone.length < 10) return { skipped: true, reason: 'invalid_phone' };
    const toPhone = rawPhone.length === 10 ? `91${rawPhone}` : rawPhone;

    const storeName = orderInfo.storeName || 'us';
    const orderId = orderInfo.orderId || '';
    const isCancel = orderInfo.type === 'cancelled';
    const text = isCancel
        ? `*Your order has been cancelled.*\n\nHello,\n\nYour order #${orderId} with *${storeName}* has been successfully cancelled as requested.\n\nIf you have already made a payment, the refund will be processed as per our refund policy.\nThank you for considering *${storeName}*. We hope to serve you again in the future.\n\n*Team ${storeName}*`
        : `*Your order has been placed successfully!*\n\nHello,\nThank you for shopping with *${storeName}*. Your order #${orderId} has been confirmed and is being processed.\n\nWe’ll notify you when your order is shipped and provide updates on its delivery status. Thank you for choosing *${storeName}*. We appreciate your business!\n\n*Team ${storeName}*`;

    try {
        await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(phoneId)}/messages`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                messaging_product: 'whatsapp',
                to: toPhone,
                type: 'text',
                text: { body: text }
            }),
            signal: AbortSignal.timeout(5000)
        });
        return { sent: true };
    } catch {
        return { sent: false };
    }
}

module.exports = {
    shopifyAdminRequest,
    inspectShopifyAccessScopes,
    createShopifyDraftCheckout,
    verifyShopifyWebhookHmac,
    verifyShopifyAppProxyHmac,
    handleShopifyOrderWebhook,
    verifyMerchantSetupAndGenerateKey,
    verifyAndPrepareStoreEdit,
    syncShopifyOrderWebhook,
    removeShopifyWebhooksBestEffort,
    sendWhatsAppOrderConfirmation
};

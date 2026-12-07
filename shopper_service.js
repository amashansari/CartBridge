/**
 * CartBridge Live Shopper & Order Service
 *
 * Handles live OTP login, cart actions, saved addresses, past orders,
 * and extensible order placement (COD now, Prepaid-ready architecture)
 * against ANY target source catalog store URL without storing data locally.
 */

const https = require('https');
const { dynamicApiRequest, createTtlCache } = require('./client');
const { getProductDetail } = require('./product');
const {
    HttpError,
    normalizeUrl,
    compactUser,
    createSessionToken,
    decodeSessionToken
} = require('./store_key');

const postalHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15000,
    maxSockets: 16,
    maxFreeSockets: 4
});

const pincodeCache = createTtlCache({ ttlMs: 24 * 60 * 60 * 1000, maxSize: 1000 });

const CDN_ROOT = 'https://cdn.cartpe.in/';
const CDN_ORDER_THUMB = 'https://cdn.cartpe.in/images/gallery_sm/';

/**
 * Normalizes a 10-digit Indian mobile number, optionally stripping +91 or leading 0.
 * Returns null if invalid when `strict` is false.
 */
function normalizeIndianMobile(input, strict = true) {
    const digits = String(input || '').replace(/\D/g, '');
    let candidate = digits;
    if (candidate.length === 12 && candidate.startsWith('91')) {
        candidate = candidate.slice(2);
    } else if (candidate.length === 11 && candidate.startsWith('0')) {
        candidate = candidate.slice(1);
    }

    if (/^[6-9]\d{9}$/.test(candidate)) {
        return candidate;
    }

    if (strict) {
        throw new HttpError(400, 'Please enter a valid 10-digit Indian mobile number (e.g. 9876543210).');
    }
    return null;
}

function resolveCartImageUrl(img) {
    if (!img) return null;
    const raw = String(img).trim();
    if (!raw) return null;
    if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
    return `${CDN_ROOT}${raw.replace(/^\/+/, '')}`;
}

function resolveOrderImageUrl(img) {
    if (!img) return null;
    const raw = String(img).trim();
    if (!raw) return null;
    if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
    if (raw.includes('/')) return `${CDN_ROOT}${raw.replace(/^\/+/, '')}`;
    return `${CDN_ORDER_THUMB}${raw}`;
}

/**
 * Resolves a session context from either an encrypted `cb_sess_v1_...` token or a storeUrl.
 */
function buildSessionContext({ sessionToken = '', storeUrl = '' } = {}) {
    const normalizedTargetStore = storeUrl ? normalizeUrl(storeUrl) : '';
    if (sessionToken) {
        const decoded = decodeSessionToken(sessionToken);
        if (decoded && decoded.storeUrl) {
            if (!normalizedTargetStore || decoded.storeUrl === normalizedTargetStore) {
                if (decoded.isAuthenticated) {
                    return {
                        ...decoded,
                        storeUrl: decoded.storeUrl || normalizedTargetStore
                    };
                }
                return decoded;
            }
            // Stale session token from a different source_url (e.g. store source_url was updated):
            // drop the old upstream token/cookies and start a clean guest session on the active store.
        }
    }

    return {
        storeUrl: normalizedTargetStore || normalizeUrl(process.env.SOURCE_STORE_URL || ''),
        token: '',
        user: null,
        cookies: {},
        isAuthenticated: false
    };
}

/**
 * Executes a source store API request with cookie propagation and auto token refresh.
 */
async function sourceAuthenticatedCall(session, endpoint, payload = {}, requestOptions = {}) {
    const nextSession = {
        storeUrl: session.storeUrl,
        token: session.token || '',
        user: session.user ? { ...session.user } : null,
        cookies: { ...(session.cookies || {}) },
        isAuthenticated: Boolean(session.isAuthenticated)
    };

    const makeBody = (tok) => {
        const out = { ...payload };
        if (tok) out.token = tok;
        if (nextSession.cookies?.cookie_set_uid && out.cookie_set_uid === undefined) {
            out.cookie_set_uid = nextSession.cookies.cookie_set_uid;
        }
        return out;
    };

    const transportOpts = {
        cookies: nextSession.cookies,
        bearerToken: nextSession.token || undefined,
        returnMeta: true,
        retryable: Boolean(requestOptions.retryable),
        retryOnNetwork: requestOptions.retryOnNetwork || undefined
    };

    let res = await dynamicApiRequest(
        nextSession.storeUrl,
        endpoint,
        makeBody(nextSession.token),
        false,
        transportOpts
    );

    if (res.setCookies && Object.keys(res.setCookies).length > 0) {
        nextSession.cookies = { ...nextSession.cookies, ...res.setCookies };
    }

    const msg = String(res.data?.message || '').toLowerCase();
    const needsRefresh = (res.status === 401 || msg.includes('token') || msg.includes('unauthenticated') || msg.includes('unauthorized'))
        && nextSession.user?.user_id
        && endpoint !== 'auth/regenerate-token';

    if (needsRefresh) {
        try {
            const regen = await dynamicApiRequest(
                nextSession.storeUrl,
                'auth/regenerate-token',
                { user_id: nextSession.user.user_id, token: nextSession.token },
                false,
                { cookies: nextSession.cookies, returnMeta: true, retryable: true }
            );
            if (regen.setCookies && Object.keys(regen.setCookies).length > 0) {
                nextSession.cookies = { ...nextSession.cookies, ...regen.setCookies };
            }
            const newToken = regen.data?.data?.token;
            if (newToken) {
                nextSession.token = newToken;
                if (regen.data?.data?.user) {
                    nextSession.user = compactUser(regen.data.data.user);
                }
                nextSession.isAuthenticated = Boolean(nextSession.token && nextSession.user?.user_id);

                res = await dynamicApiRequest(
                    nextSession.storeUrl,
                    endpoint,
                    makeBody(nextSession.token),
                    false,
                    {
                        cookies: nextSession.cookies,
                        bearerToken: nextSession.token,
                        returnMeta: true,
                        retryable: Boolean(requestOptions.retryable),
                        retryOnNetwork: requestOptions.retryOnNetwork || undefined
                    }
                );
                if (res.setCookies && Object.keys(res.setCookies).length > 0) {
                    nextSession.cookies = { ...nextSession.cookies, ...res.setCookies };
                }
            }
        } catch {
            // Leave original response for caller to handle 401 cleanly
        }
    }

    if (res.isTransientError || res.status >= 500 || res.status === 429) {
        throw new HttpError(503, res.error || 'Upstream service temporarily unavailable. Please try again shortly.');
    }

    const sealedSession = createSessionToken(nextSession);
    return {
        status: res.status,
        data: res.data,
        session: nextSession,
        session_token: sealedSession
    };
}

/**
 * Step 1 of OTP login: sends 4-digit SMS/WhatsApp OTP via source store.
 */
async function sendOtp(session, { mobile_no, resend = 0 }) {
    const cleanMobile = normalizeIndianMobile(mobile_no, true);
    const call = await sourceAuthenticatedCall(session, 'customer-send-otp', {
        mobile_no: cleanMobile,
        resend: Number(resend) ? 1 : 0
    }, { retryOnNetwork: 'pre_send' });

    const body = call.data || {};
    const ok = Boolean(body.success ?? body.status);
    if (!ok) {
        throw new HttpError(call.status >= 400 ? call.status : 400, body.message || 'Failed to send OTP');
    }

    return {
        success: true,
        mobile_no: cleanMobile,
        otp_sent: Boolean(body.otp_sent ?? true),
        otp_already_sent: Boolean(body.otp_allready_sent || body.otp_already_sent),
        message: body.otp_allready_sent
            ? 'OTP has already been sent to your WhatsApp/SMS.'
            : (body.message || 'OTP sent successfully.'),
        session_token: call.session_token
    };
}

/**
 * Step 2 of OTP login: verifies 4-digit OTP and seals authenticated cb_session token.
 */
async function verifyOtp(session, { mobile_no, otp }) {
    const cleanMobile = normalizeIndianMobile(mobile_no, true);
    const cleanOtp = String(otp || '').trim();
    if (!/^\d{4}$/.test(cleanOtp)) {
        throw new HttpError(400, 'Please enter a valid 4-digit OTP.');
    }

    const call = await sourceAuthenticatedCall(session, 'customer-check-otp', {
        mobile_no: cleanMobile,
        otp: cleanOtp
    }, { retryOnNetwork: 'pre_send' });

    const body = call.data || {};
    const ok = Boolean(body.success ?? body.status);
    const token = body.data?.token;
    const rawUser = body.data?.user;

    if (!ok || !token || !rawUser) {
        throw new HttpError(401, body.message || 'Invalid OTP. Please check and try again.');
    }

    const user = compactUser(rawUser);
    if (!user.mobile_no) user.mobile_no = cleanMobile;

    const authedSession = {
        storeUrl: call.session.storeUrl,
        token,
        user,
        cookies: call.session.cookies || {},
        isAuthenticated: true
    };

    const sealedSession = createSessionToken(authedSession);
    return {
        success: true,
        user,
        session: authedSession,
        session_token: sealedSession,
        message: body.message || 'Logged in successfully.'
    };
}

/**
 * Fetches live cart items & payment method availability from source store.
 */
async function getCart(session) {
    const call = await sourceAuthenticatedCall(session, 'my/cart', {}, { retryable: true });
    const body = call.data || {};
    if (body.status === false) {
        throw new HttpError(call.status >= 400 ? call.status : 400, body.message || 'Failed to load cart');
    }

    const d = body.data || {};
    const rawItems = Array.isArray(d.cart_items) ? d.cart_items : [];
    const items = rawItems.map(item => {
        const qty = Number(item.qty) || 1;
        const price = Number(item.price) || 0;
        return {
            id: item.cart_id,
            cart_id: item.cart_id,
            product_id: item.product_id || item.productId || item.id,
            product_slug: item.product_slug || item.slug || '',
            product_name: item.product_name || item.productName || 'Item',
            name: item.product_name || item.productName || 'Item',
            size_id: item.size_id || item.sizeId || 0,
            size_name: item.size_name || item.sizeName || '',
            qty,
            quantity: qty,
            price,
            line_total: Number((price * qty).toFixed(2)),
            is_stock: item.is_stock !== undefined ? Boolean(item.is_stock) : true,
            available_qty: Number(item.available_qty ?? 99),
            image_url: resolveCartImageUrl(item.image)
        };
    });

    const computedTotal = items.reduce((sum, i) => sum + i.line_total, 0);

    return {
        cart: {
            items,
            count: items.length,
            total_units: items.reduce((sum, i) => sum + i.qty, 0),
            total: Number(d.total ?? computedTotal) || computedTotal,
            total_old: Number(d.total_old ?? 0) || 0,
            shipping_charge: Number(d.shipping_charge ?? 0) || 0,
            payable_amount: Number(d.payable_amount ?? d.total ?? computedTotal) || computedTotal,
            payment_methods: {
                cod: Boolean(d.cod),
                prepaid: Boolean(d.prepaid),
                semi_cod: Boolean(d.semi_cod)
            }
        },
        session: call.session,
        session_token: call.session_token
    };
}

/**
 * Adds a product variant directly into the live source-store cart.
 */
async function addToCart(session, { product_id, slug, size_id, size_name, qty = 1, color = 0 }) {
    const cleanQty = Math.min(20, Math.max(1, parseInt(qty, 10) || 1));
    let resolvedProductId = product_id ? Number(product_id) : null;
    let resolvedSizeId = size_id !== undefined && size_id !== null && size_id !== '' ? Number(size_id) : null;

    if ((!resolvedProductId || resolvedSizeId === null) && slug) {
        const detail = await getProductDetail(slug, session.storeUrl);
        resolvedProductId = Number(detail.id);
        const variants = Array.isArray(detail.variants) ? detail.variants : [];
        const hasRealSizes = Array.isArray(detail.options) && detail.options.length > 0;
        if (resolvedSizeId === null) {
            if (!hasRealSizes) {
                resolvedSizeId = 0;
            } else if (size_name) {
                const matched = variants.find(
                    v => String(v.option1 || v.title || '').trim().toLowerCase() === String(size_name).trim().toLowerCase()
                );
                if (!matched) {
                    throw new HttpError(400, `Size "${size_name}" is not available for this product.`);
                }
                resolvedSizeId = Number(matched.id) || 0;
            } else {
                const firstAvail = variants.find(v => v.available) || variants[0];
                resolvedSizeId = Number(firstAvail?.id) || 0;
            }
        }
    }

    if (!resolvedProductId) {
        throw new HttpError(400, 'Missing product_id or slug to add to cart.');
    }

    const call = await sourceAuthenticatedCall(session, 'add-to-cart', {
        product_id: resolvedProductId,
        qty: cleanQty,
        type: 'add_to_cart',
        size_id: resolvedSizeId || 0,
        color: Number(color) || 0
    }, { retryOnNetwork: 'pre_send' });

    const body = call.data || {};
    if (!body.status) {
        throw new HttpError(400, body.message || 'Unable to add item to cart.');
    }

    const updated = await getCart(call.session);
    return {
        success: true,
        message: body.message || 'Product added to cart.',
        ...updated
    };
}

async function updateCartQty(session, { cart_id, qty }) {
    if (!cart_id) throw new HttpError(400, 'cart_id is required.');
    const cleanQty = Math.min(20, Math.max(1, parseInt(qty, 10) || 1));

    const call = await sourceAuthenticatedCall(session, 'update-cart-qty', {
        cart_id: Number(cart_id) || cart_id,
        qty: cleanQty
    }, { retryable: true });

    const body = call.data || {};
    if (!body.status) {
        const msg = body.available_qty !== undefined
            ? `Only ${body.available_qty} item(s) available in stock.`
            : (body.message || 'Failed to update cart quantity.');
        throw new HttpError(400, msg, { available_qty: body.available_qty });
    }

    const updated = await getCart(call.session);
    return {
        success: true,
        message: 'Cart updated.',
        ...updated
    };
}

async function removeCartItem(session, { cart_id }) {
    if (!cart_id) throw new HttpError(400, 'cart_id is required.');
    const ids = Array.isArray(cart_id) ? cart_id : [cart_id];

    const call = await sourceAuthenticatedCall(session, 'remove-cart', {
        add_to_cart_id: ids
    }, { retryable: true });

    const body = call.data || {};
    if (!body.status) {
        throw new HttpError(400, body.message || 'Failed to remove item from cart.');
    }

    const updated = await getCart(call.session);
    return {
        success: true,
        message: 'Item removed from cart.',
        ...updated
    };
}

/**
 * Fetches logged-in shopper's saved address from source store.
 */
async function getSavedAddress(session) {
    if (!session.isAuthenticated) {
        throw new HttpError(401, 'Please log in with OTP first.');
    }
    const call = await sourceAuthenticatedCall(session, 'get-address', {}, { retryable: true });
    const body = call.data || {};
    if (!body.status) {
        return { address: null, mobile_no: session.user?.mobile_no || '', session_token: call.session_token };
    }
    const a = body.data?.address || null;
    return {
        mobile_no: body.data?.mobile_no || session.user?.mobile_no || '',
        address: a ? {
            first_name: a.first_name || '',
            last_name: a.last_name || '',
            email: a.email || '',
            address: a.address || '',
            landmark: a.landmark || '',
            city: a.city || '',
            state: a.state || '',
            pincode: a.zip_code || a.pincode || ''
        } : null,
        session: call.session,
        session_token: call.session_token
    };
}

/**
 * Public India Post pincode fallback when source store get-geo-location requires login or is unavailable.
 */
function fetchPublicPostalPincode(cleanPin) {
    return new Promise((resolve) => {
        const req = https.get(
            `https://api.postalpincode.in/pincode/${cleanPin}`,
            { agent: postalHttpsAgent, timeout: 3500 },
            (res) => {
                let raw = '';
                res.on('data', chunk => { raw += chunk; });
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(raw);
                        const first = Array.isArray(parsed) ? parsed[0] : null;
                        const po = first?.Status === 'Success' && Array.isArray(first.PostOffice)
                            ? first.PostOffice[0]
                            : null;
                        if (po && (po.District || po.State)) {
                            return resolve({
                                city: String(po.District || po.Region || '').trim(),
                                state: String(po.State || '').trim()
                            });
                        }
                    } catch {
                        // Ignore malformed JSON
                    }
                    resolve(null);
                });
            }
        );
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
    });
}

/**
 * Resolves city/state from 6-digit Indian pincode via authenticated source store or public fallback.
 */
async function lookupPincode(storeUrl, pincode, session = null) {
    const cleanPin = String(pincode || '').replace(/\D/g, '');
    if (!/^\d{6}$/.test(cleanPin)) return null;

    const cached = pincodeCache.entries.get(cleanPin);
    if (cached && (Date.now() - cached.at < 24 * 60 * 60 * 1000)) {
        return cached.value;
    }

    const resolveUncached = async () => {
        if (session?.token) {
            try {
                const call = await sourceAuthenticatedCall(session, 'get-geo-location', { pincode: cleanPin }, { retryable: true });
                const d = call.data?.data;
                if (call.data?.status && d) {
                    const city = String(d.city || d.city_name || d.district || '').trim();
                    const state = String(d.state || d.state_name || '').trim();
                    if (city || state) {
                        return { city, state };
                    }
                }
            } catch {
                // Fall through to public postal lookup
            }
        }
        return await fetchPublicPostalPincode(cleanPin);
    };

    const result = await resolveUncached();
    // Avoid caching empty nulls so transient postal API blips recover on next try
    if (result && (result.city || result.state)) {
        if (pincodeCache.entries.size >= 1000) {
            const oldestKey = pincodeCache.entries.keys().next().value;
            pincodeCache.entries.delete(oldestKey);
        }
        pincodeCache.entries.set(cleanPin, { value: result, at: Date.now() });
    }
    return result;
}

/**
 * Fetches live past orders for the logged-in shopper.
 */
async function getPastOrders(session, { page = 1, orderBy = 'desc' } = {}) {
    if (!session.isAuthenticated) {
        throw new HttpError(401, 'Please log in with OTP to view your past orders.');
    }

    const call = await sourceAuthenticatedCall(session, 'my-order', {
        page: Math.max(1, parseInt(page, 10) || 1),
        orderBy: orderBy === 'asc' ? 'asc' : 'desc'
    }, { retryable: true });

    const body = call.data || {};
    if (call.status === 401) {
        throw new HttpError(401, 'Your session expired. Please log in with OTP again.');
    }
    if (!body.status) {
        throw new HttpError(400, body.message || 'Unable to fetch past orders.');
    }

    const rawOrders = Array.isArray(body.data?.data) ? body.data.data : [];
    const now = Date.now();
    const orders = rawOrders.map(o => {
        const orderTime = o.order_date ? new Date(o.order_date).getTime() : 0;
        const within24h = orderTime > 0 && (now - orderTime) < 24 * 60 * 60 * 1000;
        const statusText = String(o.status_text || o.status || '');
        const canCancel = within24h && (statusText === 'New' || statusText === 'Approved');

        return {
            order_id: o.order_id,
            product_name: o.product_name || 'Order Item',
            image_url: resolveOrderImageUrl(o.image),
            size: o.product_sku || '',
            qty: Number(o.qty) || 1,
            order_price: Number(o.order_price) || 0,
            order_date: o.order_date || '',
            payment_status_text: o.payment_status_text || '',
            status: o.status || '',
            status_text: (statusText === 'New' || statusText === 'Approved' || statusText === 'Return Received')
                ? 'Processing'
                : statusText,
            raw_status_text: statusText,
            cancel_by: o.cancel_by || null,
            can_cancel: canCancel
        };
    });

    const p = body.data?.pagination || {};
    return {
        orders,
        pagination: {
            current_page: Number(p.current_page) || 1,
            last_page: Number(p.last_page) || 1,
            total: Number(p.total) || orders.length,
            has_next: Boolean(p.next_page_url),
            has_prev: Boolean(p.prev_page_url)
        },
        session_token: call.session_token
    };
}

/**
 * Cancels an eligible source-store order.
 */
async function cancelOrder(session, { order_id }) {
    if (!session.isAuthenticated) {
        throw new HttpError(401, 'Please log in with OTP first.');
    }
    if (!order_id) {
        throw new HttpError(400, 'order_id is required.');
    }

    const call = await sourceAuthenticatedCall(session, 'order/cancel', {
        order_id,
        flag: 2
    }, { retryOnNetwork: 'pre_send' });
    const body = call.data || {};
    if (!body.status) {
        throw new HttpError(400, body.message || 'Unable to cancel this order.');
    }

    return {
        success: true,
        message: body.message || 'Order cancelled successfully.',
        session_token: call.session_token
    };
}

/**
 * Normalizes shipping address details (from Shopify Checkout or direct form)
 * into Cartpe's expected `store/order/insert` shape.
 */
async function normalizeShippingAddress(session, rawAddr = {}) {
    const fullName = String(rawAddr.name || `${rawAddr.first_name || ''} ${rawAddr.last_name || ''}`).trim();
    const parts = fullName.split(/\s+/).filter(Boolean);
    const first_name = String(rawAddr.first_name || parts[0] || session.user?.first_name || 'Customer').trim();
    const last_name = String(rawAddr.last_name || parts.slice(1).join(' ') || session.user?.last_name || '.').trim();

    const address = [rawAddr.address, rawAddr.address1].find(v => v && String(v).trim()) || '';
    const landmark = [rawAddr.landmark, rawAddr.address2].find(v => v && String(v).trim()) || '';

    const rawPin = String(rawAddr.pincode || rawAddr.zip_code || rawAddr.zip || '').replace(/\s+/g, '');
    let city = String(rawAddr.city || '').trim();
    let state = String(rawAddr.state || rawAddr.province || '').trim();

    if (/^\d{6}$/.test(rawPin) && (!city || !state || state.length <= 3)) {
        const geo = await lookupPincode(session.storeUrl, rawPin, session);
        if (geo) {
            if (!city) city = geo.city;
            if (!state || state.length <= 3) state = geo.state;
        }
    }

    const mobileCandidate =
        normalizeIndianMobile(rawAddr.mobile_no || rawAddr.phone, false) ||
        normalizeIndianMobile(session.user?.mobile_no, false);

    if (!address) throw new HttpError(400, 'Shipping address is required.');
    if (!rawPin) throw new HttpError(400, 'Postal / Pincode is required.');
    if (!city) throw new HttpError(400, 'Shipping city is required.');
    if (!state) throw new HttpError(400, 'Shipping state is required.');
    if (!mobileCandidate) throw new HttpError(400, 'A valid 10-digit Indian mobile number is required.');

    return {
        first_name,
        last_name,
        email: String(rawAddr.email || session.user?.email || '').trim(),
        address: String(address).trim(),
        landmark: String(landmark).trim(),
        city,
        state,
        pincode: rawPin,
        zip_code: rawPin,
        mobile_no: mobileCandidate
    };
}

/**
 * Ensures the logged-in shopper's source catalog cart contains the expected items.
 * Protects Shopify -> Source Store webhook relays if the source cart cookie rotated.
 */
async function ensureSourceCartItems(session, expectedItems = []) {
    let current = await getCart(session);
    let activeSession = current.session;

    if (!Array.isArray(expectedItems) || expectedItems.length === 0) {
        return current;
    }

    if (current.cart.items.length === 0) {
        let lastAdded = null;
        for (const item of expectedItems) {
            if (!item.product_id && !item.slug) continue;
            const rawSizeId = Number(item.size_id);
            const resolvedSizeArg = (rawSizeId === 0 && item.size_name) ? null : item.size_id;
            lastAdded = await addToCart(activeSession, {
                product_id: item.product_id,
                slug: item.slug,
                size_id: resolvedSizeArg,
                size_name: item.size_name,
                qty: item.qty || item.quantity || 1
            });
            activeSession = lastAdded.session;
        }
        return lastAdded || await getCart(activeSession);
    }

    return current;
}

/**
 * Future Prepaid Order Extension Hook (Phase 2).
 * Calls Cartpe's `dummy-order/create` + `payment/razorpay/init` once Prepaid is enabled.
 */
async function initiatePrepaidSourceOrder(/* session, payload */) {
    throw new HttpError(
        501,
        'Prepaid order placement on source stores is scheduled for Phase 2. Currently COD mode is active.'
    );
}

/**
 * Places an order on the source store for the authenticated shopper.
 * Extensible strategy for `cod` (live) and `prepaid` / `semi_cod` (Phase 2).
 */
async function placeSourceOrder(session, { shippingAddress, paymentMode = 'cod', expectedItems = [], coupon = {} }) {
    if (!session.isAuthenticated) {
        throw new HttpError(401, 'Shopper must be logged in with OTP before placing a source order.');
    }

    const ensured = await ensureSourceCartItems(session, expectedItems);
    const activeSession = ensured.session;
    if (!ensured.cart.items || ensured.cart.items.length === 0) {
        throw new HttpError(400, 'Your source cart is empty and could not be restored for order placement.');
    }

    const addr = await normalizeShippingAddress(activeSession, shippingAddress);
    const mode = String(paymentMode || 'cod').toLowerCase();

    if (mode === 'cod') {
        const orderPayload = {
            ...addr,
            payment_type: 'cod',
            coupon_id: coupon.coupon_id || '',
            dis_amount: Number(coupon.dis_amount) || 0
        };

        const call = await sourceAuthenticatedCall(activeSession, 'store/order/insert', orderPayload, {
            retryOnNetwork: 'pre_send'
        });
        const body = call.data || {};
        if (!body.status) {
            throw new HttpError(400, body.message || body.msg || 'Source store rejected COD order placement.');
        }

        return {
            success: true,
            payment_mode: 'cod',
            message: body.message || 'Order placed on source store successfully.',
            source_response: body.data || body,
            session: call.session,
            session_token: call.session_token
        };
    }

    if (mode === 'prepaid' || mode === 'semi_cod') {
        return await initiatePrepaidSourceOrder(activeSession, { addr, mode, coupon });
    }

    throw new HttpError(400, `Unsupported payment mode: ${paymentMode}`);
}

module.exports = {
    normalizeIndianMobile,
    buildSessionContext,
    sourceAuthenticatedCall,
    sendOtp,
    verifyOtp,
    getCart,
    addToCart,
    updateCartQty,
    removeCartItem,
    getSavedAddress,
    lookupPincode,
    normalizeShippingAddress,
    getPastOrders,
    cancelOrder,
    placeSourceOrder
};

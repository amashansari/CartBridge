/**
 * CartBridge Hybrid Direct Storefront SDK (`window.CartBridgeDirect` & Node UMD)
 *
 * Implements Hybrid Option A:
 * 1. Calls CartBridge `/api/storefront/bootstrap` for non-secret public
 *    `{ store_url, aes_key, cdn }` (enforcing admin kill-switch & key revocation).
 * 2. Sends `/category-products`, `/all-category`, and `/product-details` directly
 *    from the shopper's browser IP using WebCrypto AES-GCM + FormData POST with
 *    ZERO custom headers (bypassing CORS OPTIONS preflight traps cleanly).
 * 3. Falls back transparently to CartBridge gateway if an upstream store blocks CORS.
 * 4. Keeps OTP login, Cart, Past Orders, Shopify Draft Checkout (`shpat_`), and
 *    Admin/Kill-Switch enforcement strictly on the CartBridge server.
 */

(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.CartBridgeDirect = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const DEFAULT_API_BASE = '__CB_PUBLIC_SERVER_URL__';
    const DEFAULT_CDN = {
        CATEGORY_IMG: 'https://cdn.cartpe.in/images/category_image_sm/',
        PRODUCT_LG: 'https://cdn.cartpe.in/images/gallery_lg/',
        PRODUCT_MD: 'https://cdn.cartpe.in/images/gallery_md/',
        PRODUCT_SM: 'https://cdn.cartpe.in/images/gallery_sm/',
        BANNER: 'https://cdn.cartpe.in/images/banner/',
        LOGO: 'https://cdn.cartpe.in/images/store_logo_sm/'
    };

    function bytesToBase64(bytes) {
        let binary = '';
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
            for (let j = 0; j < sub.length; j++) {
                binary += String.fromCharCode(sub[j]);
            }
        }
        return btoa(binary);
    }

    function base64ToBytes(b64) {
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }

    function normalizeSort(sort) {
        if (!sort) return 'new';
        const s = String(sort).toLowerCase().trim();
        if (s === 'price_low' || s === 'price_low_high' || s === 'price_asc' || s === 'low_to_high' || s === 'price-ascending') {
            return 'price_low';
        }
        if (s === 'price_high' || s === 'price_high_low' || s === 'price_desc' || s === 'high_to_low' || s === 'price-descending') {
            return 'price_high';
        }
        if (s === 'featured' || s === 'popular' || s === 'manual') {
            return 'featured';
        }
        return 'new';
    }

    function computePricing(raw, baseFallback = 0) {
        const margin = Number(raw.wpMarginAmount) || Number(raw.marginAmount) || 0;
        const basePrice = Number(raw.basicPrice) || baseFallback;
        const price = margin > 0
            ? basePrice + margin
            : (Number(raw.wpBasicPrice) || basePrice);
        const rawOld = Number(raw.oldPrice) || 0;
        const compareAt = rawOld > 0 ? rawOld + margin : 0;
        const discount = compareAt > price
            ? Math.round(((compareAt - price) / compareAt) * 100)
            : (Number(raw.discount) || 0);
        return { margin, basePrice, price, compareAt, discount };
    }

    function normalizeCategory(cat, cdn = DEFAULT_CDN) {
        return {
            id: cat.category_id,
            name: cat.category_name,
            slug: cat.slug,
            image_url: cat.image ? `${cdn.CATEGORY_IMG}${cat.image}` : null,
            type: cat.type || 'category'
        };
    }

    function normalizeProduct(raw, cdn = DEFAULT_CDN) {
        const { margin, basePrice, price, compareAt, discount } = computePricing(raw);
        return {
            id: raw.id,
            name: raw.productName,
            slug: raw.siteSlug,
            brand: raw.brand || raw.brandName || raw.brand_name || raw.vendor || null,
            price,
            base_price: basePrice,
            margin_amount: margin,
            compare_at_price: compareAt,
            discount_percent: discount,
            image_url: raw.image ? `${cdn.PRODUCT_LG}${raw.image}` : null,
            sizes: (raw.sizes || []).map(s => s.sizeName || s.size).filter(Boolean),
            category_id: raw.categoryId,
            in_stock: raw.stock !== 0
        };
    }

    function parseProductSlug(slugOrUrl) {
        if (!slugOrUrl) return '';
        let input = String(slugOrUrl).trim();
        if (input.startsWith('http://') || input.startsWith('https://')) {
            try {
                const parsed = new URL(input);
                if (parsed.pathname.includes('/product-detail/')) {
                    input = parsed.pathname.split('/product-detail/')[1];
                } else {
                    input = parsed.pathname.replace(/^\//, '');
                }
            } catch {
                // keep input
            }
        } else if (input.includes('/product-detail/')) {
            input = input.split('/product-detail/')[1];
        }
        return input.split('?')[0].replace(/\/$/, '');
    }

    function normalizeProductDetail(raw, slug, storeUrl, cdn = DEFAULT_CDN) {
        const { margin, basePrice, price: basicPrice, compareAt: oldPrice, discount } = computePricing(raw);
        const galleryImages = (raw.gallery || [])
            .map(g => (g.image ? `${cdn.PRODUCT_LG}${g.image}` : null))
            .filter(Boolean);

        const featuredImage = raw.image ? `${cdn.PRODUCT_LG}${raw.image}` : (galleryImages[0] || null);
        if (featuredImage && !galleryImages.includes(featuredImage)) {
            galleryImages.unshift(featuredImage);
        }

        const videoUrl = raw.video ? `https://cdn.cartpe.in/images/video_upload/${raw.video}` : null;
        const rawSizes = raw.sizes || [];

        const mapSizePrice = (s) => {
            const sBase = Number(s.price);
            const vPrice = sBase > 0 ? sBase + margin : basicPrice;
            const sOldBase = Number(s.oldPrice);
            const vOldPrice = sOldBase > 0 ? sOldBase + margin : oldPrice;
            const vQty = Number(s.qty) || 0;
            const available = vQty > 0 || Number(raw.stock) > 0;
            return { vPrice, vOldPrice, vQty, available };
        };

        const variants = rawSizes.map(s => {
            const { vPrice, vOldPrice, vQty, available } = mapSizePrice(s);
            return {
                id: s.sizeId,
                title: s.sizeName,
                option1: s.sizeName,
                price: vPrice,
                compare_at_price: vOldPrice,
                inventory_quantity: vQty,
                available
            };
        });

        const sizes = rawSizes.map(s => {
            const { vPrice, vOldPrice, vQty, available } = mapSizePrice(s);
            return {
                size_id: s.sizeId,
                id: s.sizeId,
                size_name: s.sizeName,
                name: s.sizeName,
                size: s.sizeName,
                price: vPrice,
                compare_at_price: vOldPrice,
                stock: available,
                available,
                qty: vQty
            };
        });

        const sizeNames = rawSizes.map(s => s.sizeName).filter(Boolean);

        return {
            id: raw.id,
            supplier_pid: raw.pid,
            title: raw.productName,
            slug: raw.siteSlug || slug,
            store_url: storeUrl,
            description: raw.description || '',
            category_id: raw.categoryId,
            vendor_mobile: raw.vendor_mobile_no || null,
            price: basicPrice,
            base_price: basePrice,
            margin_amount: margin,
            compare_at_price: oldPrice,
            discount_percent: discount,
            currency: 'INR',
            in_stock: Number(raw.stock) > 0 || Number(raw.totalqty) > 0,
            total_inventory: Number(raw.totalqty) || Number(raw.stock) || 0,
            featured_image: featuredImage,
            gallery_images: galleryImages,
            video_url: videoUrl,
            options: sizeNames.length > 0 ? [{ name: 'Size', values: sizeNames }] : [],
            sizes,
            variants: variants.length > 0 ? variants : [
                {
                    id: raw.id,
                    title: 'Default Title',
                    option1: 'Default Title',
                    price: basicPrice,
                    compare_at_price: oldPrice,
                    inventory_quantity: Number(raw.stock) || 1,
                    available: Number(raw.stock) > 0
                }
            ]
        };
    }

    async function deriveAesKey(keyString, cryptoObj) {
        let hex = String(keyString || '').slice(3, -3);
        hex = hex.slice(0, 32) + hex.slice(36);
        const matches = hex.match(/.{1,2}/g);
        if (!matches || matches.length === 0) {
            throw new Error('Invalid AES key format');
        }
        const rawKey = new Uint8Array(matches.map(g => parseInt(g, 16)));
        return cryptoObj.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
    }

    async function encryptPayload(data, keyString, cryptoObj) {
        const key = await deriveAesKey(keyString, cryptoObj);
        const iv = cryptoObj.getRandomValues(new Uint8Array(12));
        const encoded = new TextEncoder().encode(JSON.stringify(data || {}));
        const encryptedBuf = await cryptoObj.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
        return {
            payload: bytesToBase64(new Uint8Array(encryptedBuf)),
            iv: bytesToBase64(iv)
        };
    }

    async function decryptPayload(data, keyString, cryptoObj) {
        if (!data || !data.payload || !data.iv) return data;
        const key = await deriveAesKey(keyString, cryptoObj);
        const iv = base64ToBytes(data.iv);
        const ciphertext = base64ToBytes(data.payload);
        const decryptedBuf = await cryptoObj.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
        return JSON.parse(new TextDecoder().decode(decryptedBuf));
    }

    function createDirectClient(options = {}) {
        const injectedBase = (DEFAULT_API_BASE && !DEFAULT_API_BASE.startsWith('__CB_')) ? DEFAULT_API_BASE : '';
        const apiBase = String(options.apiBase || injectedBase || '').replace(/\/$/, '');
        const storeKey = String(options.storeKey || '').trim();
        const sourceUrl = String(options.sourceUrl || '').trim();
        const shopDomain = String(options.shopDomain || (typeof location !== 'undefined' ? location.hostname : '')).trim();
        const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
        const cryptoImpl = options.cryptoImpl || (typeof crypto !== 'undefined' ? crypto : null);
        const FormDataCtor = options.formDataCtor || (typeof FormData !== 'undefined' ? FormData : null);

        if (!apiBase) throw new Error('apiBase is required');
        if (!fetchImpl) throw new Error('Fetch API is not available');
        if (!cryptoImpl || !cryptoImpl.subtle) throw new Error('WebCrypto API is not available');

        let directConfig = null;
        let configInFlight = null;
        let categoriesMemory = null;
        let categoriesInFlight = null;
        let homeMemory = null;
        let homeInFlight = null;
        const productMemory = new Map();
        const productInFlight = new Map();
        const directStorageKey = `cb_direct_disabled:${apiBase}:${storeKey || sourceUrl}`;
        const DIRECT_DISABLE_TTL_MS = 15 * 60 * 1000;

        function readDirectDisabledStorage() {
            try {
                if (typeof sessionStorage === 'undefined') return false;
                const raw = sessionStorage.getItem(directStorageKey);
                if (!raw) return false;
                const ts = Number(raw);
                if (Number.isFinite(ts) && Date.now() - ts < DIRECT_DISABLE_TTL_MS) return true;
                sessionStorage.removeItem(directStorageKey);
            } catch {
                // Ignore storage restrictions
            }
            return false;
        }

        let directDisabledForTab = options.directMode === false || readDirectDisabledStorage();
        function disableDirectMode() {
            directDisabledForTab = true;
            try {
                if (typeof sessionStorage !== 'undefined') {
                    sessionStorage.setItem(directStorageKey, String(Date.now()));
                }
            } catch {
                // Ignore storage restrictions
            }
        }
        let sessionToken = String(options.sessionToken || '');
        const requestTimeoutMs = Math.max(5000, Number(options.timeoutMs) || 18000);

        async function timedFetch(targetUrl, init = {}) {
            if (init.signal || typeof AbortController === 'undefined') {
                return fetchImpl(targetUrl, init);
            }
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), requestTimeoutMs);
            try {
                return await fetchImpl(targetUrl, { ...init, signal: ctrl.signal });
            } catch (err) {
                if (err && err.name === 'AbortError') {
                    throw new Error('Upstream request timed out. Please try again shortly.');
                }
                throw err;
            } finally {
                clearTimeout(timer);
            }
        }

        function setSessionToken(token) {
            sessionToken = String(token || '');
        }

        function buildGatewayUrl(path, queryObj = {}) {
            const params = new URLSearchParams();
            if (storeKey) params.set('store_key', storeKey);
            else if (sourceUrl) params.set('url', sourceUrl);
            if (shopDomain) params.set('shop', shopDomain);
            for (const [k, v] of Object.entries(queryObj)) {
                if (v !== undefined && v !== null && v !== '') {
                    params.set(k, String(v));
                }
            }
            const qs = params.toString();
            const sep = path.includes('?') ? '&' : '?';
            return `${apiBase}${path}${qs ? `${sep}${qs}` : ''}`;
        }

        async function cbRequest(path, method = 'GET', bodyObj = null, queryObj = {}) {
            const upperMethod = method.toUpperCase();
            const headers = { 'Accept': 'application/json' };
            const init = { method: upperMethod, headers };

            if (upperMethod === 'POST') {
                headers['Content-Type'] = 'application/json';
                if (sessionToken) {
                    headers['X-CB-Session'] = sessionToken;
                    headers['Authorization'] = `Bearer ${sessionToken}`;
                }
                if (storeKey) headers['X-CB-Store-Key'] = storeKey;
                init.body = JSON.stringify({
                    ...(bodyObj || {}),
                    ...(sessionToken ? { session: sessionToken } : {}),
                    ...(storeKey ? { store_key: storeKey } : { url: sourceUrl })
                });
            } else if (sessionToken && (path.startsWith('/api/auth/') || path.startsWith('/api/cart') || path.startsWith('/api/orders'))) {
                headers['X-CB-Session'] = sessionToken;
                headers['Authorization'] = `Bearer ${sessionToken}`;
            }

            const res = await timedFetch(buildGatewayUrl(path, queryObj), init);
            const json = await res.json();
            if (json?.data?.session_token && !path.includes('/api/auth/me')) {
                sessionToken = json.data.session_token;
            }
            if (!res.ok || json.status !== 'success') {
                const err = new Error(json.message || `Gateway error (${res.status})`);
                err.status = res.status;
                err.code = json.details?.code || null;
                throw err;
            }
            return json;
        }

        async function bootstrap() {
            if (directConfig && directConfig.store_url && directConfig.aes_key) {
                return directConfig;
            }
            if (configInFlight) {
                return configInFlight;
            }

            const flight = (async () => {
                const res = await cbRequest('/api/storefront/bootstrap', 'GET');
                const d = res.data || {};
                directConfig = {
                    store_url: d.store_url,
                    aes_key: d.aes_key,
                    cdn: { ...DEFAULT_CDN, ...(d.cdn || {}) },
                    direct_mode: d.direct_mode || null
                };
                if (!d.direct_mode || d.direct_mode.enabled === false) {
                    disableDirectMode();
                }
                return directConfig;
            })().finally(() => {
                if (configInFlight === flight) {
                    configInFlight = null;
                }
            });

            configInFlight = flight;
            return flight;
        }

        async function ensureDirectConfig() {
            return bootstrap();
        }

        /**
         * Sends encrypted payload directly to the upstream store using FormData POST
         * with ZERO custom headers (no CORS preflight OPTIONS, shopper IP hits upstream).
         */
        async function directApiPost(endpoint, payloadObj = {}) {
            if (directDisabledForTab) {
                throw new Error('DIRECT_MODE_DISABLED_FOR_TAB');
            }
            const cfg = await ensureDirectConfig();
            if (!cfg?.direct_mode?.enabled || !cfg?.store_url || !cfg?.aes_key) {
                disableDirectMode();
                throw new Error('DIRECT_MODE_DISABLED_FOR_TAB');
            }
            if (!FormDataCtor) {
                throw new Error('FormData is not supported in this environment');
            }

            const encrypted = await encryptPayload(payloadObj, cfg.aes_key, cryptoImpl);
            const fd = new FormDataCtor();
            fd.append('payload', encrypted.payload);
            fd.append('iv', encrypted.iv);

            const cleanEndpoint = String(endpoint || '').replace(/^\//, '');
            const targetUrl = `${cfg.store_url}/api/${cleanEndpoint}`;

            let res;
            try {
                // Intentionally omit custom headers & keep credentials: 'omit' so browsers
                // issue a simple CORS request without OPTIONS preflight.
                res = await timedFetch(targetUrl, {
                    method: 'POST',
                    body: fd,
                    credentials: 'omit'
                });
            } catch (networkErr) {
                // Network/CORS errors disable direct mode for the session
                disableDirectMode();
                throw networkErr;
            }

            let rawJson;
            try {
                rawJson = await res.json();
            } catch {
                throw new Error(`Invalid JSON from upstream ${cleanEndpoint} (HTTP ${res.status})`);
            }

            const decrypted = await decryptPayload(rawJson, cfg.aes_key, cryptoImpl);
            return {
                status: res.status,
                data: decrypted,
                cdn: cfg.cdn,
                store_url: cfg.store_url
            };
        }

        async function withDirectFallback(directFn, fallbackFn) {
            if (!directDisabledForTab) {
                try {
                    return await directFn();
                } catch (err) {
                    if (err && (err.name === 'TypeError' || err.message === 'DIRECT_MODE_DISABLED_FOR_TAB' || /failed to fetch|cors|network/i.test(err.message || ''))) {
                        disableDirectMode();
                    } else if (!err.upstreamBusinessError) {
                        // Also allow fallback on unexpected transport/decryption issues, preserving business 404s when intended
                        disableDirectMode();
                    } else {
                        throw err;
                    }
                }
            }
            return fallbackFn();
        }

        async function getHomeData() {
            if (homeMemory && (Date.now() - homeMemory.at < 45000)) {
                return homeMemory.data;
            }
            if (homeInFlight) return homeInFlight;

            homeInFlight = cbRequest('/api/home', 'GET')
                .then((res) => {
                    homeMemory = { data: res.data, at: Date.now() };
                    return res.data;
                })
                .finally(() => {
                    homeInFlight = null;
                });
            return homeInFlight;
        }

        async function getCategories() {
            if (categoriesMemory) return categoriesMemory;
            if (categoriesInFlight) return categoriesInFlight;

            categoriesInFlight = withDirectFallback(
                async () => {
                    const res = await directApiPost('all-category', {});
                    if (!res.data || !res.data.success) {
                        throw new Error(res.data?.message || `Failed to load categories (HTTP ${res.status})`);
                    }
                    const list = (res.data?.data?.categories || []).map(c => normalizeCategory(c, res.cdn));
                    categoriesMemory = list;
                    return list;
                },
                async () => {
                    const res = await cbRequest('/api/categories', 'GET');
                    const list = res.data || [];
                    categoriesMemory = list;
                    return list;
                }
            ).finally(() => {
                categoriesInFlight = null;
            });

            return categoriesInFlight;
        }

        function buildCatalogQueryParams(opts = {}) {
            const page = Math.max(1, parseInt(opts.page, 10) || 1);
            const limit = Math.min(100, Math.max(1, parseInt(opts.limit || opts.per_page, 10) || 20));
            const sort = normalizeSort(opts.sort || opts.orderby);
            const payload = { page, per_page: limit, orderby: sort, with_count: 1 };

            if (opts.minPrice !== undefined && opts.minPrice !== '' && opts.minPrice !== null) {
                payload.min_price = Number(opts.minPrice);
            }
            if (opts.maxPrice !== undefined && opts.maxPrice !== '' && opts.maxPrice !== null) {
                payload.max_price = Number(opts.maxPrice);
            }
            const searchVal = String(opts.query || opts.q || opts.search || opts.brand || opts.search_key || '').trim();
            if (searchVal) {
                payload.search_key = searchVal;
            }
            if (opts.size || opts.sizes || opts.size_id) {
                const sizeVal = opts.size || opts.sizes || opts.size_id;
                const sizes = Array.isArray(sizeVal) ? sizeVal : String(sizeVal).split(',').map(s => s.trim()).filter(Boolean);
                if (sizes.length > 0) payload.size_id = sizes;
            }
            return { page, limit, sort, searchVal, payload };
        }

        async function getProducts(opts = {}) {
            const { page, limit, sort, searchVal, payload } = buildCatalogQueryParams(opts);
            const categoryInput = String(opts.category || '').trim();

            return withDirectFallback(
                async () => {
                    let matchedCategory = null;
                    if (categoryInput) {
                        const allCats = await getCategories();
                        if (!isNaN(categoryInput)) {
                            const idNum = parseInt(categoryInput, 10);
                            matchedCategory = allCats.find(c => c.id === idNum);
                        } else {
                            const normCat = s => String(s || '').replace(/[\u2018\u2019]/g, "'").trim().toLowerCase();
                            const target = normCat(categoryInput);
                            matchedCategory = allCats.find(c =>
                                normCat(c.slug) === target || normCat(c.name) === target
                            );
                        }
                        if (!matchedCategory) {
                            const e = new Error(`Category not found for identifier: "${categoryInput}"`);
                            e.upstreamBusinessError = true;
                            throw e;
                        }
                        payload.slug = [matchedCategory.slug];
                        payload.category_type = [matchedCategory.type || 'category'];
                    }

                    const res = await directApiPost('category-products', payload);
                    if (!res.data || res.status >= 400 || res.data?.status === false) {
                        const e = new Error(res.data?.message || `Failed to fetch products (HTTP ${res.status})`);
                        e.upstreamBusinessError = res.status >= 400 && res.status < 500;
                        throw e;
                    }

                    const rawList = res.data.data || [];
                    const products = rawList.map(p => normalizeProduct(p, res.cdn));
                    const total = res.data.in_stock_count ?? res.data.total_product ?? products.length;

                    return {
                        store_url: res.store_url,
                        ...(matchedCategory ? {
                            category: {
                                id: matchedCategory.id,
                                name: matchedCategory.name,
                                slug: matchedCategory.slug,
                                type: matchedCategory.type
                            }
                        } : {}),
                        ...(searchVal ? { query: searchVal } : {}),
                        pagination: {
                            page,
                            limit,
                            total_in_stock: total,
                            total_results: total,
                            has_more: page * limit < total
                        },
                        products,
                        source: 'direct'
                    };
                },
                async () => {
                    const q = {
                        page,
                        limit,
                        sort,
                        ...(opts.minPrice !== undefined && opts.minPrice !== '' && opts.minPrice !== null ? { minPrice: opts.minPrice } : {}),
                        ...(opts.maxPrice !== undefined && opts.maxPrice !== '' && opts.maxPrice !== null ? { maxPrice: opts.maxPrice } : {}),
                        ...(opts.size || opts.sizes || opts.size_id ? { size: opts.size || opts.sizes || opts.size_id } : {})
                    };
                    if (categoryInput) {
                        const res = await cbRequest(`/api/categories/${encodeURIComponent(categoryInput)}/products`, 'GET', null, q);
                        return { ...res.data, source: 'gateway' };
                    }
                    if (searchVal) {
                        const res = await cbRequest('/api/search', 'GET', null, { ...q, q: searchVal });
                        return { ...res.data, source: 'gateway' };
                    }
                    const res = await cbRequest('/api/products', 'GET', null, q);
                    return { ...res.data, source: 'gateway' };
                }
            );
        }

        async function searchProducts(query, opts = {}) {
            const cleanQuery = String(query || '').trim();
            if (!cleanQuery) {
                return {
                    query: '',
                    pagination: { page: 1, limit: 0, total_results: 0, has_more: false },
                    products: [],
                    source: 'direct'
                };
            }
            return getProducts({ ...opts, query: cleanQuery, category: '' });
        }

        async function getProductDetail(slugOrUrl) {
            const slug = parseProductSlug(slugOrUrl);
            if (!slug) {
                throw new Error('A valid product slug or URL is required');
            }

            const mem = productMemory.get(slug);
            if (mem && (Date.now() - mem.at < 45000)) {
                return mem.data;
            }
            if (productInFlight.has(slug)) {
                return productInFlight.get(slug);
            }

            const flight = withDirectFallback(
                async () => {
                    const res = await directApiPost('product-details', { slug });
                    if (!res.data || !res.data.data) {
                        const e = new Error(res.data?.message || `Product not found for slug: ${slug}`);
                        e.upstreamBusinessError = true;
                        throw e;
                    }
                    return {
                        ...normalizeProductDetail(res.data.data, slug, res.store_url, res.cdn),
                        source: 'direct'
                    };
                },
                async () => {
                    const res = await cbRequest(`/api/product/${encodeURIComponent(slug)}`, 'GET');
                    return { ...res.data, source: 'gateway' };
                }
            ).then((detail) => {
                if (productMemory.size >= 100) {
                    const oldest = productMemory.keys().next().value;
                    productMemory.delete(oldest);
                }
                productMemory.set(slug, { data: detail, at: Date.now() });
                return detail;
            }).finally(() => {
                productInFlight.delete(slug);
            });

            productInFlight.set(slug, flight);
            return flight;
        }

        return {
            bootstrap,
            getHomeData,
            getCategories,
            getProducts,
            searchProducts,
            getProductDetail,
            directApiPost,
            cbRequest,
            setSessionToken,
            isDirectModeEnabled: () => !directDisabledForTab
        };
    }

    const sharedClients = new Map();

    function getSharedClient(options = {}) {
        const apiBase = String(options.apiBase || '').replace(/\/+$/, '');
        const storeKey = String(options.storeKey || '').trim();
        const sourceUrl = String(options.sourceUrl || '').trim();
        const key = `${apiBase}::${storeKey || sourceUrl}`;
        if (!sharedClients.has(key)) {
            sharedClients.set(key, createDirectClient(options));
        }
        return sharedClients.get(key);
    }

    return {
        DEFAULT_CDN,
        normalizeSort,
        normalizeCategory,
        normalizeProduct,
        normalizeProductDetail,
        parseProductSlug,
        deriveAesKey,
        encryptPayload,
        decryptPayload,
        createClient: createDirectClient,
        createDirectClient,
        getSharedClient
    };
}));

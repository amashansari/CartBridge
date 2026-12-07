/**
 * Multi-Brand Product Detail Service
 * Handles full URLs and slugs dynamically.
 */

const { dynamicApiRequest, buildUpstreamError, createTtlCache, CDN } = require('./client');
const { normalizeUrl } = require('./store_key');
const { URL } = require('url');

const productDetailCache = createTtlCache({ ttlMs: 45 * 1000, maxSize: 400 });

/**
 * Extracts store URL and clean slug from either a raw slug or a full product URL.
 */
function parseProductTarget(slugOrUrl, defaultStoreUrl = '') {
    if (!slugOrUrl) return { storeUrl: defaultStoreUrl, slug: '' };

    let input = slugOrUrl.trim();
    let storeUrl = defaultStoreUrl;
    let slug = input;

    if (input.startsWith('http')) {
        try {
            const parsed = new URL(input);
            storeUrl = parsed.origin;
            if (parsed.pathname.includes('/product-detail/')) {
                slug = parsed.pathname.split('/product-detail/')[1];
            } else {
                slug = parsed.pathname.replace(/^\//, '');
            }
        } catch (e) {
            slug = input;
        }
    } else if (input.includes('/product-detail/')) {
        slug = input.split('/product-detail/')[1];
    }

    slug = slug.split('?')[0].replace(/\/$/, '');
    return { storeUrl, slug };
}

/**
 * Fetches full product details by slug or full URL.
 */
async function getProductDetail(slugOrUrl, customStoreUrl = null, options = {}) {
    const { storeUrl: parsedStoreUrl, slug } = parseProductTarget(slugOrUrl, customStoreUrl || '');
    const storeUrl = normalizeUrl(customStoreUrl || parsedStoreUrl);

    if (!storeUrl) {
        throw new Error('Source store URL is required to fetch product details');
    }

    if (!slug) {
        throw new Error('A valid product slug or URL is required');
    }

    const cacheKey = `${String(storeUrl).trim().replace(/\/+$/, '').toLowerCase()}::${String(slug).trim().toLowerCase()}`;
    return productDetailCache.getOrLoad(cacheKey, async () => {
        const response = await dynamicApiRequest(storeUrl, 'product-details', { slug }, false, { retryable: true });

        if (response.error || response.isTransientError || response.status >= 500 || response.status === 429) {
            throw buildUpstreamError(response, 'Failed to fetch product details');
        }

        if (!response.data || !response.data.data) {
            const err = new Error(response.data?.message || `Product not found for slug: ${slug}`);
            err.statusCode = response.status >= 400 && response.status < 500 ? response.status : 404;
            throw err;
        }

        const raw = response.data.data;
        const margin = Number(raw.wpMarginAmount) || Number(raw.marginAmount) || 0;
        const basePrice = Number(raw.basicPrice) || 0;
        const basicPrice = margin > 0
            ? basePrice + margin
            : (Number(raw.wpBasicPrice) || basePrice);
        const rawOldPrice = Number(raw.oldPrice) || 0;
        const oldPrice = rawOldPrice > 0 ? rawOldPrice + margin : 0;
        const discount = oldPrice > basicPrice ? Math.round(((oldPrice - basicPrice) / oldPrice) * 100) : (raw.discount || 0);

        const galleryImages = (raw.gallery || [])
            .map(g => (g.image ? `${CDN.PRODUCT_LG}${g.image}` : null))
            .filter(Boolean);

        const featuredImage = raw.image ? `${CDN.PRODUCT_LG}${raw.image}` : (galleryImages[0] || null);
        if (featuredImage && !galleryImages.includes(featuredImage)) {
            galleryImages.unshift(featuredImage);
        }

        const videoUrl = raw.video ? `https://cdn.cartpe.in/images/video_upload/${raw.video}` : null;

        const rawSizes = raw.sizes || [];
        const variants = rawSizes.map(s => {
            const sBase = Number(s.price);
            const vPrice = sBase > 0 ? sBase + margin : basicPrice;
            const sOldBase = Number(s.oldPrice);
            const vOldPrice = sOldBase > 0 ? sOldBase + margin : oldPrice;
            const vQty = Number(s.qty) || 0;

            return {
                id: s.sizeId,
                title: s.sizeName,
                option1: s.sizeName,
                price: vPrice,
                compare_at_price: vOldPrice,
                inventory_quantity: vQty,
                available: vQty > 0 || raw.stock > 0
            };
        });

        const sizeNames = rawSizes.map(s => s.sizeName).filter(Boolean);

        return {
            id: raw.id,
            supplier_pid: raw.pid,
            title: raw.productName,
            slug: raw.siteSlug || slug,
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
            sizes: rawSizes.map(s => {
                const sBase = Number(s.price);
                const vPrice = sBase > 0 ? sBase + margin : basicPrice;
                const sOldBase = Number(s.oldPrice);
                const vOldPrice = sOldBase > 0 ? sOldBase + margin : oldPrice;
                const vQty = Number(s.qty) || 0;
                return {
                    size_id: s.sizeId,
                    id: s.sizeId,
                    size_name: s.sizeName,
                    name: s.sizeName,
                    size: s.sizeName,
                    price: vPrice,
                    compare_at_price: vOldPrice,
                    stock: vQty > 0 || Number(raw.stock) > 0,
                    available: vQty > 0 || Number(raw.stock) > 0,
                    qty: vQty
                };
            }),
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
            ],
            shopify_format: {
                title: raw.productName,
                body_html: raw.description || '',
                vendor: 'Catalog Supplier',
                product_type: 'Apparel & Footwear',
                images: galleryImages.map(src => ({ src })),
                options: sizeNames.length > 0 ? [{ name: 'Size', values: sizeNames }] : [],
                variants: variants.map(v => ({
                    option1: v.option1,
                    price: v.price.toString(),
                    compare_at_price: v.compare_at_price ? v.compare_at_price.toString() : null,
                    inventory_management: 'shopify',
                    inventory_quantity: v.inventory_quantity
                }))
            }
        };
    }, { bypassCache: Boolean(options?.bypassCache) });
}

module.exports = {
    getProductDetail,
    parseProductTarget
};

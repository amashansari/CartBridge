/**
 * Shoegasm.in Data Extractor
 * Powered by Node.js built-in crypto & https (Zero external dependencies)
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const HOST = 'shoegasm.in';
const KEY_STRING = 'a3fb7a9f4c8e1d0c5b2a6f9e7d4c8b0a1ffb9c411223344556677889900aabbccddeeffe2d';
const CDN_GALLERY_LG = 'https://cdn.cartpe.in/images/gallery_lg/';
const CDN_GALLERY_MD = 'https://cdn.cartpe.in/images/gallery_md/';
const CDN_GALLERY_SM = 'https://cdn.cartpe.in/images/gallery_sm/';

async function getDerivedCryptoKey(keyStr) {
    let n = keyStr.slice(3);
    n = n.slice(0, -3);
    n = n.slice(0, 32) + n.slice(36);
    const rawKey = new Uint8Array(n.match(/.{1,2}/g).map(g => parseInt(g, 16)));
    return await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encryptPayload(data, keyStr = KEY_STRING) {
    const cryptoKey = await getDerivedCryptoKey(keyStr);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(JSON.stringify(data));
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, encoded);
    return {
        payload: Buffer.from(encrypted).toString('base64'),
        iv: Buffer.from(iv).toString('base64')
    };
}

async function decryptResponse(data, keyStr = KEY_STRING) {
    if (!data || !data.payload || !data.iv) return data;
    const cryptoKey = await getDerivedCryptoKey(keyStr);
    const iv = Buffer.from(data.iv, 'base64');
    const payload = Buffer.from(data.payload, 'base64');
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, payload);
    return JSON.parse(new TextDecoder().decode(decrypted));
}

function postRequest(endpoint, isFormData, fieldsOrJson) {
    return new Promise((resolve, reject) => {
        let headers = {
            'Accept': 'application/json',
            'X-Tenant-Host': HOST,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
        };
        let bodyBuffer;

        if (isFormData) {
            const boundary = '----ShoegasmExtractor' + Math.random().toString(36).substring(2);
            let body = '';
            for (const [k, v] of Object.entries(fieldsOrJson)) {
                body += `--${boundary}\r\n`;
                body += `Content-Disposition: form-data; name="${k}"\r\n\r\n`;
                body += `${v}\r\n`;
            }
            body += `--${boundary}--\r\n`;
            bodyBuffer = Buffer.from(body);
            headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
        } else {
            const jsonStr = JSON.stringify(fieldsOrJson);
            bodyBuffer = Buffer.from(jsonStr);
            headers['Content-Type'] = 'application/json';
        }

        headers['Content-Length'] = bodyBuffer.length;

        const req = https.request({
            hostname: HOST,
            port: 443,
            path: `/api/${endpoint.replace(/^\//, '')}`,
            method: 'POST',
            headers
        }, (res) => {
            let resData = '';
            res.on('data', chunk => resData += chunk);
            res.on('end', async () => {
                try {
                    const parsed = JSON.parse(resData);
                    const decrypted = await decryptResponse(parsed);
                    resolve({ status: res.statusCode, data: decrypted });
                } catch (e) {
                    resolve({ status: res.statusCode, raw: resData, error: e.message });
                }
            });
        });

        req.on('error', reject);
        req.write(bodyBuffer);
        req.end();
    });
}

async function fetchCategories() {
    console.log('Fetching categories...');
    const enc = await encryptPayload({});
    const res = await postRequest('all-category', true, enc);
    return res.data?.data?.categories || [];
}

async function fetchProductsPage(page = 1, perPage = 20, searchKey = '') {
    const payload = {
        page,
        per_page: perPage,
        with_count: 1
    };
    if (searchKey) payload.search_key = searchKey;

    const enc = await encryptPayload(payload);
    const res = await postRequest('category-products', true, enc);
    return res.data || {};
}

async function fetchProductDetails(siteSlug) {
    const enc = await encryptPayload({ slug: siteSlug });
    const res = await postRequest('product-details', false, enc);
    return res.data?.data || null;
}

// Quick demo if executed directly
if (require.main === module) {
    (async () => {
        console.log('--- Testing Shoegasm Extractor API ---');
        const categories = await fetchCategories();
        console.log(`Found ${categories.length} categories:`);
        categories.slice(0, 5).forEach(c => console.log(` - [${c.category_id}] ${c.category_name} (${c.slug})`));

        console.log('\nFetching first 5 products...');
        const page1 = await fetchProductsPage(1, 5);
        console.log(`Total available products in store: ${page1.in_stock_count || page1.total_product}`);
        if (page1.data) {
            page1.data.forEach(p => {
                console.log(`\n• ${p.productName}`);
                console.log(`  Price: ₹${p.basicPrice} | MRP: ₹${p.oldPrice}`);
                console.log(`  Slug: ${p.siteSlug}`);
                console.log(`  Image: ${CDN_GALLERY_LG}${p.image}`);
            });
        }
    })();
}

module.exports = {
    fetchCategories,
    fetchProductsPage,
    fetchProductDetails,
    postRequest,
    encryptPayload,
    decryptResponse,
    CDN_GALLERY_LG,
    CDN_GALLERY_MD,
    CDN_GALLERY_SM
};

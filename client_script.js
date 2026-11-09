/**
 * Universal Brand Catalog Client Script
 * 
 * Connected to live Render Gateway: https://cartbridge-0b0a.onrender.com
 * 
 * Usage:
 *   node client_script.js <brand_url>
 * 
 * Examples:
 *   node client_script.js https://shoegasm.in
 *   node client_script.js https://shoegasm.in/product-detail/casablanc-a-premium-imported-all-over-printed-shirt-sale-3048-npi765326233-shoegasm
 */

const https = require('https');
const http = require('http');

// Configured with your live Render deployment by default
const API_BASE = process.env.API_BASE_URL || 'https://cartbridge-0b0a.onrender.com';

function get(endpoint) {
    return new Promise((resolve, reject) => {
        const fullUrl = `${API_BASE}${endpoint}`;
        const client = fullUrl.startsWith('https') ? https : http;

        client.get(fullUrl, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    resolve({ raw: data });
                }
            });
        }).on('error', reject);
    });
}

async function run(inputUrl) {
    if (!inputUrl) {
        console.log('Usage: node client_script.js <store_url_or_product_url>');
        console.log('Example: node client_script.js https://shoegasm.in');
        process.exit(1);
    }

    console.log(`\n======================================================`);
    console.log(` Target Brand URL: ${inputUrl}`);
    console.log(` Live Gateway API: ${API_BASE}`);
    console.log(`======================================================\n`);

    // 1. If it's a specific product URL, fetch that product directly
    if (inputUrl.includes('/product-detail/')) {
        console.log('Fetching Product Details from Render Gateway...');
        const res = await get(`/api/product?url=${encodeURIComponent(inputUrl)}`);
        if (res.status === 'success' && res.data) {
            const p = res.data;
            console.log(`\n Product: ${p.title}`);
            console.log(` Price: ₹${p.price} (MRP: ₹${p.compare_at_price}) | Discount: ${p.discount_percent}%`);
            console.log(` In Stock: ${p.in_stock} | Total Inventory: ${p.total_inventory}`);
            console.log(` Main Image: ${p.featured_image}`);
            console.log(` Variants (Sizes):`, p.variants.map(v => `${v.title} (Qty: ${v.inventory_quantity})`).join(', '));
            console.log(`\n Shopify-ready Payload generated! Ready for import.`);
        } else {
            console.error('Failed to fetch product:', res);
        }
        return;
    }

    // 2. Otherwise, fetch Categories and Home Data for the brand
    console.log('1. Fetching Store Categories...');
    const catRes = await get(`/api/categories?url=${encodeURIComponent(inputUrl)}`);
    if (catRes.status === 'success') {
        console.log(` Found ${catRes.total} categories:`);
        catRes.data.slice(0, 8).forEach(c => console.log(`   - [ID: ${c.id}] ${c.name} (${c.slug})`));
    }

    console.log('\n2. Fetching Brand Homepage & Featured Products...');
    const homeRes = await get(`/api/home?url=${encodeURIComponent(inputUrl)}`);
    if (homeRes.status === 'success') {
        const h = homeRes.data;
        console.log(` Store Name: ${h.store?.store_name || 'Brand Store'}`);
        console.log(` Active Banners: ${h.banners?.length || 0}`);
        console.log(` Featured Products (${h.featured_products?.length || 0}):`);
        h.featured_products.slice(0, 5).forEach(p => {
            console.log(`   • ${p.name} - ₹${p.price} (${p.slug})`);
        });
    }

    console.log('\n Done! All live data retrieved via Render with just the URL.');
}

const targetUrl = process.argv[2];
run(targetUrl);

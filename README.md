# CartBridge — Stateless Multi-Store Catalog & Checkout API

A zero-dependency, zero-storage Node.js multi-tenant API and Shopify theme integration designed for **single-instance Render deployment**.

One live Render server powers **unlimited independent source brand URLs and Shopify stores** simultaneously:
- **Zero local/server storage**: No database, no JSON files, and no merchant tokens stored in code. Each merchant connects once at `/setup` and receives an AES-256-GCM encrypted `cb_key_v1_...` Store Key (encrypted with your Render `MASTER_KEY`).
- **Zero Shopify catalog imports (Option A)**: Customers browse live paginated categories, banners, search, and product details straight from the source brand when visiting Shopify.
- **Draft Order Checkout**: **Add to Cart** & **Buy Now** re-verify live pricing/stock server-side and create a Shopify Draft Order (`write_draft_orders`) returning Shopify's hosted `invoice_url` checkout.

---

## Architecture Overview

1. **Merchant Onboarding (`/setup` -> `POST /api/connect`)**:
   - Merchant submits `source_url` (e.g. `https://shoegasm.in`), `shopify_store` (e.g. `my-store.myshopify.com`), and `shopify_token` (`shpat_...` with `write_draft_orders` scope).
   - Server verifies Shopify authentication, `write_draft_orders` scope, and live source catalog decryption, then seals the 3 credentials into a compact `cb_key_v1_...` token.
2. **Storefront Integration ([shopify-theme/cartbridge-catalog.liquid](./shopify-theme/cartbridge-catalog.liquid))**:
   - Merchant pastes their Render URL and `cb_key_v1_...` into Shopify Theme Customizer.
   - Browsers send `store_key` on read endpoints (`/api/products`, `/api/categories`, `/api/search`, `/api/product/:slug`, `/api/home/banners`) — raw Shopify tokens never touch the browser or Shopify Liquid source.
3. **Checkout (`POST /api/checkout`)**:
   - Receives `{ store_key, items: [{ slug, size, quantity }] }`.
   - Decrypts `store_key` in RAM, re-fetches live product price & availability from `source_url`, creates a custom line-item Shopify Draft Order, and redirects the customer to `invoice_url`.

---

## Deploy to Render

1. Push to GitHub (`main` branch).
2. In Render Dashboard -> **Environment Variables**:
   - Add **`MASTER_KEY`** = a long random secret string (e.g. `openssl rand -hex 32`). Never commit `.env` or share `MASTER_KEY`.
   - **`PORT`** is supplied automatically by Render (`3000` locally).
3. Start Command: `npm start` (`node server.js`).

> Keep `MASTER_KEY` unchanged once merchants have generated keys — changing `MASTER_KEY` invalidates previously issued `cb_key_v1_...` tokens (merchants would simply re-generate at `/setup`).

---

## API Endpoints

| Endpoint | Method | Parameters / Body | Description |
| :--- | :--- | :--- | :--- |
| `/setup` | `GET` | — | Self-service merchant onboarding UI |
| `/api/connect` | `POST` | `{ source_url, shopify_store, shopify_token }` | Verifies scopes + source store, returns `cb_key_v1_...` |
| `/api/checkout` | `POST` | `{ store_key, items: [{ slug, size, quantity }] }` | Verifies live price/stock & creates Shopify Draft Order (`invoice_url`) |
| `/api/products` | `GET` | `?store_key=...&page=1&limit=20&sort=new` | Paginated live products (also supports `?url=` read-only fallback) |
| `/api/categories` | `GET` | `?store_key=...` | All categories with CDN images |
| `/api/categories/:slugOrId/products` | `GET` | `?store_key=...&page=1&limit=20` | Category product listing |
| `/api/search` | `GET` | `?store_key=...&q=<keyword>` | Live catalog search |
| `/api/product/:slug` | `GET` | `?store_key=...` | Full product details, sizes & CDN gallery |
| `/api/home` | `GET` | `?store_key=...` | Store info, banners, categories, featured & new arrivals |
| `/api/home/banners` | `GET` | `?store_key=...` | Homepage slider banners |
| `/health` | `GET` | — | Health check (`master_key_configured`, `uptime`) |

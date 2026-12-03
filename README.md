# CartBridge — Multi-Brand Live Catalog, OTP Login & Order Relay Gateway

A zero-database Node.js API gateway and Shopify Horizon Liquid section designed for **Render deployment** and **zero-storage Shopify integration**.

Merchants do **not** import or store supplier products inside Shopify's Products admin tab, and CartBridge stores **no user accounts, carts, or credentials** on disk. Catalog browsing, mobile OTP login, live cart actions, past order viewing/cancellation, and COD order placement run live against the source store via encrypted stateless tokens.

---

## Architecture Highlights

- **Zero Product & DB Storage**: Catalog comes live from source stores; checkout uses Shopify **Draft Orders (`invoice_url`)** on the fly.
- **Shopper Mobile OTP Login**: Every shopper logs in with their own 10-digit mobile OTP so they have their own live Cart and **My Past Orders** history (with 24h cancellation support).
- **Cash on Delivery (COD) Relay**: When a customer submits a COD checkout on Shopify, the `orders/create` webhook verifies Shopify HMAC-SHA256 and places the live COD order (`store/order/insert`) under that shopper's source-store account.
- **Prepaid Phase 2 Guard**: Orders paid online on Shopify (`financial_status: paid`) are safely deferred rather than double-charged as COD. `/api/checkout/prepaid/init` returns `501` until Phase 2 online gateway flow is enabled.
- **Currency Kept As-Is**: Numeric item prices pass straight through with no currency conversion; Liquid exposes an editable `currency_symbol` display setting.
- **Stateless Multi-Store SaaS (`store_key`)**: Visit `/setup` on your Render service to encrypt Shopify Admin credentials (`cb_key_v1_...`) using AES-256-GCM (`MASTER_KEY`), or configure single-store environment variables on Render.

---

## Setup & Deployment on Render

1. **Environment Variables on Render** (`.env` is gitignored, so configure these in the Render Dashboard):
   - **`MASTER_KEY`** *(Required)*: Strong random secret (min 8 chars, e.g., 64-hex string) used to seal stateless `store_key` and `cb_session` tokens.
   - *(Optional single-store fallback if not using `/setup` `store_key`)*: `SOURCE_STORE_URL`, `SHOPIFY_STORE_DOMAIN`, `SHOPIFY_ADMIN_TOKEN`, `SHOPIFY_WEBHOOK_SECRET`, `SHOPIFY_API_VERSION=2024-01`.

2. **Shopify App Scopes Required for Checkout & Order Relay**:
   - `write_draft_orders` *(create checkout `invoice_url` without storing products in Shopify)*
   - `read_orders` *(receive/register `orders/create` webhook)*
   - `write_orders` *(optional — lets CartBridge tag & annotate synced Shopify orders with `Supplier-Placed`)*

3. **Connect Store & Register Webhook (`/setup`)**:
   - Open `https://<your-render-service>/setup` after deploying.
   - Enter your Source Store URL, Shopify store domain, Admin token (`shpat_...`), and Shopify App Client / Webhook secret (`shpss_...`).
   - `/setup` verifies the scopes, registers `POST /api/webhooks/shopify/orders-create?store_key=...` on your Shopify store, and outputs a safe **`cb_key_v1_...`** Store Key.

4. **Add Theme Section to Shopify**:
   - Paste [`shopify-theme/cartbridge-catalog.liquid`](./shopify-theme/cartbridge-catalog.liquid) into your Shopify theme under `sections/` (e.g., `sections/cart-bridge-catalog.liquid`).
   - Add the **CartBridge Live Catalog** section in Theme Editor and configure **CartBridge Render API URL** and **CartBridge Store Key**.

---

## API Endpoints

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/setup` | `GET` | Browser UI to verify scopes, auto-register webhook & generate stateless `store_key` |
| `/api/setup/store-key` | `POST` | Programmatic `cb_key_v1_...` generator & Shopify scope checker |
| `/api/storefront/bootstrap` | `GET` | Hybrid Option A bootstrap: returns public `store_url`, `aes_key`, CDN URLs, and direct endpoint config (zero secrets) |
| `/cb-storefront.js` | `GET` | Hosted WebCrypto `FormData` direct browser client with automatic CartBridge fallback |
| `/api/home` / `/api/home/banners` | `GET` | Homepage banners & trending catalog |
| `/api/categories` / `/api/categories/:slug/products` | `GET` | Live categories & category products (CartBridge fallback) |
| `/api/products` / `/api/search` | `GET` | Live paginated products & search (CartBridge fallback) |
| `/api/product` / `/api/product/:slug` | `GET` | Full product details & variants (CartBridge fallback) |
| `/api/auth/send-otp` / `/api/auth/verify-otp` | `POST` | Shopper 4-digit mobile OTP login (returns stateless `cb_session`) |
| `/api/auth/me` | `GET` | Current logged-in shopper profile & saved shipping address |
| `/api/cart` | `GET` | Live cart items & available payment methods |
| `/api/cart/add` / `/api/cart/update` / `/api/cart/remove` | `POST` | Live source-store cart mutations |
| `/api/orders` / `/api/orders/cancel` | `GET` / `POST` | Logged-in shopper's past orders & 24h order cancellation |
| `/api/checkout/shopify-draft` | `POST` | Create zero-storage Shopify Draft Order (`invoice_url`) |
| `/api/checkout/order` | `POST` | Direct source COD order placement (Phase 2 Prepaid slot ready) |
| `/api/checkout/prepaid/init` | `POST` | Phase 2 Prepaid placeholder (`501`) |
| `/api/webhooks/shopify/orders-create` | `POST` | Verifies Shopify HMAC-SHA256 & places source COD order |
| `/health` | `GET` | Health check for Render uptime monitoring |

---

## Hybrid Option A (Direct Browser Browsing + CartBridge Control Plane)

Include `<script src="https://cartbridge-0b0a.onrender.com/cb-storefront.js"></script>` in your Shopify theme:

```html
<script src="https://cartbridge-0b0a.onrender.com/cb-storefront.js"></script>
<script>
  const cb = window.CartBridgeDirect.createClient({
    apiBase: "https://cartbridge-0b0a.onrender.com",
    storeKey: "{{ section.settings.store_key }}"
  });

  // Collection / Search / Product Details / Categories: sent directly from the
  // shopper's browser IP via WebCrypto AES-GCM + FormData POST (zero custom headers,
  // no OPTIONS preflight), with automatic CartBridge fallback if a store blocks CORS.
  // Auth (OTP), Cart, Orders, Checkout & Kill-Switch run via CartBridge (`cb.cbRequest`).
</script>
```

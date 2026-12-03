# CartBridge — Stable Baseline Memory (`468d50d`)

## Memory Governance & Freeze Policy (STRICT)

- **Baseline Status:** **FROZEN STABLE VERSION** at commit `468d50d` (`2026-11-29`).
- **Update Rule:** **DO NOT edit, overwrite, or update this file (`GEMINI.md`) during future feature work, bug fixes, or experiments**, unless and until the user explicitly declares the new state as a **"stable version"** (or explicitly asks to update stable memory).
- **Working Guidelines:**
  - Zero external npm dependencies (`package.json` runs strictly on Node.js `>=20.0.0` stdlib).
  - Never run `git commit` or `git push` autonomously unless the user asks; the user manages commits/pushes directly.
  - Never store or log secrets, `MASTER_KEY`, `SUPABASE_KEY`, admin passwords, or `shpat_`/`shpss_` tokens in workspace docs.

---

## Core Architecture

CartBridge is a zero-dependency Node.js multi-tenant API gateway connecting Shopify storefronts to live upstream supplier catalogs without storing supplier products in Shopify or keeping a local disk database.

- **Deployment:** Render (`https://cartbridge-0b0a.onrender.com`), repository `https://github.com/amashansari/CartBridge.git` (`main` branch).
- **Persistence:** Supabase PostgreSQL via native HTTPS REST (`db.js`). When Supabase is unreachable/unconfigured, `ensureLocalDb()` / `saveLocalDb()` use a pure in-memory fallback (`localDbState`) and never create or write `data/local_db.json`.
- **Stateless Sealed Tokens (`store_key.js`, `auth.js`):** AES-256-GCM tokens sealed with `SHA-256(MASTER_KEY)`:
  - `cb_key_v1_shop_<domain>~...` — encrypted `{ v, s: source_url, d: shopify_store, t: shopify_token, w?: webhook_secret }`.
  - `cb_sess_v1_...` — shopper OTP session context.
  - `cb_ship_v1_...` — normalized shipping payload carried inside Shopify Draft Order `note_attributes`.
  - `cb_admin_sess` (`cb_adm_v1_...`) — `HttpOnly; SameSite=Lax` admin session cookie (7-day TTL, `Secure` on HTTPS).

---

## Database Schema (`schema.sql` — Supabase `public`)

1. **`admins`**: `id`, `email` (UNIQUE), `password_hash` (`scrypt`), `name`, `role`, `created_at`, `updated_at`.
2. **`users`**: `id`, `name`, `email` (UNIQUE), `phone`, `notes`, `created_at`, `updated_at` (1-to-many merchant ownership; multiple stores can share one merchant email).
3. **`stores`**: `id`, `user_id` (FK $\rightarrow$ `users.id` ON DELETE SET NULL), `store_name`, `shopify_domain` (UNIQUE), `source_url`, `store_key`, `status` CHECK (`enabled` | `disabled`), `details` (JSONB: `currency`, `categories_found`, `webhook_status`, `granted_scopes`, `ready_for_checkout`, `missing_scopes`, `token_error`, `scopes_checked_at`), `created_at`, `updated_at`.
4. **`revoked_keys`**: `id`, `key_hash` (UNIQUE SHA-256 hex of deleted `store_key`), `shopify_domain`, `store_name`, `revoked_at`.
- Audit logs (`audit_logs` table, `/api/admin/audit-logs`, `logAudit`, `listAuditLogs`, UI tab) are **intentionally removed**.

---

## Module Map & Stable Behavior

- **`server.js`**: HTTP server (`PORT` env or `3000`), 2 MB `readRawBody` cap, in-memory `checkRateLimit`, security headers + CSP, `65s` keep-alive / `66s` headers timeout. Enforces `resolveActiveMerchant()` / `db.verifyStoreAccess()` across storefront API routes (`pathname.startsWith('/api/') && !pathname.startsWith('/api/admin')`). Logs detailed `[CLIENT NOTICE <status>] <METHOD> <path>: <message> <details>` for `4xx` diagnostics.
- **`admin_ui.js`**: Minimalist SaaS Light Theme (`#f8fafc` canvas, `#ffffff` cards, `#0f172a` text, `#e2e8f0` borders, visually hidden scrollbars) with 4 tabs (`dashboard`, `stores`, `setup`, `settings`):
  - **Responsive Tables:** `.recent-table` (`min-width: 640px`), `.stores-table` (`min-width: 935px`, 7 fixed columns with cell `overflow: hidden; text-overflow: ellipsis`), `data-*` attribute event handlers (no inline quote escaping inside template strings), mobile nav wrapping (`<= 768px`), and natural page scroll on mobile.
  - **Missing Scope & Token Alerts:** `#dashboardScopeAlert` and `#storesScopeAlert` banners + inline `Missing: <scope>` / `Token invalid` pills in Column 1 + **Re-check** / **Check Scopes** buttons calling `POST /api/admin/stores/:id/check-scopes`.
  - **Setup Wizard:** `#setup_source_url` uses `type="text"`; `#setupResultBox` displays `display: block` on `.ok`/`.err` and warns inside `.setup-warn-box` if `missing_scopes` is non-empty.
  - **Store Lifecycle Actions:** Enable/Disable toggle with confirmation modal (`#confirmModal`) and permanent **Delete** action (`confirmDeleteStore` $\rightarrow$ `DELETE /api/admin/stores/:id`).
- **`db.js`**: Admin CRUD, `listUsersAndStores()` (normalized via `formatStoreListRow()`), `updateStoreStatus()`, `updateStoreDetails()`, `deleteStore()` (hashes `store_key` into `revoked_keys` + `revokedKeyCache`, best-effort cleans up orphaned `users` row when 0 stores remain), `verifyStoreAccess()` (rejects `STORE_DISABLED` or `STORE_KEY_REVOKED` with `403`, failing closed if Supabase has no matching `stores` row for a `store_key`), `saveStoreSetup()`, `getDashboardStats()`. Bounded `storeStatusCache` (60s TTL, max 1000) and `revokedKeyCache` (max 5000).
- **`store_key.js`**: AES-256-GCM sealing/unsealing, `MASTER_KEY` production guard, SSRF guard (`normalizeUrl` HTTPS requirement + `isDisallowedHost`), Shopify domain lock (`INVALID_TOKEN_DOMAIN`), and `isShopifyPreviewOrEditorHost()` permitting `admin.shopify.com` and `*.shopifypreview.com` during multi-theme previews/customization.
- **`shopify_bridge.js`**: `shopifyAdminRequest()` (`SHOPIFY_API_VERSION` default `2024-01`, 15s timeout), `inspectShopifyAccessScopes()` (verifies `write_draft_orders` and `read_orders`/`write_orders`), `createShopifyDraftCheckout()` (`POST draft_orders.json` returning `invoice_url`), timing-safe `verifyShopifyWebhookHmac()`, `handleShopifyOrderWebhook()` (checks `verifyStoreAccess()`, deduplicates in-memory `processedOrders` max 1000, skips COD if `financial_status === 'paid'`, best-effort annotates order), `verifyMerchantSetupAndGenerateKey()`, `removeShopifyWebhooksBestEffort()`.
- **`client.js` & Catalog / Shopper Modules** (`categories.js`, `category_products.js`, `home.js`, `product.js`, `search.js`, `shopper_service.js`): Dynamic per-tenant source key discovery + AES-GCM source API proxy, OTP login, cart mutations, pincode lookup, past orders, 24h cancellation, and COD order placement (`store/order/insert`).

---

## Endpoint Inventory (`server.js`)

- **Base / Probes:** `GET /` (redirects browsers to `/admin`; JSON clients get `{ status: 'online', service: 'CartBridge Gateway' }`), `GET /health`, `GET /favicon.ico` (`204`), `GET /robots.txt`, `GET /setup` (redirects to `/admin#setup`).
- **Admin:** `GET/POST /admin/login`, `GET /admin/logout`, `GET /admin`, `GET /api/admin/stats`, `GET /api/admin/stores`, `POST /api/admin/stores/:id/status`, `DELETE /api/admin/stores/:id`, `POST /api/admin/stores/:id/check-scopes`, `POST /api/admin/change-password`, `POST /api/admin/setup/store-key` (`POST /api/setup/store-key` protected alias).
- **Catalog:** `GET /api/home`, `GET /api/home/banners`, `GET /api/categories`, `GET /api/categories/tree`, `GET /api/categor(y|ies)/:id/products`, `GET /api/products`, `GET /api/search`, `GET /api/product`, `GET /api/product/:slug`.
- **Shopper Auth, Cart & Orders:** `POST /api/auth/send-otp`, `POST /api/auth/verify-otp`, `GET /api/auth/me`, `GET /api/geo/pincode`, `GET /api/cart`, `POST /api/cart/add`, `POST /api/cart/update`, `POST /api/cart/remove`, `GET /api/orders`, `POST /api/orders/cancel`.
- **Checkout & Webhooks:** `POST /api/checkout/shopify-draft`, `POST /api/checkout/order`, `POST /api/checkout/prepaid/init` (`501` placeholder), `POST /api/webhooks/shopify/orders-create`.

---

## Required Environment Variables (Names Only)

- Required in Production: `MASTER_KEY`, `NODE_ENV=production`, `SUPABASE_URL`, `SUPABASE_KEY` (`service_role`), `ADMIN_EMAIL`, `ADMIN_INITIAL_PASSWORD`.
- Optional: `PORT`, `SHOPIFY_API_VERSION`, `ALLOW_INSECURE_HTTP` (`1` in local test only), single-store fallbacks (`SOURCE_STORE_URL`, `SHOPIFY_STORE_DOMAIN`, `SHOPIFY_ADMIN_TOKEN`, `SHOPIFY_WEBHOOK_SECRET`).

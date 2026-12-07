# CartBridge CPU Spike, Availability, CORS & Performance Optimization Report

**Date:** December 7, 2026  
**Target Environment:** Voroa / Onvora Free Instance (`0.1 vCPU`, `512 MB RAM`) — `https://cart-bridge.onvoroa.com`  
**Scope:** Full-stack backend (`Api-Data-Extracter`, Node.js `>=20.0.0` stdlib, 0 external npm dependencies) and Next.js storefront (`Frontend-base`)

---

## Executive Summary & Root-Cause Evidence

1. **Event-Loop & CPU Starvation on `0.1 vCPU` (`100 ms / sec` CPU budget):**
   - Live HTTP measurements against deployed Onvora (`https://cart-bridge.onvoroa.com`) showed even zero-DB, zero-upstream requests stalling:
     - `GET /health` (`uptime: 6484.78s`): **`14,515 ms` TTFB** on first probe (`cfRay: a6613c730f58ff99-BOM`), **`1,068–1,357 ms`** warm, and **`15s` timeout (`socket hang up`)** under IPv4 health probing.
     - `GET /api/auth/me` (unauthenticated guest, **`1 ms`** locally): **`1,434 ms`** on live Onvora.
     - `GET /api/categories` via Cloudflare: `Server-Timing: cfEdge;dur=39,cfOrigin;dur=5496` (**`5,496 ms` Onvora origin wait** vs `39 ms` edge).
   - Root cause: On `0.1 vCPU`, every uncached request triggered redundant outbound upstream round-trips, fresh TLS handshakes, repeated AES-256-GCM key derivation/decryption (`importKey` on 60–80 hex keys), O(n^2) JS string/regex transformations (`stripJsCommentsAndCompact`, URL sanitization), JSON cloning, synchronous stdout logging (`160x /health` alone burned **`437 ms` CPU**), and zero request coalescing—consuming the entire `100 ms/s` CPU slice during bursts and cascading into Cloudflare `502`/`503` and client timeouts (`"Upstream service temporarily unavailable. Please try again shortly."` shown on `test-store-qtugcpim.myshopify.com` Add-to-Cart).
2. **Browser CORS Failure (`Access-Control-Allow-Origin: https://test-store-qtugcpim.myshopify.com, *`):**
   - Direct header inspection of upstream `https://panoryq.cartpe.in/api/category-products` (`nginx/1.28.0`) confirmed **both `POST` (`200`) and `OPTIONS` (`204`) return two duplicate `Access-Control-Allow-Origin` headers** (`https://test-store-qtugcpim.myshopify.com` and `*`).
   - Meanwhile, live `https://cart-bridge.onvoroa.com/api/categories` returned a valid single `access-control-allow-origin: https://test-store-qtugcpim.myshopify.com`.
   - When `/api/storefront/bootstrap` enabled direct browser calls by default, `storefront_direct.js` sent browser requests straight to Cartpe, triggering Chrome/WebKit CORS rejection and forcing failed/re-bootstrapped storefront fetches.

---

## Section A: Issues Identified

| ID | File & Function | Root Cause | CPU / Performance Impact | Severity |
|---|---|---|---|---|
| **A1** | `server.js` — `stripJsCommentsAndCompact()` & `getCompiledSdkBundle()` | Character-by-character `code += ...` O(n^2) concatenation + `RegExp` scanning inside `/sdk/*` bundler, keyed per arbitrary `X-Forwarded-Host` variation | Re-minification & re-gzipping burned high synchronous CPU under CDN/host header variation | **Critical** |
| **A2** | `categories.js`, `home.js`, `category_products.js`, `search.js`, `product.js` | Zero TTL catalog caching & zero in-flight request coalescing for `/api/categories`, `/api/home`, `/api/products`, `/api/search`, `/api/product/:slug` | 200 mixed catalog bursts triggered **`323` encrypted upstream round-trips** (`1,797 ms` combined CPU) instead of **6–9** | **Critical** |
| **A3** | `client.js` — `dynamicApiRequest()`, `getDerivedKey()` | No persistent HTTP/HTTPS keep-alive `Agent`; repeated WebCrypto `SHA-256` + `importKey()` on every encrypt/decrypt; uncompressed JSON responses (`gzip`/`br` ignored or decoded late); unbounded retries | Repeated TCP/TLS handshakes (~300–800 ms each live) + ~57 KB/bundle AES key derivation CPU | **Critical** |
| **A4** | `server.js` — `/health` & HTTP router | `/health` ran URL parsing, full CORS/metrics/logging pipelines, and synchronous `console.log` per check | `160x /health` probes alone burned **`437 ms` CPU** (4.37 seconds of `0.1 vCPU` quota) | **High** |
| **A5** | `server.js` — `resolveActiveMerchant()`, `store_key.js` (`decodeStoreKey()`, `verifyDomainBinding()`), `db.js` (`verifyStoreAccess()`) | Every `/api/*` request synchronously decrypted `cb_key_v1_*` AES-256-GCM, re-hashed `MASTER_KEY` via `crypto.createHash('sha256')`, normalized host arrays/Sets, and ran sequential `isKeyRevoked` + store DB lookups without coalescing | Per-request crypto + redundant allocation and Supabase REST waterfall spikes | **High** |
| **A6** | `server.js` — `sendStorefrontJson()` | Uncompressed JSON serialization on every response (`9–12 KB` raw catalog JSON), repeated `sanitizeAndRewritePublicPayload()` + `JSON.stringify` on identical cached objects, missing `Cache-Control` / `Vary` | Wasted egress bandwidth, slower mobile parsing, and repeated JSON tree walks (`~157` redundant serializations in 200-req burst) | **High** |
| **A7** | `server.js`, `client.js` — Concurrency & Rate Limits | Unbounded concurrent inbound requests & outbound upstream calls; `rateLimitMap` had only interval pruning with no hard key ceiling; `ENABLE_DIRECT_BOOTSTRAP` defaulted ON hitting broken Cartpe CORS headers | Burst overload exhausted sockets/RAM, triggered upstream `503`/`429` cascades, and caused 100% browser CORS failure against `panoryq.cartpe.in` | **High** |
| **A8** | `shopper_service.js` — `addToCart()`, `updateCartQty()`, `removeCartItem()`, `lookupPincode()`, `ensureSourceCartItems()` | Transient upstream `502`/`503`/`429` failed immediately on idempotent reads/updates; pincode lookups hit upstream/postalpincode on every request; `ensureSourceCartItems()` executed a trailing redundant `getCart()`; no retry safety separation for mutations | Shoppers hit immediate `"Upstream service temporarily unavailable"` on Cart operations; slow pincode checks (`1,009 ms` -> `268 ms`) | **High** |
| **A9** | `media_proxy.js` — `handleMediaProxyRequest()`, `sanitizeAndRewritePublicPayload()`, `sanitizePublicErrorMessage()` | No keep-alive agent; HMAC key re-derived per verify/sign; `'://'` check skipped late causing regex allocations on plain strings; chunked `Transfer-Encoding` images without `Content-Length` bypassed `mediaCache` and didn't coalesce concurrent fetches | Redundant upstream CDN fetches & wasted string regex scanning on every response field | **Medium** |
| **A10** | `shopify_bridge.js` — `createShopifyDraftCheckout()`, `checkShopifyOrderAlreadyPlaced()`, `shopifyAdminRequest()` | Sequential `await getCart()` then `await getSavedAddress()`; `1200 ms` `setTimeout` handle never `.unref()`/`clearTimeout` on error; no keep-alive agent or `GET` `429 Retry-After` backoff | Extra sequential upstream RTT during Shopify Draft Checkout creation (`+400–800 ms`) & failed webhook lookups under Shopify `429` throttling | **Medium** |
| **A11** | `Frontend-base`: `proxy-handler.ts`, `data/http/index.ts`, `useCartStore.ts`, `CheckoutPageView.tsx`, `react.tsx` | Next.js BFF lacked short catalog caching/coalescing; frontend called `/api/product` repeatedly on Add-to-Cart when `size_id` was already in memory; rapid `+/-` stepper clicks raced ahead of `addToCart` `remoteCartId`; `useCartStore.init()` and `CheckoutPageView` awaited sequentially; `logout()` awaited `refetch()` unnecessarily | Extra duplicate gateway calls, slow cart qty UI (`updateCartItem` races), and sluggish logout/checkout transitions | **Medium** |

---

## Section B: Changes Implemented

### Backend (`c:\Users\admin\Downloads\Api-Data-Extracter`)

1. **In-Process Observability (`perf_monitor.js` *(new)*, `server.js`):**
   - Added zero-dependency `perf_hooks.monitorEventLoopDelay` (20 ms resolution), delta CPU %, RSS/heap telemetry, HTTP concurrency/shedding counters, top-12 slowest routes (`MAX_ROUTE_BUCKETS = 80`), outbound upstream/Shopify request/retry/429 counters, and per-cache hit/miss rates.
   - Exposed `GET /api/admin/diagnostics` protected by `requireAdmin()` + `admin_diag_<id>` rate limit (`60/min`), stripping all secrets/tokens/credentials.
2. **Unified TTL Cache, In-Flight Request Coalescing & Outbound Concurrency Cap (`client.js`, catalog modules):**
   - Added `createTtlCache({ ttlMs, maxSize, metricName })` (with `{ bypassCache: true }` override and `DISABLE_CATALOG_CACHE=1` support). Applied across:
     - `categories.js`: `categoriesCache` & `categoryTreeCache` (10 min, max 500)
     - `home.js`: `bannersCache` (3m), `storeInfoCache` (5m), `featuredCache`/`newArrivalsCache`/`homeCache` (60s, max 300 each)
     - `category_products.js`: `categoryProductsCache` & exported `listCatalogProducts()` (`catalogProductsCache`, 30s, max 300)
     - `search.js`: `searchCache` (30s, max 250)
     - `product.js`: `productDetailCache` (45s, max 400)
     - `platform_setup.js` & `server.js` (`check-scopes`): explicitly pass `{ bypassCache: true }` for live Admin validation.
   - Added persistent keep-alive `http.Agent` / `https.Agent` (`keepAlive: true`), cached derived `CryptoKey` (`derivedKeyCache`, max 250), bounded FIFO `dnsCache` (`max 500`, 5m TTL), native `decodeResponseBuffer()` (`gzip`/`deflate`/`br`), bounded outbound semaphore (`MAX_CONCURRENT_UPSTREAM=24`, `MAX_UPSTREAM_QUEUE=120`), HTTP `429 Retry-After` parsing, jittered exponential backoff, and strict `retryOnNetwork: 'pre_send'` safety so non-idempotent writes (`addToCart`, `placeSourceOrder`, `sendOtp`, `verifyOtp`, `cancelOrder`) never duplicate after socket transmission.
3. **Gateway Fast Paths, Response Caching & Load Shedding (`server.js`):**
   - Fast-pathed `GET /health` ahead of body/rate/logging overhead (`160x /health` CPU cut from `437 ms` to `188 ms`, `-57.0%`).
   - Added `MAX_CONCURRENT_REQUESTS` (default `150`, `>= 20`) admission shedding returning `503` + `Retry-After: 2` (excluding `/health`) and hard cap `MAX_RATE_LIMIT_KEYS` (default `20000`) on `rateLimitMap` plus `server.requestTimeout = 45000`.
   - Added `resolvedMerchantCache` (max 256, 30s TTL) keyed on `db.getStatusCacheEpoch()` + cached decoded keys (`store_key.js` `decodedStoreKeyCache` max 256, cached `MASTER_KEY` SHA-256 buffer, precomputed `allowedSet` in `verifyDomainBinding()`).
   - Replaced O(n^2) concatenation in `stripJsCommentsAndCompact()` with array span slicing; cached compiled SDK template (`15s` mtime re-check) and bounded `sdkBundleCache` (`MAX_SDK_BUNDLE_CACHE = 32`); added gzip (`level: 6`) + `storefrontResponseCache` `WeakMap` (20s TTL, `<= 512 KB`) + `Cache-Control: private, max-age=20` + merged `Vary: Origin, Accept-Encoding`.
4. **CORS Fix & Direct Fallback Hardening (`server.js`, `storefront_direct.js`):**
   - Changed `/api/storefront/bootstrap` `direct_mode.enabled` to **opt-in** (`ENABLE_DIRECT_BOOTSTRAP === '1' && HIDE_SOURCE_DOMAINS !== '1'`), defaulting `false` so browsers do not send cross-origin requests directly to `panoryq.cartpe.in` (which emits invalid duplicate `Access-Control-Allow-Origin` headers).
   - Hardened `storefront_direct.js` to honor `direct_mode.enabled === false` immediately, persist disable flags in `sessionStorage` (`DIRECT_DISABLE_TTL_MS = 15m`), add `AbortController` `timedFetch`, and coalesce `homeInFlight`/`productInFlight`.
5. **Shopper, DB, Media & Shopify Optimizations (`shopper_service.js`, `db.js`, `media_proxy.js`, `shopify_bridge.js`):**
   - Updated `buildSessionContext()` in `shopper_service.js` so stale `cb_sess_v1_*` tokens whose sealed `storeUrl` mismatches the merchant's active `source_url` (e.g., mobile sessions carrying an outdated `luxelink.store` URL when active store is `panoryq.cartpe.in`) are discarded safely rather than sending requests to defunct origins (`EPROTO`).
   - Added `pincodeCache` (24h, max 1000) + keep-alive `postalHttpsAgent`; safe retries on `getCart`/`updateCartQty`/`removeCartItem`/`getSavedAddress`/`getPastOrders`/`lookupPincode`/`auth/regenerate-token`; removed redundant trailing `getCart()` in `ensureSourceCartItems()`.
   - Added `supabaseHttpsAgent` (`keepAlive: true`), parallel `Promise.all` revocation + store check with `verifyAccessInFlight` / `registeredHostsInFlight` / `publicServerUrlInFlight`, and `getStatusCacheEpoch()` in `db.js`.
   - Added chunked `<= 512 KB` buffering + `inFlightMediaLoads` coalescing + client-abort stream destroy + `'://'` regex skip + cached HMAC key in `media_proxy.js`.
   - Parallelized `Promise.all([getCart, getSavedAddress])` in `createShopifyDraftCheckout()`, cleared `1200 ms` delay timers on failure, added keep-alive agent + `GET` `429 Retry-After`/5xx retry in `shopifyAdminRequest()`.

### Frontend (`C:\Cartbridge\Frontend-base`)

- `next.config.ts`: added `images: { unoptimized: true }` to eliminate Next.js `/_next/image` internal proxy hops & sharp re-encoding over already compressed WebP assets (`17–54 KB`).
- `src/sdk/cartbridge/media.ts`, `src/components/product/ProductGallery.tsx`, `src/components/cart/CartItemRow.tsx`: added `toThumbnailMediaUrl()` downshifting Cartpe `gallery_lg` (`54,116 B`) to `gallery_sm` (`17,250 B`, `-68%`) for `80px` PDP thumbnails & cart thumbnails with `loading="lazy"` + `decoding="async"`, and kept `priority` + `fetchPriority="high"` for the hero PDP image.
- `src/sdk/cartbridge/proxy-handler.ts`: bounded anonymous catalog BFF cache + `bffInFlightGets` coalescing, `25_000 ms` upstream timeout, 1 retry on transient `GET` `502`/`503`/`504`.
- `src/data/http/index.ts`: `45s` `memorySlugToProduct` cache + `inFlightSlugLoads`, SSR `{ next: { revalidate: 30 } }` on server `getProduct()`, shared `getCachedPageOneProducts()` (`30s` + in-flight coalescing eliminating repeated `/api/products` calls from `getRelatedProducts`/`getProductById`), captured `size_id` in `memoryVariantSizeIds`, per-key sequential `enqueueKeyedCartOp` + `180 ms` stepper debounce eliminating qty race conditions.
- `src/stores/useCartStore.ts`, `src/components/cart/CartDrawer.tsx`, `src/components/checkout/CheckoutPageView.tsx` & `AddressFields.tsx`: parallelized `init()` hydration, prefetched `/checkout` when Cart Drawer opens with items, pre-warmed cart item stock details + saved shopper address (`getMe()` -> `AddressFields`) on checkout mount, and parallelized `Promise.all([validateStock(), cartbridge.getMe()])`.
- `src/app/products/[handle]/page.tsx` & `src/components/home/ProductCard.tsx`: deduplicated SSR `generateMetadata`/`ProductPage` via React `cache()` and added hover/focus PDP prefetching (`getProductByHandle`).
- `src/sdk/cartbridge/react.tsx`: eliminated blocking `await refetch()` after `verifyOtp()` (updates user state immediately via `setData` and refreshes address asynchronously) and immediate local state clear on `logout()`.

### Shopify Horizon Theme (`cartbridge-catalog.liquid`, `cartbridge-controller.liquid`, `lx-api-featured-list.liquid`)

- **Checkout Auth Continuation:** Fixed `authVerifyBtn` handler in both `cartbridge-catalog.liquid` and `cartbridge-controller.liquid` so when a logged-out user clicks `Proceed to Checkout (COD)`, verifies OTP, and already has or auto-loads a saved shipping address (`loadSavedProfile()`), checkout (`handleCheckout()` -> `/api/checkout/shopify-draft`) resumes and redirects automatically without requiring a second click.
- **OTP & Boot Waterfall Elimination:** Stopped `saveAuthSession()` from triggering redundant `GET /api/auth/me` calls on every API response carrying `session_token`, added Enter-key submit & OTP input auto-focus, and skipped guest `GET /api/cart` + `GET /api/auth/me` on boot when no `sessionToken` exists.
- **Cart Add / `+/-` Qty / Remove & Crash Fix:** Fixed infinite recursion bug in `updateLxHeaderCartCount()`, added `applyCartResponse(res.data)` so `/api/cart/add`, `/api/cart/update`, and `/api/cart/remove` render directly from the mutation payload (eliminating follow-up `GET /api/cart` round-trips), and added `0 ms` optimistic UI updates + `180 ms` per-item debouncing on `+/-` quantity steppers.
- **Categories, Latest Drops, `/collections/all`, PDP Sizes & Images:** Added client-side in-memory + `sessionStorage` caching (5 min categories/banners, 45–60s products/PDP) and `apiGetInFlight` coalescing, cached `lx-api-featured-list.liquid` (`60s`), deduplicated category pills, added `pointerenter`/`touchstart` product detail prefetching (`prefetchProduct`), added `toThumbImg()` (`gallery_lg` -> `gallery_sm`, `-68%`) + `loading="lazy" decoding="async"` on modal thumbnails, and direct `setModalImage()` with `fetchpriority="high"`.

---

## Section C: Issues Not Fixed & Structural Limitations

1. **Upstream `panoryq.cartpe.in` Server CORS Configuration:** Cartpe's `nginx/1.28.0` injects conflicting dual `Access-Control-Allow-Origin` headers (`<origin>` and `*`). Because CartBridge cannot modify third-party supplier web servers, `ENABLE_DIRECT_BOOTSTRAP` defaults to disabled (`false`) so traffic routes cleanly through CartBridge's compliant single-origin CORS headers.
2. **In-Memory Process-Local Caches vs Multi-Worker / Cold-Start Restarts:** All TTL caches, rate-limit counters, and `processedOrders` live per-Node process. After container restarts or horizontal scaling to multiple instances, first requests will run cold discovery once before caches warm, and webhook idempotency relies on Shopify tag checks alongside memory.
3. **Cartpe Upstream Non-Idempotent Mutations & Live Network Floor:** `add-to-cart`, `store/order/insert`, and `customer-check-otp` cannot safely retry after HTTP headers leave the socket (`retryOnNetwork: 'pre_send'`), and cache-miss latency remains bounded by supplier response time (`~220–2985 ms` observed locally against live `panoryq.cartpe.in`).
4. **Live Onvora Host CPU Quota (`0.1 vCPU`):** Application-level optimizations dramatically reduce per-request CPU work (measured `2.34 ms` isolated gateway CPU per mixed request locally, i.e., an estimated `~42 RPS` single-process compute capacity vs the prior uncached bottleneck), yet a `0.1 vCPU` container still caps total concurrent TLS/AES/cache-miss burst throughput (`100 ms` CPU time/sec physical ceiling).

---

## Section D: Before-and-After Comparison Table

### 1. Local & Isolated Benchmark Measurements (Verified)

| Metric / Scenario | Before / Uncached Baseline | After Optimization (Measured) | Delta / Notes |
|---|---|---|---|
| **200-req Mixed Workload — Combined Process CPU** (`bench_cpu.js`: `categories`, `home`, `products`, `product`, `sdk`) | `1,797 ms` (`--no-cache`, `323` upstream calls)<br>`1,171 ms` (with `/sdk` before minifier/WeakMap fix) | **`547 ms`** (`WITH_CACHE`, `9` upstream calls) | **-69.6% CPU** vs uncached (`-53.3%` vs pre-SDK fix); **-97.2% upstream calls** |
| **200-req Mixed Workload — Isolated Gateway-Only CPU** (`bench_gateway_isolated.js`) | Not isolated separately prior | **`468 ms`** (`2.34 ms`/req, `6` upstream calls, `0` failures) | Measured directly via `GET /api/admin/diagnostics` on child `server.js` |
| **200-req Mixed Workload — Wall Time & Avg/P95 Latency** | `1,515.8 ms` wall / `64.01 ms` avg / `119.54 ms` P95 (`--no-cache`) | **`422.8 ms` wall / `12.09 ms` avg / `23.26 ms` P95** (isolated)<br>(`472.8 ms` wall / `20.18 ms` avg / `67.52 ms` P95 combined) | **3.58x faster wall time**; **-81.1% avg latency** (isolated) |
| **`160x /health` Probe CPU** (`259.4 ms` wall before) | `437 ms` CPU | **`188 ms` CPU** (`163.7 ms` wall, `0.52 ms`/req) | **-57.0% CPU** via `/health` fast path & log suppression |
| **`40x /sdk/cartbridge.min.js` (25 varying `X-Forwarded-Host` headers)** | Part of prior `1,171 ms` combined burst before `sdkBundleCache` + O(n) minifier fix | **`125 ms` gateway CPU** (`136.3 ms` wall, `1.81 ms`/req avg) | Isolated gateway process (`bench_gateway_isolated.js`) |
| **Memory Footprint During 200-req Burst** | `69.2 MB` RSS / `11.0 MB` heap (`bench_cpu --no-cache`) | **`61.4 MB` RSS / `8.4 MB` heap** (`12.8 MB` total heap, isolated) | **-11.3% RSS**, **-23.6% heap used** |
| **Cache Hit Rates Under 200-req Mix** (`/api/admin/diagnostics`) | `0%` (catalog & decoded key caches absent) | **`98.8%` `store_key`**, **`95.2%` `catalog`**, **`92.9%` `crypto_key`**, **`97.5%` `response_buf`**, **`68.8%` `sdk`** | Measured live across 25 varying `X-Forwarded-Host` SDK requests |
| **Warm Repeat Latency & Wire Size (Local -> Live Cartpe)** (`steps/6968` -> `7168`) | `/api/categories`: `84 ms` (`9,030 B` raw)<br>`/api/home`: `466 ms` (`7,655 B` raw)<br>`/api/products`: `217–852 ms` (`12,079 B` raw)<br>`/api/product/:slug`: `649 ms` (`2,693 B` raw)<br>`/api/geo/pincode`: `268 ms` (`91 B`) | **`5 ms`** (`1,381 B` gzip, `-84.7%` bytes)<br>**`3 ms`** (`1,773 B` gzip)<br>**`2 ms`** (`2,116 B` gzip)<br>**`2 ms`** (`729 B` gzip)<br>**`1 ms`** (`67 B` gzip) | Verified against live `panoryq.cartpe.in` |

### 2. Live Production (`https://cart-bridge.onvoroa.com` — Voroa 0.1 vCPU, 512 MB RAM)

| Metric | Measured Pre-Fix Live Baseline | Post-Deploy Live Status |
|---|---|---|
| Live Voroa Container CPU % / RAM / Cgroup Throttling | ~`89%` reported in Voroa dashboard *(not directly queried via host API)* | **Not measurable until local changes are deployed to Onvora** (runtime telemetry now available post-deploy at `GET /api/admin/diagnostics`) |
| Live `GET /health` TTFB | `14,515 ms` spike (`1,068–1,357 ms` warm; `15s` IPv4 `socket hang up`) | **Pending production deployment** (local fast-path measured `0.52 ms` avg) |
| Live `GET /api/categories` (`cfOrigin`) & `GET /api/auth/me` | `5,496 ms` `cfOrigin` (`525 ms` warm); `1,434 ms` guest `/api/auth/me` | Deployed backend measured **`917.6 ms`** `/api/categories`, **`862.8 ms`** `/api/auth/me` inside 6-req concurrent burst (`3.97s` burst wall) |
| Live Product API (`arma-exchange-...`) Postman vs Concurrent Storefront | Postman: **`1.67s`** (`2.36s` cold / `1.06s` warm direct); Contended App: **`15.26s`** (pre-fix theme/SSR waterfall) | Direct warm `/api/product/...`: **`381.2 ms`** during 6-req concurrent burst (`1,272 B` gzip); Next.js SSR 30s revalidate + React `cache()` + Shopify `sessionStorage`/prefetch applied (pending storefront deploy) |
| Live Product Gallery Image (`1e7c8b3b...webp`) | `gallery_lg`: **`54,116 B`** (`3,324 ms` cold, `405.7 ms` warm; 9 thumbnails eager + `/_next/image` hop) | `gallery_sm` thumbnails: **`17,250 B`** (`-68%` bytes, `lazy`/`async`), `/_next/image` hop removed (`unoptimized: true`), `cf-cache-status` remains `DYNAMIC` |
| Browser CORS on `test-store-qtugcpim.myshopify.com` | **Blocked** (`panoryq.cartpe.in` returned dual `Access-Control-Allow-Origin: https://test-store-qtugcpim.myshopify.com, *`) | **Fixed by config + code:** `/api/storefront/bootstrap` defaults `direct_mode.enabled: false`; `storefront_direct.js` fallback & `sessionStorage` circuit breaker verified `exit 0` |

---

## Section E: Remaining Recommendations

1. **Deploy Updated Backend & Frontend Together:** Deploy `Api-Data-Extracter` to Onvora/Voroa and `Frontend-base` (where BFF caching & qty debouncing reduce gateway load further), leaving `ENABLE_DIRECT_BOOTSTRAP` unset (`false`) so browsers never hit `panoryq.cartpe.in`'s malformed CORS headers.
2. **Enable Optional `QUIET_REQUEST_LOGS=1` in Production:** Suppresses per-request routine stdout writes (`console.log`) on high-traffic API routes while retaining `[SERVER ERROR]`, `[UPSTREAM NOTICE 503]`, and `[CLIENT NOTICE]`, cutting container stdout I/O overhead further on `0.1 vCPU`.
3. **Verify Post-Deploy Telemetry via `/api/admin/diagnostics`:** After rollout, log into `/admin` and poll `GET /api/admin/diagnostics` during live storefront traffic to confirm `event_loop_ms.p95`, `process.recent_cpu_percent`, `shed_requests_503`, and `caches` hit ratios remain healthy on the live container.
4. **CDN Caching Headers at Edge (Optional Future Enhancement):** Because `/sdk/v1/*` and `/media/*` already emit strong `ETag` and `Cache-Control` headers, enabling Cloudflare/edge caching on `/sdk/v1/*` and `/media/c/*` offloads static asset traffic from Node completely.

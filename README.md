# Universal Multi-Brand Catalog API & Client

A dynamic, zero-dependency Node.js catalog extraction service and API designed for **Render deployment** and **Shopify integration**.

Users simply supply a **store URL** or **product link** (no encryption keys required). The service automatically discovers the target store's configuration, decrypts the live catalog, and returns normalized, Shopify-ready data.

---

## 🚀 Deploy to Render (Step-by-Step)

1. **Push this folder to GitHub**:
   ```bash
   git init
   git add .
   git commit -m "Initial commit"
   git branch -M main
   git remote add origin <your-github-repo-url>
   git push -u origin main
   ```

2. **Deploy on [Render.com](https://render.com)**:
   * Click **New +** -> **Web Service**.
   * Connect your GitHub repository.
   * Render will auto-detect Node.js.
   * Configure the following settings:
     * **Name**: `brand-catalog-api` (or your choice)
     * **Environment**: `Node`
     * **Build Command**: `npm install` (or leave empty)
     * **Start Command**: `npm start`
     * **Plan**: `Free`
   * Click **Create Web Service**.

Once deployed, Render provides a live URL (e.g., `https://brand-catalog-api.onrender.com`).

---

## 💻 Standalone Client Script for Users

Provide [`client_script.js`](./client_script.js) to your users. They only pass the URL:

```bash
# Set your live Render URL (optional, defaults to localhost:3000)
export API_BASE_URL="https://your-service.onrender.com"

# 1. Query any store's categories and homepage
node client_script.js https://shoegasm.in

# 2. Query a specific product directly by URL
node client_script.js https://shoegasm.in/product-detail/casablanc-a-premium-imported-all-over-printed-shirt-sale-3048-npi765326233-shoegasm
```

---

## 📡 Live REST API Endpoints

All endpoints accept `?url=<brand_store_url>`:

| Endpoint | Method | Query Parameters | Description |
| :--- | :--- | :--- | :--- |
| `/api/categories` | `GET` | `?url=https://store.in` | All product categories with CDN images |
| `/api/categories/:slug/products` | `GET` | `?url=https://store.in&page=1&limit=20` | Products inside a category |
| `/api/search` | `GET` | `?url=https://store.in&q=jordan` | Search 30,000+ shoes across catalog |
| `/api/product` | `GET` | `?url=<full_product_url>` | Full product details & Shopify variants |
| `/api/home` | `GET` | `?url=https://store.in` | Banners, categories, and trending products |
| `/health` | `GET` | — | Health check for Render uptime monitoring |

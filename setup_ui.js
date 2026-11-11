/**
 * Multi-Store Self-Service Onboarding UI (`GET /setup`)
 *
 * Allows any merchant to enter their Source URL, Shopify Domain, and Admin API Token
 * to verify live connectivity and receive a stateless AES-256 encrypted `cb_key_v1_...`.
 */

function renderSetupHtml({ masterKeyConfigured = true } = {}) {
    const devBanner = masterKeyConfigured
        ? ''
        : `<div class="cb-warn">
             <strong>Server Operator Notice:</strong> <code>MASTER_KEY</code> environment variable is not set.
             Keys generated right now use the development fallback key. Add a random <code>MASTER_KEY</code> in Render before onboarding production stores.
           </div>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>CartBridge — Connect Your Shopify Store</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f8fafc;
      color: #0f172a;
      line-height: 1.5;
      padding: 32px 16px 64px;
    }
    .cb-wrap {
      max-width: 680px;
      margin: 0 auto;
    }
    .cb-header {
      text-align: center;
      margin-bottom: 24px;
    }
    .cb-badge {
      display: inline-block;
      background: #e0f2fe;
      color: #0369a1;
      font-size: 12px;
      font-weight: 700;
      padding: 4px 12px;
      border-radius: 999px;
      margin-bottom: 10px;
      letter-spacing: 0.03em;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 28px;
      letter-spacing: -0.02em;
    }
    .cb-subtitle {
      margin: 0;
      color: #475569;
      font-size: 15px;
    }
    .cb-card {
      background: #fff;
      border: 1px solid #e2e8f0;
      border-radius: 16px;
      padding: 26px;
      box-shadow: 0 6px 24px rgba(15, 23, 42, 0.04);
      margin-bottom: 18px;
    }
    .cb-warn {
      background: #fef3c7;
      border: 1px solid #f59e0b;
      color: #92400e;
      padding: 12px 14px;
      border-radius: 10px;
      font-size: 13px;
      margin-bottom: 18px;
    }
    .cb-field {
      margin-bottom: 18px;
    }
    .cb-field label {
      display: block;
      font-size: 14px;
      font-weight: 600;
      margin-bottom: 6px;
      color: #1e293b;
    }
    .cb-input-row {
      position: relative;
      display: flex;
      gap: 8px;
    }
    .cb-field input {
      width: 100%;
      padding: 11px 14px;
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      font-size: 14px;
      outline: none;
      transition: border-color 0.15s ease;
      font-family: inherit;
    }
    .cb-field input:focus {
      border-color: #0f172a;
    }
    .cb-hint {
      font-size: 12px;
      color: #64748b;
      margin-top: 5px;
    }
    .cb-toggle-btn {
      padding: 0 14px;
      border: 1px solid #cbd5e1;
      background: #f8fafc;
      border-radius: 10px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      color: #334155;
      white-space: nowrap;
    }
    .cb-submit {
      width: 100%;
      padding: 13px 18px;
      border: none;
      border-radius: 10px;
      background: #0f172a;
      color: #fff;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease;
    }
    .cb-submit:hover { background: #1e293b; }
    .cb-submit:disabled { opacity: 0.6; cursor: wait; }

    .cb-error {
      display: none;
      margin-top: 16px;
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #b91c1c;
      padding: 12px 14px;
      border-radius: 10px;
      font-size: 14px;
    }
    .cb-result {
      display: none;
    }
    .cb-success-box {
      background: #ecfdf5;
      border: 1px solid #a7f3d0;
      color: #065f46;
      padding: 14px 16px;
      border-radius: 12px;
      font-size: 14px;
      margin-bottom: 16px;
    }
    .cb-key-box {
      background: #0f172a;
      color: #e2e8f0;
      padding: 14px;
      border-radius: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
      word-break: break-all;
      margin: 10px 0 12px;
      user-select: all;
    }
    .cb-btn-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
    }
    .cb-btn-outline {
      padding: 10px 16px;
      border: 1px solid #0f172a;
      background: #fff;
      color: #0f172a;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .cb-btn-outline:hover { background: #f1f5f9; }
    .cb-preview-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
      gap: 10px;
      margin-top: 14px;
    }
    .cb-mini-card {
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      padding: 8px;
      background: #f8fafc;
      font-size: 12px;
    }
    .cb-mini-card img {
      width: 100%;
      height: 100px;
      object-fit: contain;
      background: #fff;
      border-radius: 6px;
      margin-bottom: 6px;
    }
    details {
      margin-top: 16px;
      border-top: 1px solid #e2e8f0;
      padding-top: 14px;
      font-size: 13px;
      color: #475569;
    }
    summary {
      cursor: pointer;
      font-weight: 600;
      color: #0f172a;
    }
    ol { padding-left: 18px; margin: 8px 0 0; }
    li { margin-bottom: 6px; }
    .cb-privacy {
      text-align: center;
      font-size: 12px;
      color: #64748b;
    }
    code {
      background: #f1f5f9;
      padding: 2px 5px;
      border-radius: 4px;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <div class="cb-wrap">
    <div class="cb-header">
      <div class="cb-badge">ZERO STORAGE • MULTI-STORE • LIVE CHECKOUT</div>
      <h1>Connect Your Store to CartBridge</h1>
      <p class="cb-subtitle">
        Seal your Brand URL and Shopify credentials into an encrypted <code>cb_key_v1_...</code> token.
        Nothing is saved in our code, database, or your Shopify product catalog.
      </p>
    </div>

    ${devBanner}

    <div class="cb-card">
      <form id="connect-form">
        <div class="cb-field">
          <label for="source_url">1. Source Catalog Website URL</label>
          <input id="source_url" type="url" required placeholder="https://shoegasm.in" />
          <div class="cb-hint">Any compatible Cartpe/Selloship storefront URL you want to mirror live.</div>
        </div>

        <div class="cb-field">
          <label for="shopify_store">2. Your Shopify Store Domain</label>
          <input id="shopify_store" type="text" required placeholder="your-store-name.myshopify.com" />
          <div class="cb-hint">Your <code>.myshopify.com</code> domain (also works if you paste an <code>admin.shopify.com/store/...</code> link).</div>
        </div>

        <div class="cb-field">
          <label for="shopify_token">3. Shopify Admin API Access Token</label>
          <div class="cb-input-row">
            <input id="shopify_token" type="password" required autocomplete="off" placeholder="shpat_..." />
            <button type="button" id="toggle-token" class="cb-toggle-btn">Show</button>
          </div>
          <div class="cb-hint">Starts with <code>shpat_</code> and requires the <strong><code>write_draft_orders</code></strong> scope (not your <code>shpss_</code> secret key).</div>
        </div>

        <button type="submit" id="submit-btn" class="cb-submit">Verify Connection &amp; Generate Store Key</button>
      </form>

      <div id="error-box" class="cb-error"></div>

      <details>
        <summary>How to create a Shopify Admin API token with Draft Orders scope</summary>
        <ol>
          <li>Open your Shopify <strong>Dev Dashboard</strong> (or Settings &rarr; Apps and sales channels &rarr; Develop apps) and create an app.</li>
          <li>Under <strong>Admin API access scopes</strong>, enable <strong><code>write_draft_orders</code></strong> (you can uncheck product write scopes — CartBridge stores zero products in Shopify!).</li>
          <li>Install the app on your store and copy the <strong>Admin API access token</strong> starting with <code>shpat_</code>.</li>
        </ol>
      </details>
    </div>

    <div id="result-card" class="cb-card cb-result">
      <div id="verified-summary" class="cb-success-box"></div>
      <div style="font-size:14px; font-weight:600;">Your Encrypted CartBridge Store Key:</div>
      <div id="store-key-output" class="cb-key-box"></div>
      <div class="cb-btn-row">
        <button type="button" id="copy-key-btn" class="cb-btn-outline">Copy Store Key</button>
        <button type="button" id="copy-api-btn" class="cb-btn-outline">Copy Server API URL</button>
        <button type="button" id="test-catalog-btn" class="cb-btn-outline">Test Live Catalog Preview</button>
      </div>
      <div id="preview-area"></div>
      <details open style="margin-top:18px;">
        <summary>Next Step: Paste into Your Shopify Theme</summary>
        <ol>
          <li>In Shopify Admin: <strong>Online Store &rarr; Themes &rarr; Edit code &rarr; Sections &rarr; Add a new section</strong> named <code>cartbridge-catalog.liquid</code> and paste our Liquid template.</li>
          <li>Go to <strong>Customize theme</strong>, add the <strong>CartBridge Live Catalog</strong> section.</li>
          <li>Paste <strong>Server API URL</strong> (<code id="server-url-inline"></code>) and your <strong>CartBridge Store Key</strong> above, then click <strong>Save</strong>.</li>
        </ol>
      </details>
    </div>

    <p class="cb-privacy">
      Stateless AES-256-GCM encryption &bull; Zero server database &bull; Zero Shopify product imports
    </p>
  </div>

  <script>
    (function() {
      const apiBase = window.location.origin;
      document.getElementById('server-url-inline').textContent = apiBase;

      const form = document.getElementById('connect-form');
      const tokenInput = document.getElementById('shopify_token');
      const toggleBtn = document.getElementById('toggle-token');
      const submitBtn = document.getElementById('submit-btn');
      const errorBox = document.getElementById('error-box');
      const resultCard = document.getElementById('result-card');
      const summaryBox = document.getElementById('verified-summary');
      const keyOutput = document.getElementById('store-key-output');
      const previewArea = document.getElementById('preview-area');

      let latestKey = '';

      toggleBtn.addEventListener('click', () => {
        const isPass = tokenInput.type === 'password';
        tokenInput.type = isPass ? 'text' : 'password';
        toggleBtn.textContent = isPass ? 'Hide' : 'Show';
      });

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        errorBox.style.display = 'none';
        resultCard.style.display = 'none';
        previewArea.innerHTML = '';
        submitBtn.disabled = true;
        submitBtn.textContent = 'Verifying Shopify & Source Store...';

        try {
          const res = await fetch(apiBase + '/api/connect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source_url: document.getElementById('source_url').value.trim(),
              shopify_store: document.getElementById('shopify_store').value.trim(),
              shopify_token: tokenInput.value.trim()
            })
          });
          const json = await res.json();
          if (json.status !== 'success') {
            throw new Error(json.message || 'Verification failed');
          }

          latestKey = json.data.store_key;
          const v = json.data.verified;
          summaryBox.innerHTML =
            '<strong>Connected!</strong><br>' +
            'Shopify Store: <strong>' + escapeHtml(v.shop.name) + '</strong> (' + escapeHtml(v.shop.myshopify_domain) + ', Currency: <strong>' + escapeHtml(v.shop.currency) + '</strong>)<br>' +
            'Source Catalog: <strong>' + escapeHtml(v.source.store_name) + '</strong> (' + escapeHtml(v.source.url) + ', ' + v.source.categories_count + ' categories live)';
          keyOutput.textContent = latestKey;
          resultCard.style.display = 'block';
          resultCard.scrollIntoView({ behavior: 'smooth' });
        } catch (err) {
          errorBox.textContent = err.message;
          errorBox.style.display = 'block';
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Verify Connection & Generate Store Key';
        }
      });

      document.getElementById('copy-key-btn').addEventListener('click', async function() {
        if (!latestKey) return;
        await navigator.clipboard.writeText(latestKey);
        this.textContent = 'Copied!';
        setTimeout(() => (this.textContent = 'Copy Store Key'), 1500);
      });

      document.getElementById('copy-api-btn').addEventListener('click', async function() {
        await navigator.clipboard.writeText(apiBase);
        this.textContent = 'Copied!';
        setTimeout(() => (this.textContent = 'Copy Server API URL'), 1500);
      });

      document.getElementById('test-catalog-btn').addEventListener('click', async function() {
        if (!latestKey) return;
        this.disabled = true;
        this.textContent = 'Fetching live products...';
        previewArea.innerHTML = '';
        try {
          const res = await fetch(apiBase + '/api/products?store_key=' + encodeURIComponent(latestKey) + '&limit=4');
          const json = await res.json();
          if (json.status !== 'success') throw new Error(json.message);
          const products = json.data.products || [];
          const total = json.data.pagination?.total_in_stock || products.length;
          previewArea.innerHTML =
            '<p style="font-size:13px; color:#0f172a; margin:14px 0 4px;"><strong>Live Sample (' + total.toLocaleString() + ' total items):</strong></p>' +
            '<div class="cb-preview-grid">' +
            products.map(p =>
              '<div class="cb-mini-card">' +
                '<img src="' + escapeHtml(p.image_url || '') + '" alt="" />' +
                '<div style="font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + escapeHtml(p.name) + '</div>' +
                '<div>' + escapeHtml(String(p.price)) + '</div>' +
              '</div>'
            ).join('') +
            '</div>';
        } catch (err) {
          previewArea.innerHTML = '<p style="color:#b91c1c; font-size:13px;">Preview failed: ' + escapeHtml(err.message) + '</p>';
        } finally {
          this.disabled = false;
          this.textContent = 'Test Live Catalog Preview';
        }
      });

      function escapeHtml(str) {
        return String(str)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      }
    })();
  </script>
</body>
</html>`;
}

module.exports = {
    renderSetupHtml
};

/**
 * CartBridge Stateless Merchant Onboarding UI (`/setup`)
 * Zero database or server storage: generates an encrypted `cb_key_v1_...` token
 * safe to paste into any merchant's Shopify Theme settings.
 */

function renderSetupPage(defaultCallbackBase = '') {
    let cleanCallback = '';
    try {
        if (defaultCallbackBase) {
            const u = new URL(defaultCallbackBase);
            if (u.protocol === 'https:' || u.protocol === 'http:') {
                cleanCallback = u.origin;
            }
        }
    } catch {
        cleanCallback = '';
    }
    const safeCallback = String(cleanCallback)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>CartBridge Store Setup</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f3f4f6;
      color: #111827;
      padding: 32px 16px;
    }
    .card {
      max-width: 680px;
      margin: 0 auto;
      background: #fff;
      border: 1px solid #e5e7eb;
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.04);
    }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p.sub { margin: 0 0 22px; color: #6b7280; font-size: 14px; line-height: 1.5; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 14px 0 6px; }
    input {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #d1d5db;
      border-radius: 8px;
      font-size: 14px;
    }
    .hint { font-size: 12px; color: #6b7280; margin-top: 4px; }
    button {
      margin-top: 20px;
      width: 100%;
      padding: 12px;
      border: none;
      border-radius: 9px;
      background: #111827;
      color: #fff;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
    }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .result {
      margin-top: 22px;
      padding: 16px;
      border-radius: 10px;
      display: none;
      font-size: 13px;
      line-height: 1.5;
    }
    .result.ok { display: block; background: #ecfdf5; border: 1px solid #6ee7b7; color: #065f46; }
    .result.err { display: block; background: #fef2f2; border: 1px solid #fca5a5; color: #991b1b; }
    .token-box {
      margin-top: 10px;
      padding: 10px;
      background: #fff;
      border: 1px solid #d1d5db;
      border-radius: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      word-break: break-all;
      color: #111827;
    }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: #e5e7eb;
      margin: 2px 4px 2px 0;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>CartBridge Multi-Store Setup</h1>
    <p class="sub">
      Stateless merchant connection: your Shopify Admin token is encrypted into a safe <code>store_key</code> for your theme.
      Nothing is stored on this server or inside Shopify's product catalog.
    </p>

    <form id="setupForm">
      <label for="source_url">Source Store URL</label>
      <input id="source_url" type="url" placeholder="https://supplier-store.com" required />

      <label for="shopify_store">Shopify Store Domain</label>
      <input id="shopify_store" type="text" placeholder="your-store.myshopify.com" required />

      <label for="shopify_token">Shopify Admin API Access Token</label>
      <input id="shopify_token" type="password" placeholder="shpat_..." required />
      <div class="hint">Must start with <code>shpat_</code>. Found under <strong>API credentials &rarr; Admin API access token</strong> (click <em>Install app</em> to reveal). Do <strong>not</strong> enter the API Key or Client ID. Required scopes: <code>write_draft_orders</code> and <code>read_orders</code>.</div>

      <label for="webhook_secret">Shopify App Client / Webhook Secret</label>
      <input id="webhook_secret" type="password" placeholder="shpss_..." />
      <div class="hint">Used to verify incoming Shopify <code>orders/create</code> webhooks cleanly per store.</div>

      <label for="callback_base_url">Public CartBridge Server URL</label>
      <input id="callback_base_url" type="url" value="${safeCallback}" placeholder="https://your-service.onrender.com" />

      <button type="submit" id="submitBtn">Verify, Register Webhook &amp; Generate Store Key</button>
    </form>

    <div id="resultBox" class="result"></div>
  </div>

  <script>
    const form = document.getElementById('setupForm');
    const btn = document.getElementById('submitBtn');
    const box = document.getElementById('resultBox');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      btn.disabled = true;
      btn.textContent = 'Verifying connections...';
      box.className = 'result';
      box.innerHTML = '';

      try {
        const tokenVal = document.getElementById('shopify_token').value.trim();
        if (!tokenVal.startsWith('shpat_')) {
          throw new Error("Invalid token format: Shopify Admin API Access Tokens start with 'shpat_'. It looks like you entered the App API Key / Client ID instead. In Shopify Admin -> Settings -> Apps and sales channels -> Develop apps -> [Your App] -> API credentials, click 'Install app' to reveal your Admin API access token.");
        }

        const res = await fetch('/api/setup/store-key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source_url: document.getElementById('source_url').value.trim(),
            shopify_store: document.getElementById('shopify_store').value.trim(),
            shopify_token: document.getElementById('shopify_token').value.trim(),
            webhook_secret: document.getElementById('webhook_secret').value.trim(),
            callback_base_url: document.getElementById('callback_base_url').value.trim()
          })
        });
        const data = await res.json();
        if (!res.ok || data.status !== 'success') {
          throw new Error(data.message || 'Setup failed');
        }
        const escHtml = (val) => String(val ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
        const d = data.data;
        const missingHtml = d.missing_scopes && d.missing_scopes.length
          ? '<p><strong>Missing Shopify Scopes:</strong> ' + d.missing_scopes.map(s => '<span class="badge">' + escHtml(s) + '</span>').join('') + '</p>'
          : '<p><strong>Checkout Scopes:</strong> All required scopes ready!</p>';

        box.className = 'result ok';
        box.innerHTML =
          '<strong>Connected to ' + escHtml(d.shopify_shop_name) + ' (' + escHtml(d.shopify_currency) + ')</strong>' +
          '<p>Source Catalog: ' + escHtml(d.source_store) + ' (' + escHtml(d.categories_found) + ' categories)</p>' +
          '<p><strong>Domain Lock:</strong> 🔒 Token locked to <code>' + escHtml(d.shopify_domain || d.shopify_shop_name) + '</code> (valid only on this Shopify domain)</p>' +
          missingHtml +
          '<p><strong>Webhook status:</strong> ' + escHtml(d.webhook_status) + '</p>' +
          '<p><strong>Paste this Store Key into your Shopify Theme Section ("CartBridge Store Key"):</strong></p>' +
          '<div class="token-box" id="keyOut"></div>';
        document.getElementById('keyOut').textContent = d.store_key;
      } catch (err) {
        box.className = 'result err';
        box.textContent = err.message;
      } finally {
        btn.disabled = false;
        btn.textContent = 'Verify, Register Webhook & Generate Store Key';
      }
    });
  </script>
</body>
</html>`;
}

module.exports = { renderSetupPage };

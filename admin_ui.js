/**
 * Enterprise Minimalist Admin Panel UI for CartBridge
 *
 * Light Theme (Linear / Stripe / Vercel aesthetic):
 * - Pure white cards & panels with subtle 1px border (#e2e8f0).
 * - Canvas background: clean off-white (#f8fafc).
 * - High-contrast typography: rich dark slate (#0f172a), medium slate (#475467), subtle slate (#64748b).
 * - Responsive table container with smooth horizontal scroll and completely hidden scrollbars.
 * - Minimum column widths so text/data is never clipped or unreadable.
 */

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderAdminLoginPage(errorMessage = '', redirectUrl = '/admin') {
    const errorHtml = errorMessage ? `<div class="error-banner">${escapeHtml(errorMessage)}</div>` : '';
    const safeRedirect = escapeHtml(redirectUrl || '/admin');

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign In &mdash; CartBridge Admin</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; width: 100%; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: #f8fafc;
      color: #0f172a;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      -webkit-font-smoothing: antialiased;
    }
    * {
      scrollbar-width: none;
      -ms-overflow-style: none;
    }
    *::-webkit-scrollbar {
      display: none;
      width: 0;
      height: 0;
    }
    .login-container {
      width: 100%;
      max-width: 380px;
    }
    .brand-header {
      margin-bottom: 28px;
      text-align: left;
    }
    .brand-mark {
      width: 38px;
      height: 38px;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 16px;
      color: #0f172a;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05);
    }
    .login-title {
      font-size: 20px;
      font-weight: 600;
      letter-spacing: -0.02em;
      color: #0f172a;
    }
    .login-sub {
      font-size: 13px;
      color: #64748b;
      margin-top: 6px;
      line-height: 1.45;
    }
    .login-card {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      padding: 28px;
      box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05), 0 2px 4px -2px rgba(0, 0, 0, 0.05);
    }
    .error-banner {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #b91c1c;
      padding: 10px 12px;
      border-radius: 6px;
      font-size: 13px;
      margin-bottom: 20px;
    }
    .form-group { margin-bottom: 18px; }
    label {
      display: block;
      font-size: 12px;
      font-weight: 500;
      color: #334155;
      margin-bottom: 6px;
    }
    input {
      width: 100%;
      height: 38px;
      padding: 0 12px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      color: #0f172a;
      font-size: 13px;
      outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    input:focus {
      border-color: #0f172a;
      box-shadow: 0 0 0 1px #0f172a;
    }
    input::placeholder { color: #94a3b8; }
    .btn-submit {
      width: 100%;
      height: 38px;
      margin-top: 8px;
      background: #0f172a;
      color: #ffffff;
      border: none;
      border-radius: 6px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.15s;
    }
    .btn-submit:hover { background: #1e293b; }
    .btn-submit:disabled { opacity: 0.5; cursor: not-allowed; }
    .login-footer {
      text-align: center;
      font-size: 11px;
      color: #94a3b8;
      margin-top: 24px;
    }
  </style>
</head>
<body>
  <div class="login-container">
    <div class="brand-header">
      <div class="brand-mark">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
          <path d="m3.3 7 8.7 5 8.7-5"/>
          <path d="M12 22V12"/>
        </svg>
      </div>
      <h1 class="login-title">CartBridge Admin</h1>
      <p class="login-sub">Sign in with your administrator credentials to manage stores and platform settings.</p>
    </div>

    <div class="login-card">
      ${errorHtml}
      <form method="POST" action="/admin/login">
        <input type="hidden" name="redirect" value="${safeRedirect}" />
        <div class="form-group">
          <label for="email">Email</label>
          <input id="email" name="email" type="email" placeholder="admin@cartbridge.io" required autofocus />
        </div>

        <div class="form-group" style="margin-bottom: 24px;">
          <label for="password">Password</label>
          <input id="password" name="password" type="password" placeholder="••••••••••••" required />
        </div>

        <button type="submit" id="submitBtn" class="btn-submit">Continue</button>
      </form>
    </div>
    <div class="login-footer">Protected Enterprise Gateway &bull; Encrypted Session</div>
  </div>
</body>
</html>`;
}

function renderAdminDashboardPage({ admin, callbackBase = '', savedServerUrl = '', requestOrigin = '' }) {
    const safeAdminEmail = escapeHtml(admin?.email || 'Admin');
    const safeAdminRole = escapeHtml(admin?.role || 'superadmin');
    const safeCallback = escapeHtml(callbackBase || '');
    const safeSavedServerUrl = escapeHtml(savedServerUrl || '');
    const safeRequestOrigin = escapeHtml(requestOrigin || '');
    const hasSavedServerUrl = Boolean(savedServerUrl);

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CartBridge Admin</title>
  <style>
    /* Reset & Base Tokens (Clean Modern SaaS Light Palette) */
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      height: 100%;
      width: 100%;
      overflow: hidden;
      background: #f8fafc;
      color: #0f172a;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }

    /* Scrollbar System (Completely hidden visually while preserving smooth scrolling) */
    * {
      scrollbar-width: none;
      -ms-overflow-style: none;
    }
    *::-webkit-scrollbar {
      display: none;
      width: 0;
      height: 0;
    }

    /* App Shell */
    .app-layout {
      display: flex;
      height: 100vh;
      width: 100%;
      overflow: hidden;
      background: #f8fafc;
    }

    /* Sidebar */
    .sidebar {
      width: 220px;
      min-width: 220px;
      max-width: 220px;
      background: #ffffff;
      border-right: 1px solid #e2e8f0;
      display: flex;
      flex-direction: column;
      flex-shrink: 0;
      z-index: 100;
    }
    .sidebar-header {
      height: 56px;
      padding: 0 16px;
      display: flex;
      align-items: center;
      gap: 10px;
      border-bottom: 1px solid #e2e8f0;
      background: #ffffff;
    }
    .brand-icon {
      width: 26px;
      height: 26px;
      background: #f1f5f9;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #0f172a;
      flex-shrink: 0;
    }
    .brand-title {
      font-size: 13px;
      font-weight: 600;
      letter-spacing: -0.01em;
      color: #0f172a;
    }
    .brand-pill {
      font-size: 10px;
      font-weight: 500;
      color: #64748b;
      background: #f1f5f9;
      border: 1px solid #e2e8f0;
      padding: 1px 6px;
      border-radius: 4px;
      margin-left: auto;
    }

    .nav-menu {
      list-style: none;
      padding: 12px 8px;
      flex: 1;
      overflow-y: auto;
      overflow-x: hidden;
    }
    .nav-menu li { margin-bottom: 2px; }
    .nav-item {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 10px;
      border-radius: 6px;
      color: #475467;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      transition: background 0.12s, color 0.12s;
    }
    .nav-item:hover {
      background: #f1f5f9;
      color: #0f172a;
    }
    .nav-item.active {
      background: #f1f5f9;
      color: #0f172a;
      font-weight: 600;
    }
    .nav-icon {
      width: 16px;
      height: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #64748b;
      flex-shrink: 0;
    }
    .nav-item:hover .nav-icon,
    .nav-item.active .nav-icon {
      color: #0f172a;
    }

    .sidebar-footer {
      padding: 12px 14px;
      border-top: 1px solid #e2e8f0;
      background: #ffffff;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .user-block {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .user-avatar {
      width: 26px;
      height: 26px;
      background: #e2e8f0;
      color: #0f172a;
      font-size: 11px;
      font-weight: 600;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .user-meta { min-width: 0; }
    .user-email {
      font-size: 12px;
      font-weight: 500;
      color: #0f172a;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .user-role {
      font-size: 10px;
      color: #64748b;
      text-transform: uppercase;
      letter-spacing: 0.02em;
      font-weight: 500;
    }
    .btn-logout {
      background: transparent;
      border: none;
      color: #64748b;
      padding: 6px;
      border-radius: 4px;
      cursor: pointer;
      display: flex;
      align-items: center;
      text-decoration: none;
      transition: color 0.12s, background 0.12s;
    }
    .btn-logout:hover {
      color: #0f172a;
      background: #f1f5f9;
    }

    /* Main Content Area */
    .main-viewport {
      flex: 1;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: #f8fafc;
      min-width: 0;
    }
    .topbar {
      height: 56px;
      border-bottom: 1px solid #e2e8f0;
      padding: 0 22px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-shrink: 0;
      background: #ffffff;
    }
    .breadcrumb-title {
      font-size: 14px;
      font-weight: 600;
      color: #0f172a;
    }
    .topbar-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .btn-top-action {
      height: 32px;
      padding: 0 12px;
      background: #0f172a;
      color: #ffffff;
      border: none;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.12s;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .btn-top-action:hover { background: #1e293b; }

    .content-scrollable {
      flex: 1;
      overflow-y: auto;
      overflow-x: hidden;
      padding: 22px;
      min-width: 0;
    }

    .tab-content { display: none; width: 100%; max-width: 100%; min-width: 0; }
    .tab-content.active { display: block; }

    /* Stat KPI Cards Grid */
    .stats-row {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 14px;
      margin-bottom: 24px;
      width: 100%;
    }
    .kpi-card {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 16px 18px;
      min-width: 0;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
    }
    .kpi-label {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #64748b;
    }
    .kpi-value {
      font-size: 26px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: #0f172a;
      margin-top: 6px;
    }
    .kpi-indicator {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      color: #64748b;
      margin-top: 4px;
    }
    .dot-indicator {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #94a3b8;
    }
    .dot-green { background: #10b981; }
    .dot-red { background: #ef4444; }

    /* Card Panels */
    .panel {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      margin-bottom: 24px;
      overflow: hidden;
      width: 100%;
      max-width: 100%;
      min-width: 0;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
    }
    .panel-header {
      padding: 18px 20px;
      border-bottom: 1px solid #e2e8f0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      background: #ffffff;
    }
    .panel-title {
      font-size: 14px;
      font-weight: 600;
      color: #0f172a;
    }
    .panel-sub {
      font-size: 12px;
      color: #64748b;
      margin-top: 2px;
    }

    /* Filters & Search Toolbar */
    .toolbar-row {
      padding: 14px 20px;
      border-bottom: 1px solid #e2e8f0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      flex-wrap: wrap;
      background: #ffffff;
    }
    .search-input-wrap {
      display: flex;
      align-items: center;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      padding: 0 10px;
      height: 32px;
      width: 280px;
      gap: 8px;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    .search-input-wrap:focus-within {
      border-color: #0f172a;
      box-shadow: 0 0 0 1px #0f172a;
    }
    .search-input-wrap input {
      background: transparent;
      border: none;
      color: #0f172a;
      font-size: 12px;
      outline: none;
      width: 100%;
    }
    .search-input-wrap input::placeholder { color: #94a3b8; }
    .search-icon-svg { color: #64748b; flex-shrink: 0; }

    /* Segmented Control */
    .segmented-control {
      display: inline-flex;
      background: #f1f5f9;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 2px;
      gap: 2px;
    }
    .seg-btn {
      padding: 4px 10px;
      font-size: 12px;
      font-weight: 500;
      color: #64748b;
      background: transparent;
      border: none;
      border-radius: 4px;
      cursor: pointer;
      transition: background 0.12s, color 0.12s;
    }
    .seg-btn:hover { color: #0f172a; }
    .seg-btn.active {
      background: #ffffff;
      color: #0f172a;
      font-weight: 600;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
    }

    /* Tables (Smooth scroll with hidden scrollbar visuals) */
    .table-container {
      width: 100%;
      max-width: 100%;
      min-width: 0;
      overflow-x: auto;
      overflow-y: hidden;
      -webkit-overflow-scrolling: touch;
      scrollbar-width: none;
      -ms-overflow-style: none;
    }
    .table-container::-webkit-scrollbar {
      display: none;
      width: 0;
      height: 0;
    }
    table {
      width: 100%;
      table-layout: fixed;
      border-collapse: collapse;
      font-size: 13px;
      text-align: left;
    }
    .recent-table { min-width: 640px; }
    .stores-table { min-width: 990px; }
    thead th {
      height: 38px;
      padding: 0 12px;
      background: #f8fafc;
      color: #475467;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      border-bottom: 1px solid #e2e8f0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    tbody tr {
      border-bottom: 1px solid #f1f5f9;
      transition: background 0.1s;
    }
    tbody tr:last-child { border-bottom: none; }
    tbody tr:hover { background: #f8fafc; }
    tbody td {
      padding: 12px 12px;
      color: #334155;
      vertical-align: middle;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Status Pills */
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 500;
      padding: 2px 8px;
      border-radius: 9999px;
    }
    .status-pill.active {
      background: #ecfdf5;
      border: 1px solid #a7f3d0;
      color: #065f46;
    }
    .status-pill.disabled {
      background: #f1f5f9;
      border: 1px solid #e2e8f0;
      color: #64748b;
    }
    .status-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
    }
    .status-dot.active { background: #10b981; }
    .status-dot.disabled { background: #94a3b8; }

    /* Missing Scopes / Token Alerts */
    .scope-banner {
      display: none;
      background: #fffbeb;
      border: 1px solid #fde68a;
      border-radius: 8px;
      padding: 14px 18px;
      margin-bottom: 18px;
      color: #92400e;
    }
    .scope-banner.active { display: block; }
    .scope-banner-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .scope-banner-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 600;
      color: #92400e;
    }
    .scope-banner-list {
      margin-top: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .scope-banner-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      background: rgba(255, 255, 255, 0.78);
      border: 1px solid #fde68a;
      border-radius: 6px;
      padding: 8px 12px;
      font-size: 12px;
    }
    .scope-badges {
      margin-top: 5px;
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      white-space: normal;
    }
    .scope-pill-warn {
      display: inline-block;
      background: #fef3c7;
      border: 1px solid #fcd34d;
      color: #92400e;
      font-family: ui-monospace, Menlo, monospace;
      font-size: 10px;
      font-weight: 500;
      padding: 1px 6px;
      border-radius: 4px;
      line-height: 1.4;
      white-space: nowrap;
    }
    .token-pill-err {
      display: inline-block;
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #b91c1c;
      font-size: 10px;
      font-weight: 500;
      padding: 1px 6px;
      border-radius: 4px;
      line-height: 1.4;
      white-space: nowrap;
    }
    .platform-badge {
      display: inline-flex;
      align-items: center;
      font-size: 10px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      line-height: 1.4;
      white-space: nowrap;
      vertical-align: middle;
      margin-left: 6px;
      border: 1px solid transparent;
    }
    .platform-shopify { background: #ecfdf5; color: #047857; border-color: #a7f3d0; }
    .platform-custom { background: #eff6ff; color: #1d4ed8; border-color: #bfdbfe; }
    .platform-wordpress { background: #f5f3ff; color: #6d28d9; border-color: #ddd6fe; }
    .setup-warn-box {
      margin-top: 10px;
      margin-bottom: 12px;
      padding: 10px 12px;
      background: #fffbeb;
      border: 1px solid #fde68a;
      border-radius: 6px;
      color: #92400e;
      font-size: 12px;
    }

    /* Minimal Switch Component */
    .switch-wrap {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
    }
    .switch {
      position: relative;
      display: inline-block;
      width: 32px;
      height: 18px;
      flex-shrink: 0;
    }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute;
      cursor: pointer;
      top: 0; left: 0; right: 0; bottom: 0;
      background-color: #cbd5e1;
      transition: .15s;
      border-radius: 18px;
    }
    .slider:before {
      position: absolute;
      content: "";
      height: 14px;
      width: 14px;
      left: 2px;
      bottom: 2px;
      background-color: #ffffff;
      transition: .15s;
      border-radius: 50%;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.15);
    }
    input:checked + .slider { background-color: #10b981; }
    input:checked + .slider:before {
      transform: translateX(14px);
      background-color: #ffffff;
    }

    /* Buttons */
    .btn-icon-subtle {
      background: #ffffff;
      border: 1px solid #cbd5e1;
      color: #0f172a;
      height: 24px;
      padding: 0 8px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      transition: all 0.12s;
    }
    .btn-icon-subtle:hover {
      background: #f1f5f9;
      border-color: #94a3b8;
    }
    .btn-danger-subtle {
      background: #ffffff;
      border: 1px solid #fecaca;
      color: #dc2626;
      height: 26px;
      padding: 0 10px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      transition: all 0.12s;
    }
    .btn-danger-subtle:hover {
      background: #fef2f2;
      border-color: #f87171;
      color: #b91c1c;
    }
    .btn-secondary {
      height: 32px;
      padding: 0 12px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      color: #0f172a;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.12s, border-color 0.12s;
    }
    .btn-secondary:hover {
      background: #f8fafc;
      border-color: #94a3b8;
    }

    /* Form Layouts (Setup & Settings) */
    .form-container {
      max-width: 640px;
      padding: 24px 20px;
      background: #ffffff;
    }
    .grid-2col {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
    }
    .form-field { margin-bottom: 18px; }
    .form-field label {
      display: block;
      font-size: 12px;
      font-weight: 500;
      color: #334155;
      margin-bottom: 6px;
    }
    .form-field input,
    .form-field select {
      width: 100%;
      height: 36px;
      padding: 0 12px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      color: #0f172a;
      font-size: 13px;
      outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    .form-field input:focus,
    .form-field select:focus {
      border-color: #0f172a;
      box-shadow: 0 0 0 1px #0f172a;
    }
    .field-hint {
      font-size: 11px;
      color: #64748b;
      margin-top: 5px;
      line-height: 1.4;
    }
    .field-hint strong { color: #334155; }
    .field-hint code {
      font-family: ui-monospace, Menlo, monospace;
      background: #f1f5f9;
      padding: 1px 5px;
      border-radius: 3px;
      border: 1px solid #e2e8f0;
      color: #0f172a;
    }

    .btn-primary {
      height: 36px;
      padding: 0 16px;
      background: #0f172a;
      color: #ffffff;
      border: none;
      border-radius: 6px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.12s;
    }
    .btn-primary:hover { background: #1e293b; }
    .btn-primary:disabled { opacity: 0.5; cursor: not-allowed; }

    /* Results Box */
    .setup-result {
      margin-top: 20px;
      padding: 16px;
      border-radius: 6px;
      display: none;
      font-size: 13px;
      line-height: 1.5;
    }
    .setup-result.ok {
      display: block;
      background: #ecfdf5;
      border: 1px solid #a7f3d0;
      color: #065f46;
    }
    .setup-result.err {
      display: block;
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #b91c1c;
    }
    .token-display {
      margin-top: 10px;
      padding: 10px 12px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      font-family: ui-monospace, Menlo, monospace;
      font-size: 12px;
      word-break: break-all;
      color: #0f172a;
    }

    /* Modal Dialog */
    .modal-overlay {
      position: fixed;
      top: 0; left: 0; right: 0; bottom: 0;
      background: rgba(15, 23, 42, 0.4);
      backdrop-filter: blur(4px);
      display: none;
      align-items: center;
      justify-content: center;
      z-index: 1000;
      padding: 20px;
    }
    .modal-overlay.active { display: flex; }
    .modal-box {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      width: 100%;
      max-width: 420px;
      padding: 22px;
      box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1);
    }
    .modal-box-wide {
      max-width: 580px;
      max-height: 90vh;
      overflow-y: auto;
    }
    .edit-key-note {
      background: #f0fdf4;
      border: 1px solid #bbf7d0;
      color: #166534;
      border-radius: 6px;
      padding: 9px 12px;
      font-size: 12px;
      margin-bottom: 16px;
      line-height: 1.45;
    }
    .edit-error-box {
      display: none;
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #b91c1c;
      border-radius: 6px;
      padding: 9px 12px;
      font-size: 12px;
      margin-bottom: 14px;
      line-height: 1.45;
    }
    .edit-error-box.active { display: block; }
    .modal-title { font-size: 15px; font-weight: 600; color: #0f172a; margin-bottom: 8px; }
    .modal-desc { font-size: 13px; color: #475467; line-height: 1.5; margin-bottom: 22px; }
    .modal-actions { display: flex; justify-content: flex-end; gap: 8px; }
    .btn-danger {
      height: 32px;
      padding: 0 14px;
      background: #ef4444;
      border: none;
      color: #ffffff;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .btn-danger:hover { background: #dc2626; }

    /* Minimal Toast */
    #toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      background: #0f172a;
      color: #ffffff;
      padding: 10px 16px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 500;
      display: none;
      box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.1);
      z-index: 2000;
    }

    /* Responsive adjustments */
    @media (max-width: 1024px) {
      .sidebar {
        width: 196px;
        min-width: 196px;
        max-width: 196px;
      }
      .topbar { padding: 0 18px; }
      .content-scrollable { padding: 18px; }
      .stats-row { grid-template-columns: repeat(2, 1fr); }
    }
    @media (max-width: 768px) {
      html, body {
        height: auto;
        min-height: 100%;
        overflow-x: hidden;
        overflow-y: auto;
      }
      .app-layout {
        flex-direction: column;
        height: auto;
        min-height: 100vh;
        overflow: visible;
      }
      .main-viewport {
        overflow: visible;
      }
      .content-scrollable {
        overflow: visible;
        padding: 14px;
      }
      .sidebar {
        width: 100%;
        min-width: 100%;
        max-width: 100%;
        height: auto;
        border-right: none;
        border-bottom: 1px solid #e2e8f0;
      }
      .sidebar-header {
        height: 48px;
        padding: 0 14px;
      }
      .nav-menu {
        display: flex;
        flex-wrap: wrap;
        padding: 6px 10px;
        gap: 4px;
      }
      .nav-menu li { margin-bottom: 0; flex-shrink: 0; }
      .nav-item { padding: 6px 8px; gap: 6px; font-size: 12px; white-space: nowrap; }
      .sidebar-footer { padding: 8px 14px; }
      .topbar {
        padding: 10px 14px;
        height: auto;
        min-height: 50px;
        flex-wrap: wrap;
        gap: 10px;
      }
      .panel-header { padding: 14px 16px; }
      .toolbar-row { padding: 12px 14px; gap: 10px; }
      .search-input-wrap { width: 100%; }
      .segmented-control { width: 100%; }
      .segmented-control .seg-btn { flex: 1; text-align: center; }
      .form-container { padding: 18px 16px; }
      .stats-row { grid-template-columns: repeat(2, 1fr); gap: 10px; }
      .grid-2col { grid-template-columns: 1fr; }
    }
    @media (max-width: 480px) {
      .stats-row { grid-template-columns: 1fr; }
      .kpi-value { font-size: 22px; }
      .modal-box { padding: 18px; }
      .modal-actions { flex-direction: column-reverse; }
      .modal-actions button { width: 100%; }
      #toast {
        left: 14px;
        right: 14px;
        bottom: 14px;
        text-align: center;
      }
    }
  </style>
</head>
<body>

  <div class="app-layout">

    <!-- Sidebar Navigation -->
    <aside class="sidebar">
      <div class="sidebar-header">
        <div class="brand-icon">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
            <path d="m3.3 7 8.7 5 8.7-5"/>
            <path d="M12 22V12"/>
          </svg>
        </div>
        <span class="brand-title">CartBridge</span>
        <span class="brand-pill">Admin</span>
      </div>

      <ul class="nav-menu">
        <li>
          <a class="nav-item active" data-tab="dashboard">
            <span class="nav-icon">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/>
                <rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>
              </svg>
            </span>
            Dashboard
          </a>
        </li>
        <li>
          <a class="nav-item" data-tab="stores">
            <span class="nav-icon">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="m2 7 4.41-4.41A2 2 0 0 1 7.83 2h8.34a2 2 0 0 1 1.42.59L22 7"/>
                <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/>
                <path d="M15 22v-4a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v4"/>
                <path d="M2 7h20"/>
              </svg>
            </span>
            Users &amp; Stores
          </a>
        </li>
        <li>
          <a class="nav-item" data-tab="setup">
            <span class="nav-icon">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
              </svg>
            </span>
            User Setup
          </a>
        </li>
        <li>
          <a class="nav-item" data-tab="servers">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="8" rx="2" ry="2"/><rect x="2" y="14" width="20" height="8" rx="2" ry="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg>
            Servers
          </a>
          <a class="nav-item" data-tab="settings">
            <span class="nav-icon">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/>
                <circle cx="12" cy="12" r="3"/>
              </svg>
            </span>
            Settings
          </a>
        </li>
      </ul>

      <div class="sidebar-footer">
        <div class="user-block">
          <div class="user-avatar">${safeAdminEmail.charAt(0).toUpperCase()}</div>
          <div class="user-meta">
            <div class="user-email" title="${safeAdminEmail}">${safeAdminEmail}</div>
            <div class="user-role">${safeAdminRole}</div>
          </div>
        </div>
        <a href="/admin/logout" class="btn-logout" title="Sign out">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>
          </svg>
        </a>
      </div>
    </aside>

    <!-- Main Content Area -->
    <main class="main-viewport">
      <header class="topbar">
        <div class="breadcrumb-title" id="pageHeading">Dashboard</div>
        <div class="topbar-actions">
          <button class="btn-top-action" onclick="switchTab('setup')">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
            Connect Store
          </button>
        </div>
      </header>

      <div class="content-scrollable">

        <!-- TAB 1: DASHBOARD -->
        <section id="tab-dashboard" class="tab-content active">
          <div id="dashboardScopeAlert" class="scope-banner"></div>
          <div class="stats-row">
            <div class="kpi-card">
              <div class="kpi-label">Registered Users</div>
              <div class="kpi-value" id="statUsers">-</div>
              <div class="kpi-indicator">Store owners &amp; merchants</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Connected Stores</div>
              <div class="kpi-value" id="statStores">-</div>
              <div class="kpi-indicator">Total tenant deployments</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Active Stores</div>
              <div class="kpi-value" id="statActive">-</div>
              <div class="kpi-indicator">
                <span class="dot-indicator dot-green"></span> Operational
              </div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Disabled Stores</div>
              <div class="kpi-value" id="statDisabled">-</div>
              <div class="kpi-indicator">
                <span class="dot-indicator dot-red"></span> Unpaid / suspended
              </div>
            </div>
          </div>

          <div class="panel">
            <div class="panel-header">
              <div>
                <div class="panel-title">Recent Stores</div>
                <div class="panel-sub">Latest connected store deployments across Shopify, Custom (Next.js), and WordPress</div>
              </div>
              <button class="btn-secondary" onclick="switchTab('stores')">View All &rarr;</button>
            </div>
            <div class="table-container">
              <table class="recent-table">
                <thead>
                  <tr>
                    <th style="width: 32%;">Store &amp; Platform</th>
                    <th style="width: 34%;">Source Catalog</th>
                    <th style="width: 16%;">Status</th>
                    <th style="width: 18%;">Connected</th>
                  </tr>
                </thead>
                <tbody id="recentStoresTable">
                  <tr><td colspan="4" style="text-align: center; color: #64748b; padding: 28px;">Loading store data...</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- TAB 2: USERS & STORES -->
        <section id="tab-stores" class="tab-content">
          <div id="storesScopeAlert" class="scope-banner"></div>
          <div class="panel">
            <div class="panel-header">
              <div>
                <div class="panel-title">Stores &amp; Tenants</div>
                <div class="panel-sub">Toggle store connectivity to enable or suspend storefront access for unpaid clients.</div>
              </div>
              <button type="button" class="btn-secondary" id="checkAllScopesBtn" onclick="recheckAllStoreScopes()">Check Scopes</button>
            </div>

            <div class="toolbar-row">
              <div class="search-input-wrap">
                <svg class="search-icon-svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>
                </svg>
                <input type="text" id="storeSearchInput" placeholder="Search stores, domains, IDs, emails..." oninput="handleSearch()" />
              </div>

              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                <select id="platformFilterSelect" onchange="handlePlatformFilter()" style="height: 32px; padding: 0 10px; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 12px; color: #0f172a; outline: none;">
                  <option value="all">All Platforms</option>
                  <option value="shopify">Shopify</option>
                  <option value="custom">Custom (Next.js)</option>
                  <option value="wordpress">WordPress</option>
                </select>
                <div class="segmented-control">
                  <button class="seg-btn active" data-filter="all" onclick="setFilter('all')">All</button>
                  <button class="seg-btn" data-filter="enabled" onclick="setFilter('enabled')">Active</button>
                  <button class="seg-btn" data-filter="disabled" onclick="setFilter('disabled')">Disabled</button>
                </div>
              </div>
            </div>

            <div class="table-container">
              <table class="stores-table">
                <thead>
                  <tr>
                    <th style="width: 175px;">Store &amp; Platform</th>
                    <th style="width: 145px;">Merchant</th>
                    <th style="width: 150px;">Source Catalog</th>
                    <th style="width: 175px;">Store Key</th>
                    <th style="width: 130px;">Access</th>
                    <th style="width: 92px;">Created</th>
                    <th style="width: 110px;">WhatsApp</th>
                    <th style="width: 132px; text-align: right;">Actions</th>
                  </tr>
                </thead>
                <tbody id="storesTableBody">
                  <tr><td colspan="8" style="text-align: center; color: #64748b; padding: 32px;">Loading stores...</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- TAB 3: USER SETUP -->
        <section id="tab-setup" class="tab-content">
          <div class="panel" style="max-width: 680px; margin: 0 auto 20px;">
            <div class="panel-header">
              <div>
                <div class="panel-title" style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                  <span>Public CartBridge Server URL</span>
                  <span id="serverUrlModeBadge" class="status-pill ${hasSavedServerUrl ? 'active' : 'disabled'}" style="font-size: 11px;">
                    <span class="status-dot ${hasSavedServerUrl ? 'active' : 'disabled'}"></span>
                    ${hasSavedServerUrl ? 'Saved in DB' : 'Auto-detected'}
                  </span>
                </div>
                <div class="panel-sub">Configure and update the public gateway URL applied consistently across Shopify, Custom (Next.js), WordPress, hosted SDK, and proxied media URLs.</div>
              </div>
            </div>

            <div class="form-container">
              <div id="serverUrlErrorBox" class="edit-error-box"></div>
              <form id="serverUrlConfigForm">
                <div class="form-field">
                  <label for="global_public_server_url">Public CartBridge Server URL</label>
                  <input id="global_public_server_url" type="text" value="${safeCallback}" placeholder="https://cartbridge.yourdomain.com" required />
                  <div class="field-hint">Canonical gateway origin (<code>https://...</code> in production). Persisted across restarts and pre-filled for new stores.</div>
                </div>
                <div class="form-field" style="margin-bottom: 18px;">
                  <label style="display: flex; align-items: center; gap: 8px; font-weight: 500; cursor: pointer;">
                    <input id="apply_url_to_all_stores" type="checkbox" checked style="width: auto; height: auto;" />
                    <span>Apply updated URL across all existing stores (Shopify, Custom Next.js, WordPress) and re-sync Shopify webhooks</span>
                  </label>
                </div>
                <button type="submit" id="saveServerUrlBtn" class="btn-primary">Save Public Server URL</button>
              </form>
              <div id="serverUrlResultBox" class="setup-result"></div>
            </div>
          </div>

          <div class="panel" style="max-width: 680px; margin: 0 auto;">
            <div class="panel-header">
              <div>
                <div class="panel-title">Connect User &amp; Store</div>
                <div class="panel-sub">Select a target platform, validate the upstream source catalog, generate a sealed store key, and save the tenant.</div>
              </div>
            </div>

            <div class="form-container">
              <form id="adminSetupForm">
                <div class="form-field">
                  <label for="setup_platform">Platform</label>
                  <select id="setup_platform" onchange="syncSetupPlatformFields()" required>
                    <option value="shopify">Shopify</option>
                    <option value="custom">Custom (Next.js)</option>
                    <option value="wordpress">WordPress</option>
                  </select>
                  <div class="field-hint" id="setup_platform_hint">Connect a Shopify theme/App Proxy store, a Custom (Next.js) frontend via CartBridge SDK/BFF, or a WordPress integration.</div>
                </div>

                <div class="grid-2col">
                  <div class="form-field">
                    <label for="setup_store_name">Store Name</label>
                    <input id="setup_store_name" type="text" placeholder="Trendy Footwear" required />
                  </div>
                  <div class="form-field">
                    <label for="setup_user_name">Merchant Name</label>
                    <input id="setup_user_name" type="text" placeholder="Alex Morgan" required />
                  </div>
                </div>

                <div class="form-field">
                  <label for="setup_user_email">Merchant Email</label>
                  <input id="setup_user_email" type="email" placeholder="merchant@storefront.com" required />
                  <div class="field-hint">Used to link store ownership in the directory.</div>
                </div>

                <div class="form-field">
                  <label for="setup_source_url">Source Catalog URL</label>
                  <input id="setup_source_url" type="text" placeholder="https://supplier-store.com" required />
                  <div class="field-hint">Upstream supplier catalog endpoint URL (e.g. <code>https://supplier-store.com</code>).</div>
                </div>

                <div class="form-field">
                  <label for="setup_callback_base">Public CartBridge Server URL</label>
                  <input id="setup_callback_base" type="text" value="${safeCallback}" placeholder="https://cartbridge.yourdomain.com" />
                  <div class="field-hint" id="setup_callback_hint">Used across Shopify webhooks, Custom (Next.js) API config, WordPress endpoints, hosted SDK, and proxied media assets. Leave blank to inherit the saved global URL.</div>
                </div>

                <div id="setupShopifyFields">
                  <div class="form-field">
                    <label for="setup_shopify_store">Shopify Store Domain</label>
                    <input id="setup_shopify_store" type="text" placeholder="your-store.myshopify.com" required />
                    <div class="field-hint">Token is cryptographically locked to this exact Shopify domain.</div>
                  </div>

                  <div class="form-field">
                    <label for="setup_shopify_client_id">Shopify Client ID (Optional — auto-generates shpat_)</label>
                    <input id="setup_shopify_client_id" type="text" placeholder="randorm words and letter" />
                  </div>
                  <div class="form-field">
                    <label for="setup_shopify_token">Shopify Admin API Token</label>
                    <input id="setup_shopify_token" type="password" placeholder="shpat_... (or leave blank if Client ID + Secret provided)" />
                    <div class="field-hint">Starts with <code>shpat_</code>. Found under <strong>Shopify Admin &rarr; Develop apps &rarr; API credentials</strong>. Required scopes: <code>write_draft_orders</code>, <code>read_orders</code>.</div>
                  </div>

                  <div class="form-field">
                    <label for="setup_webhook_secret">Webhook Secret (Optional)</label>
                    <input id="setup_webhook_secret" type="password" placeholder="shpss_••••••••••••••••••••••••••••••••" />
                    <div class="field-hint">Used to sign &amp; verify incoming Shopify <code>orders/create</code> events.</div>
                  </div>
                </div>

                <div class="form-field" style="margin-bottom: 24px;">
                  <label for="setup_allowed_domains" id="setup_allowed_domains_label">Custom Storefront Domains (Optional)</label>
                  <input id="setup_allowed_domains" type="text" placeholder="brand.com, www.brand.com" />
                  <div class="field-hint" id="setup_allowed_domains_hint">Comma-separated custom domains allowed to use this key (primary Shopify domain is added automatically).</div>
                </div>
                <div class="form-field">
                  <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
                    <input id="setup_whatsapp_enabled" type="checkbox" style="width:auto;" />
                    <span>Enable WhatsApp Order Confirmation (Optional)</span>
                  </label>
                </div>
                <div class="form-row">
                  <div class="form-field">
                    <label for="setup_whatsapp_phone_id">WhatsApp Phone Number ID</label>
                    <input id="setup_whatsapp_phone_id" type="text" placeholder="e.g. 597907523413541" />
                  </div>
                  <div class="form-field">
                    <label for="setup_whatsapp_token">WhatsApp Permanent Access Token</label>
                    <input id="setup_whatsapp_token" type="password" placeholder="EAAG..." />
                  </div>
                </div>

                <button type="submit" id="setupSubmitBtn" class="btn-primary" style="width: 100%;">Verify &amp; Connect Store</button>
              </form>

              <div id="setupResultBox" class="setup-result"></div>
            </div>
          </div>
        </section>

        <!-- TAB: SERVERS -->
        <section id="tab-servers" class="tab-content">
          <div class="panel" style="max-width: 780px; margin-bottom: 20px;">
            <div class="panel-header" style="display:flex; justify-content:space-between; align-items:center; gap:12px;">
              <div>
                <div class="panel-title">Server Metrics &amp; Control</div>
                <div class="panel-sub">Live CPU, RAM, outbound requests, recent logs, and server power controls.</div>
              </div>
              <div style="display:flex; gap:8px; align-items:center;">
                <select id="smServerSelect" onchange="loadServerMetrics()" style="padding:6px 10px; font-size:12px; border:1px solid #cbd5e1; border-radius:6px; background:#fff;">
                  <option value="">Current Server</option>
                </select>
                <button type="button" class="btn-secondary" onclick="loadServerMetrics()" style="padding:6px 12px; font-size:12px;">Refresh</button>
              </div>
            </div>
            <div class="form-container">
              <div id="serverMetricsStats" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:10px; margin-bottom:14px;">
                <div style="padding:10px; border:1px solid #e2e8f0; border-radius:8px; background:#f8fafc;"><div style="font-size:11px; color:#64748b;">Uptime</div><div id="smUptime" style="font-size:16px; font-weight:600;">—</div></div>
                <div style="padding:10px; border:1px solid #e2e8f0; border-radius:8px; background:#f8fafc;"><div style="font-size:11px; color:#64748b;">RAM (RSS / Heap)</div><div id="smMem" style="font-size:16px; font-weight:600;">—</div></div>
                <div style="padding:10px; border:1px solid #e2e8f0; border-radius:8px; background:#f8fafc;"><div style="font-size:11px; color:#64748b;">CPU (User / Sys)</div><div id="smCpu" style="font-size:16px; font-weight:600;">—</div></div>
                <div style="padding:10px; border:1px solid #e2e8f0; border-radius:8px; background:#f8fafc;"><div style="font-size:11px; color:#64748b;">Outbound Reqs</div><div id="smOut" style="font-size:16px; font-weight:600;">—</div></div>
              </div>
              <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px;">
                <button type="button" class="btn-secondary" onclick="controlServer('start')" style="padding:6px 14px; font-size:12px;">Start</button>
                <button type="button" class="btn-secondary" onclick="controlServer('restart')" style="padding:6px 14px; font-size:12px;">Restart</button>
                <button type="button" class="btn-secondary" onclick="controlServer('stop')" style="padding:6px 14px; font-size:12px; color:#dc2626; border-color:#fecaca;">Stop</button>
              </div>
              <div style="margin-bottom:14px; padding:12px; border:1px solid #e2e8f0; border-radius:8px; background:#0f172a; color:#e2e8f0;">
                <div style="display:flex; justify-content:space-between; font-size:12px; margin-bottom:8px;">
                  <span style="font-weight:600;">Outbound Bandwidth</span>
                  <span id="smBandwidthLabel" style="color:#94a3b8;">0 KB</span>
                </div>
                <svg id="smBandwidthChart" viewBox="0 0 600 100" style="width:100%; height:100px; display:block;"></svg>
              </div>
              <div id="smLogs" style="max-height:220px; overflow:auto; background:#0f172a; color:#e2e8f0; font-family:monospace; font-size:11px; padding:10px; border-radius:8px; white-space:pre-wrap;">Click Refresh to load live metrics &amp; logs...</div>
            </div>
          </div>
        </section>

        <!-- TAB 4: SETTINGS -->
        <section id="tab-settings" class="tab-content">
          <div class="panel" style="max-width: 540px; margin-bottom: 20px;">
            <div class="panel-header">
              <div>
                <div class="panel-title">Admin Profile</div>
                <div class="panel-sub">Authenticated account metadata.</div>
              </div>
            </div>
            <div class="form-container">
              <div class="form-field">
                <label>Email Address</label>
                <input type="text" value="${safeAdminEmail}" disabled style="background: #f1f5f9; color: #64748b; cursor: not-allowed;" />
              </div>
              <div class="form-field">
                <label>Role</label>
                <input type="text" value="${safeAdminRole}" disabled style="background: #f1f5f9; color: #64748b; cursor: not-allowed;" />
              </div>
              <div class="form-field" style="margin-bottom: 0;">
                <label>Active Public CartBridge Server URL</label>
                <div style="display: flex; gap: 8px; align-items: center;">
                  <input id="settingsCurrentServerUrl" type="text" value="${safeCallback}" disabled style="background: #f1f5f9; color: #334155; cursor: not-allowed;" />
                  <button type="button" class="btn-secondary" style="flex-shrink: 0;" onclick="switchTab('setup')">Manage</button>
                </div>
              </div>
            </div>
          </div>

          <div class="panel" style="max-width: 540px;">
            <div class="panel-header">
              <div>
                <div class="panel-title">Change Password</div>
                <div class="panel-sub">Update master administrator credentials.</div>
              </div>
            </div>
            <div class="form-container">
              <form id="changePasswordForm">
                <div class="form-field">
                  <label for="current_password">Current Password</label>
                  <input id="current_password" type="password" required />
                </div>
                <div class="form-field">
                  <label for="new_password">New Password</label>
                  <input id="new_password" type="password" required />
                </div>
                <div class="form-field" style="margin-bottom: 24px;">
                  <label for="confirm_password">Confirm New Password</label>
                  <input id="confirm_password" type="password" required />
                </div>
                <button type="submit" class="btn-primary">Update Password</button>
              </form>
            </div>
          </div>
        </section>

      </div>
    </main>

  </div>

  <!-- Minimal Confirmation Modal -->
  <div class="modal-overlay" id="confirmModal">
    <div class="modal-box">
      <div class="modal-title" id="modalTitle">Disable Store Access</div>
      <div class="modal-desc" id="modalDesc">
        Are you sure you want to disable this store? When disabled, regular visitors and shoppers on Shopify will immediately be blocked from browsing catalog products and checking out.
      </div>
      <div class="modal-actions">
        <button class="btn-secondary" onclick="closeConfirmModal()">Cancel</button>
        <button class="btn-danger" id="confirmActionBtn">Disable Store</button>
      </div>
    </div>
  </div>

  <!-- Edit Store Modal (Preserves Store Key) -->
  <div class="modal-overlay" id="editStoreModal">
    <div class="modal-box modal-box-wide">
      <div class="modal-title" style="display: flex; align-items: center; gap: 6px;">
        <span>Edit Store Settings</span>
        <span id="editStorePlatformBadge"></span>
      </div>
      <div class="edit-key-note" id="editKeyNote">
        <strong>Store Key stays unchanged:</strong> Updating catalog URL, merchant contact, or allowed domains applies immediately without changing the <code>store_key</code> inside your frontend configuration.
      </div>
      <div id="editErrorBox" class="edit-error-box"></div>
      <form id="editStoreForm">
        <input type="hidden" id="edit_store_id" />
        <input type="hidden" id="edit_store_platform" />
        <div class="grid-2col">
          <div class="form-field">
            <label for="edit_store_name">Store Name</label>
            <input id="edit_store_name" type="text" required />
          </div>
          <div class="form-field" id="editShopifyDomainGroup">
            <label for="edit_shopify_domain">Shopify Store Domain</label>
            <input id="edit_shopify_domain" type="text" placeholder="your-store.myshopify.com" required />
          </div>
        </div>
        <div class="grid-2col">
          <div class="form-field">
            <label for="edit_user_name">Merchant Name</label>
            <input id="edit_user_name" type="text" />
          </div>
          <div class="form-field">
            <label for="edit_user_email">Merchant Email</label>
            <input id="edit_user_email" type="email" />
          </div>
        </div>
        <div class="grid-2col">
          <div class="form-field">
            <label for="edit_user_phone">Merchant Phone</label>
            <input id="edit_user_phone" type="text" placeholder="Optional" />
          </div>
          <div class="form-field" id="editCallbackGroup">
            <label for="edit_callback_base">Public CartBridge Server URL</label>
            <input id="edit_callback_base" type="text" value="${safeCallback}" placeholder="https://cartbridge.yourdomain.com" />
          </div>
        </div>
        <div class="form-field">
          <label for="edit_source_url">Source Catalog URL</label>
          <input id="edit_source_url" type="text" placeholder="https://supplier-store.com" required />
        </div>
        <div class="form-field">
          <label for="edit_allowed_domains">Allowed Custom Storefront Domains (Optional)</label>
          <input id="edit_allowed_domains" type="text" placeholder="brand.com, www.brand.com" />
        </div>
        <div class="form-field">
          <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
            <input id="edit_whatsapp_enabled" type="checkbox" style="width:auto;" />
            <span>Enable WhatsApp Order Confirmation</span>
          </label>
        </div>
        <div class="form-field">
          <label for="edit_whatsapp_phone_id">WhatsApp Phone Number ID</label>
          <input id="edit_whatsapp_phone_id" type="text" placeholder="e.g. 597907523413541" />
        </div>
        <div class="form-field">
          <label for="edit_whatsapp_token">WhatsApp Access Token (Optional)</label>
          <input id="edit_whatsapp_token" type="password" placeholder="Leave blank to keep existing token" />
        </div>
        <div class="grid-2col" id="editShopifySecretsGroup">
          <div class="form-field">
            <label for="edit_shopify_token">New Shopify Admin Token (Optional)</label>
            <input id="edit_shopify_token" type="password" placeholder="Leave blank to keep existing shpat_" />
          </div>
          <div class="form-field">
            <label for="edit_webhook_secret">New Webhook Secret (Optional)</label>
            <input id="edit_webhook_secret" type="password" placeholder="Leave blank to keep existing shpss_" />
          </div>
        </div>
        <div class="modal-actions" style="margin-top: 8px;">
          <button type="button" class="btn-secondary" onclick="closeEditStoreModal()">Cancel</button>
          <button type="submit" id="editSaveBtn" class="btn-primary">Save Changes</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Minimal Toast -->
  <div id="toast"></div>

  <script>
    function escapeHtml(str) {
      if (str === null || str === undefined) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    let currentFilter = 'all';
    let currentPlatformFilter = 'all';
    let storesData = [];
    let allStoresCache = [];
    let pendingStoreAction = null;
    let currentGlobalServerUrl = ${JSON.stringify(savedServerUrl || '').replace(/</g, '\\u003c')};
    const currentRequestOrigin = ${JSON.stringify(requestOrigin || '').replace(/</g, '\\u003c')};

    function validatePublicServerUrlInput(rawVal, { allowEmpty = true } = {}) {
      const trimmed = String(rawVal || '').trim();
      if (!trimmed) {
        if (allowEmpty) return '';
        throw new Error('Public CartBridge Server URL is required. Example: https://cartbridge.yourdomain.com');
      }
      let candidate = trimmed;
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
        if (!/^https?:\\/\\//i.test(candidate)) {
          throw new Error('Public CartBridge Server URL must start with https:// or http://');
        }
      } else {
        candidate = 'https://' + candidate;
      }
      let parsed;
      try {
        parsed = new URL(candidate);
      } catch {
        throw new Error('Invalid Public CartBridge Server URL format. Example: https://cartbridge.yourdomain.com');
      }
      if (parsed.username || parsed.password) {
        throw new Error('Public CartBridge Server URL must not contain embedded credentials.');
      }
      if (parsed.search || parsed.hash) {
        throw new Error('Public CartBridge Server URL must not include query parameters or hash fragments.');
      }
      return parsed.origin;
    }

    function syncServerUrlDisplays(newUrl, isPersisted) {
      currentGlobalServerUrl = newUrl || '';
      const displayVal = currentGlobalServerUrl || currentRequestOrigin || '';
      const globalInput = document.getElementById('global_public_server_url');
      if (globalInput) globalInput.value = displayVal;
      const setupInput = document.getElementById('setup_callback_base');
      if (setupInput) setupInput.value = displayVal;
      const settingsInput = document.getElementById('settingsCurrentServerUrl');
      if (settingsInput) settingsInput.value = displayVal;
      const badge = document.getElementById('serverUrlModeBadge');
      if (badge) {
        const persisted = Boolean(isPersisted && currentGlobalServerUrl);
        badge.className = 'status-pill ' + (persisted ? 'active' : 'disabled');
        badge.innerHTML = '<span class="status-dot ' + (persisted ? 'active' : 'disabled') + '"></span>' +
          (persisted ? 'Saved in DB' : 'Auto-detected');
      }
    }

    function getStorePlatform(store) {
      const raw = String(store?.platform || store?.details?.platform || 'shopify').toLowerCase().trim();
      if (raw === 'custom' || raw === 'nextjs' || raw === 'next') return 'custom';
      if (raw === 'wordpress' || raw === 'wp') return 'wordpress';
      return 'shopify';
    }

    function formatPlatformLabel(platform) {
      if (platform === 'custom') return 'Custom (Next.js)';
      if (platform === 'wordpress') return 'WordPress';
      return 'Shopify';
    }

    function renderPlatformBadge(store) {
      const p = getStorePlatform(store);
      const cls = p === 'custom' ? 'platform-custom' : (p === 'wordpress' ? 'platform-wordpress' : 'platform-shopify');
      return '<span class="platform-badge ' + cls + '">' + escapeHtml(formatPlatformLabel(p)) + '</span>';
    }

    function renderStoreIdentitySub(store) {
      const p = getStorePlatform(store);
      const idOrDomain = store?.shopify_domain || '';
      if (p === 'shopify' && idOrDomain) {
        return '<div style="font-size: 11px; color: #64748b; margin-top: 2px; overflow: hidden; text-overflow: ellipsis;"><a href="https://' + escapeHtml(idOrDomain) + '" target="_blank" style="color: #64748b; text-decoration: none;" title="' + escapeHtml(idOrDomain) + '">' + escapeHtml(idOrDomain) + ' &nearr;</a></div>';
      }
      const allowedCount = Array.isArray(store?.allowed_domains) ? store.allowed_domains.length : 0;
      const suffix = allowedCount > 0 ? (' &bull; ' + allowedCount + (allowedCount === 1 ? ' domain' : ' domains')) : '';
      return '<div style="font-size: 11px; color: #64748b; margin-top: 2px; overflow: hidden; text-overflow: ellipsis;" title="' + escapeHtml(idOrDomain) + '">ID: ' + escapeHtml(idOrDomain || 'N/A') + suffix + '</div>';
    }

    function getMissingScopes(store) {
      if (getStorePlatform(store) !== 'shopify') return [];
      if (Array.isArray(store?.missing_scopes)) return store.missing_scopes;
      if (Array.isArray(store?.details?.missing_scopes)) return store.details.missing_scopes;
      return [];
    }

    function getTokenError(store) {
      return store?.token_error || store?.details?.token_error || '';
    }

    function renderScopeBadges(store) {
      const p = getStorePlatform(store);
      const missing = getMissingScopes(store);
      const tokenErr = getTokenError(store);
      if (missing.length === 0 && !tokenErr) return '';
      let html = '<div class="scope-badges">';
      if (tokenErr) {
        html += '<span class="token-pill-err" title="' + escapeHtml(tokenErr) + '">' + (p === 'shopify' ? 'Token invalid' : 'Catalog error') + '</span>';
      }
      html += missing.map(sc => '<span class="scope-pill-warn" title="Enable ' + escapeHtml(sc) + ' in Shopify App Configuration">Missing: ' + escapeHtml(sc) + '</span>').join('');
      html += '</div>';
      return html;
    }

    function renderScopeAlerts(list) {
      const issues = (list || []).filter(s => getMissingScopes(s).length > 0 || Boolean(getTokenError(s)));
      const targets = ['dashboardScopeAlert', 'storesScopeAlert'];
      targets.forEach(elId => {
        const box = document.getElementById(elId);
        if (!box) return;
        if (issues.length === 0) {
          box.className = 'scope-banner';
          box.innerHTML = '';
          return;
        }
        box.className = 'scope-banner active';
        const itemsHtml = issues.map(s => {
          const missing = getMissingScopes(s);
          const tokenErr = getTokenError(s);
          const pills = [
            ...(tokenErr ? ['<span class="token-pill-err" title="' + escapeHtml(tokenErr) + '">' + escapeHtml(tokenErr) + '</span>'] : []),
            ...missing.map(sc => '<span class="scope-pill-warn">' + escapeHtml(sc) + '</span>')
          ].join(' ');
          return '<div class="scope-banner-item">' +
            '<div style="min-width: 0;">' +
              '<strong style="color: #0f172a;">' + escapeHtml(s.store_name) + '</strong> ' +
              '<span style="color: #64748b;">(' + escapeHtml(s.shopify_domain) + ')</span>' +
              '<div style="display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px;">' + pills + '</div>' +
            '</div>' +
            '<button type="button" class="btn-secondary" style="height: 28px; font-size: 11px; flex-shrink: 0;" data-id="' + escapeHtml(s.id) + '" onclick="recheckStoreScopes(this.dataset.id, this)">Re-check</button>' +
          '</div>';
        }).join('');

        box.innerHTML =
          '<div class="scope-banner-head">' +
            '<div class="scope-banner-title">' +
              '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>' +
              '</svg>' +
              '<span>Shopify Scope / Token Attention Required (' + issues.length + (issues.length === 1 ? ' store' : ' stores') + ')</span>' +
            '</div>' +
            '<button type="button" class="btn-secondary" style="height: 28px; font-size: 11px;" onclick="recheckAllStoreScopes()">Check All Scopes</button>' +
          '</div>' +
          '<div class="scope-banner-list">' + itemsHtml + '</div>';
      });
    }

    async function recheckStoreScopes(storeId, btnEl) {
      if (btnEl) {
        btnEl.disabled = true;
        btnEl.textContent = 'Checking...';
      }
      try {
        const res = await fetch('/api/admin/stores/' + encodeURIComponent(storeId) + '/check-scopes', {
          method: 'POST'
        });
        const json = await res.json();
        if (!res.ok || json.status !== 'success') {
          throw new Error(json.message || 'Scope check failed');
        }
        const d = json.data || {};
        if (d.token_error) {
          showToast('Token issue: ' + d.token_error);
        } else if (Array.isArray(d.missing_scopes) && d.missing_scopes.length > 0) {
          showToast('Missing scopes: ' + d.missing_scopes.join(', '));
        } else {
          showToast('All required Shopify scopes active');
        }
        await loadStores();
      } catch (err) {
        alert('Error: ' + err.message);
      } finally {
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.textContent = 'Re-check';
        }
      }
    }

    async function recheckAllStoreScopes() {
      const btn = document.getElementById('checkAllScopesBtn');
      const list = allStoresCache.length > 0 ? allStoresCache : storesData;
      if (!list || list.length === 0) {
        showToast('No stores to check');
        return;
      }
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Checking...';
      }
      try {
        let issueCount = 0;
        for (const s of list) {
          const res = await fetch('/api/admin/stores/' + encodeURIComponent(s.id) + '/check-scopes', { method: 'POST' });
          const json = await res.json();
          const d = json.data || {};
          if (d.token_error || (Array.isArray(d.missing_scopes) && d.missing_scopes.length > 0)) {
            issueCount++;
          }
        }
        await loadStores();
        showToast(issueCount > 0 ? (issueCount + ' store(s) need Shopify permissions') : 'All store scopes verified cleanly');
      } catch (err) {
        alert('Scope verification error: ' + err.message);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = 'Check Scopes';
        }
      }
    }

    function showToast(msg) {
      const t = document.getElementById('toast');
      t.textContent = msg;
      t.style.display = 'block';
      setTimeout(() => { t.style.display = 'none'; }, 2800);
    }

    // Navigation Switcher
    function switchTab(tabId) {
      document.querySelectorAll('.nav-item').forEach(el => {
        el.classList.toggle('active', el.getAttribute('data-tab') === tabId);
      });
      document.querySelectorAll('.tab-content').forEach(el => {
        el.classList.remove('active');
      });
      const target = document.getElementById('tab-' + tabId);
      if (target) target.classList.add('active');

      const titles = {
        dashboard: 'Dashboard',
        stores: 'Users & Stores',
        setup: 'User Setup',
        settings: 'Settings'
      };
      document.getElementById('pageHeading').textContent = titles[tabId] || 'Admin';

      if (tabId === 'dashboard') { loadStats(); loadStores(); }
      if (tabId === 'stores') loadStores();
    }

    document.querySelectorAll('.nav-item').forEach(el => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        const tab = el.getAttribute('data-tab');
        if (tab) switchTab(tab);
      });
    });

    // Load Stats
    async function loadStats() {
      try {
        const res = await fetch('/api/admin/stats');
        const json = await res.json();
        if (json.status === 'success') {
          const d = json.data || {};
          document.getElementById('statUsers').textContent = d.total_users ?? 0;
          document.getElementById('statStores').textContent = d.total_stores ?? 0;
          document.getElementById('statActive').textContent = d.active_stores ?? 0;
          document.getElementById('statDisabled').textContent = d.disabled_stores ?? 0;
        }
      } catch (err) {
        console.error('Failed to load stats:', err);
      }
    }

    // Load Stores Directory
    async function loadStores() {
      try {
        const statusParam = currentFilter === 'all' ? 'all' : currentFilter;
        const platformParam = currentPlatformFilter === 'all' ? 'all' : currentPlatformFilter;
        const res = await fetch('/api/admin/stores?status=' + encodeURIComponent(statusParam) + '&platform=' + encodeURIComponent(platformParam));
        const json = await res.json();
        if (json.status === 'success') {
          storesData = (json.data && Array.isArray(json.data.stores)) ? json.data.stores : (Array.isArray(json.data) ? json.data : []);
          if (currentFilter === 'all' && currentPlatformFilter === 'all') {
            allStoresCache = storesData;
          }
          const alertList = allStoresCache.length > 0 ? allStoresCache : storesData;
          renderScopeAlerts(alertList);
          renderStoresTable(storesData);
          renderRecentStores(alertList.slice(0, 5));
        }
      } catch (err) {
        console.error('Failed to load stores:', err);
      }
    }

    function renderRecentStores(list) {
      const tbody = document.getElementById('recentStoresTable');
      if (!list || list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: #64748b; padding: 24px;">No stores connected yet. Click "+ Connect Store" to begin.</td></tr>';
        return;
      }
      tbody.innerHTML = list.map(s => {
        const isEnabled = s.status === 'enabled';
        const dateStr = s.created_at ? new Date(s.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'N/A';
        return '<tr>' +
          '<td>' +
            '<div style="font-weight: 600; color: #0f172a; overflow: hidden; text-overflow: ellipsis;">' + escapeHtml(s.store_name) + renderPlatformBadge(s) + '</div>' +
            renderStoreIdentitySub(s) +
            renderScopeBadges(s) +
          '</td>' +
          '<td><div style="color: #334155; font-size: 12px; overflow: hidden; text-overflow: ellipsis;" title="' + escapeHtml(s.source_url) + '">' + escapeHtml(s.source_url) + '</div></td>' +
          '<td>' +
            '<span class="status-pill ' + (isEnabled ? 'active' : 'disabled') + '">' +
              '<span class="status-dot ' + (isEnabled ? 'active' : 'disabled') + '"></span>' +
              (isEnabled ? 'Active' : 'Disabled') +
            '</span>' +
          '</td>' +
          '<td style="color: #64748b; font-size: 12px;">' + escapeHtml(dateStr) + '</td>' +
          '<td>' +
            '<div class="switch-wrap">' +
              '<label class="switch">' +
                '<input type="checkbox" ' + ((s.details && s.details.whatsapp_enabled) ? 'checked' : '') + ' data-id="' + escapeHtml(s.id) + '" onchange="toggleWhatsApp(this.dataset.id, this)" />' +
                '<span class="slider"></span>' +
              '</label>' +
            '</div>' +
          '</td>' +
        '</tr>';
      }).join('');
    }

    function renderStoresTable(list) {
      const tbody = document.getElementById('storesTableBody');
      if (!list || list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: #64748b; padding: 32px;">No stores found matching your criteria.</td></tr>';
        return;
      }

      tbody.innerHTML = list.map(s => {
        const isEnabled = s.status === 'enabled';
        const dateStr = s.created_at ? new Date(s.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'N/A';
        const maskedKey = s.store_key ? (s.store_key.substring(0, 10) + '...' + s.store_key.slice(-4)) : 'N/A';

        return '<tr>' +
          '<td>' +
            '<div style="font-weight: 600; color: #0f172a; overflow: hidden; text-overflow: ellipsis;" title="' + escapeHtml(s.store_name) + '">' + escapeHtml(s.store_name) + renderPlatformBadge(s) + '</div>' +
            renderStoreIdentitySub(s) +
            renderScopeBadges(s) +
          '</td>' +
          '<td>' +
            '<div style="color: #0f172a; font-weight: 500; overflow: hidden; text-overflow: ellipsis;" title="' + escapeHtml(s.user_name || 'N/A') + '">' + escapeHtml(s.user_name || 'N/A') + '</div>' +
            '<div style="font-size: 11px; color: #64748b; margin-top: 2px; overflow: hidden; text-overflow: ellipsis;" title="' + escapeHtml(s.user_email || 'N/A') + '">' + escapeHtml(s.user_email || 'N/A') + '</div>' +
          '</td>' +
          '<td><div style="color: #334155; font-size: 12px; overflow: hidden; text-overflow: ellipsis;" title="' + escapeHtml(s.source_url) + '">' + escapeHtml(s.source_url) + '</div></td>' +
          '<td>' +
            '<div style="display: flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%;">' +
              '<span style="font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: #334155; background: #f1f5f9; border: 1px solid #e2e8f0; padding: 2px 6px; border-radius: 4px; min-width: 0; overflow: hidden; text-overflow: ellipsis;" title="' + escapeHtml(s.store_key || '') + '">' + escapeHtml(maskedKey) + '</span>' +
              '<button class="btn-icon-subtle" style="flex-shrink: 0;" data-key="' + escapeHtml(s.store_key) + '" onclick="copyText(this.dataset.key)">Copy</button>' +
            '</div>' +
          '</td>' +
          '<td>' +
            '<div class="switch-wrap">' +
              '<label class="switch">' +
                '<input type="checkbox" ' + (isEnabled ? 'checked' : '') + ' data-id="' + escapeHtml(s.id) + '" data-name="' + escapeHtml(s.store_name) + '" onchange="toggleStoreStatus(this.dataset.id, this.dataset.name, this)" />' +
                '<span class="slider"></span>' +
              '</label>' +
              '<span class="status-pill ' + (isEnabled ? 'active' : 'disabled') + '" style="font-size: 11px;">' +
                '<span class="status-dot ' + (isEnabled ? 'active' : 'disabled') + '"></span>' +
                (isEnabled ? 'Active' : 'Off') +
              '</span>' +
            '</div>' +
          '</td>' +
          '<td style="color: #64748b; font-size: 12px;">' + escapeHtml(dateStr) + '</td>' +
          '<td>' +
            '<div class="switch-wrap">' +
              '<label class="switch">' +
                '<input type="checkbox" ' + ((s.details && s.details.whatsapp_enabled) ? 'checked' : '') + ' data-id="' + escapeHtml(s.id) + '" onchange="toggleWhatsApp(this.dataset.id, this)" />' +
                '<span class="slider"></span>' +
              '</label>' +
            '</div>' +
          '</td>' +
          '<td style="text-align: right;">' +
            '<div style="display: inline-flex; align-items: center; justify-content: flex-end; gap: 6px;">' +
              '<button class="btn-icon-subtle" data-id="' + escapeHtml(s.id) + '" onclick="openEditStoreModal(this.dataset.id)">Edit</button>' +
              '<button class="btn-danger-subtle" data-id="' + escapeHtml(s.id) + '" data-name="' + escapeHtml(s.store_name) + '" data-domain="' + escapeHtml(s.shopify_domain) + '" onclick="confirmDeleteStore(this.dataset.id, this.dataset.name, this.dataset.domain)">Delete</button>' +
            '</div>' +
          '</td>' +
        '</tr>';
      }).join('');
    }

    function copyText(str, msg) {
      navigator.clipboard.writeText(str).then(() => {
        showToast(msg || 'Store key copied to clipboard');
      });
    }

    function setFilter(filter) {
      currentFilter = filter;
      document.querySelectorAll('.segmented-control .seg-btn').forEach(p => {
        p.classList.toggle('active', p.getAttribute('data-filter') === filter);
      });
      loadStores();
    }

    function handlePlatformFilter() {
      const el = document.getElementById('platformFilterSelect');
      currentPlatformFilter = el ? el.value : 'all';
      loadStores();
    }

    function handleSearch() {
      const q = document.getElementById('storeSearchInput').value.toLowerCase().trim();
      if (!q) {
        renderStoresTable(storesData);
        return;
      }
      const filtered = storesData.filter(s =>
        (s.store_name || '').toLowerCase().includes(q) ||
        (s.shopify_domain || '').toLowerCase().includes(q) ||
        formatPlatformLabel(getStorePlatform(s)).toLowerCase().includes(q) ||
        (s.user_name || '').toLowerCase().includes(q) ||
        (s.user_email || '').toLowerCase().includes(q)
      );
      renderStoresTable(filtered);
    }

    // Toggle Store Status with Confirmation Modal
    function toggleStoreStatus(storeId, storeName, checkbox) {
      const willEnable = checkbox.checked;

      if (!willEnable) {
        // Disabling requires confirmation
        checkbox.checked = true; // revert UI until confirmed
        pendingStoreAction = { type: 'status', storeId, newStatus: 'disabled', checkbox };
        document.getElementById('modalTitle').textContent = 'Disable Store Access';
        document.getElementById('modalDesc').textContent =
          'Are you sure you want to disable "' + storeName + '"? Shoppers on this storefront will immediately be blocked with HTTP 403 Forbidden until re-enabled.';
        document.getElementById('confirmActionBtn').textContent = 'Disable Store';
        document.getElementById('confirmModal').classList.add('active');
      } else {
        // Enabling is immediate
        executeStatusChange(storeId, 'enabled', checkbox);
      }
    }

    function openEditStoreModal(storeId) {
      const store = storesData.find(s => String(s.id) === String(storeId)) || allStoresCache.find(s => String(s.id) === String(storeId));
      if (!store) {
        alert('Store record not loaded yet. Please refresh.');
        return;
      }
      const platform = getStorePlatform(store);
      const isShopify = platform === 'shopify';

      document.getElementById('edit_store_id').value = store.id;
      document.getElementById('edit_store_platform').value = platform;
      document.getElementById('editStorePlatformBadge').innerHTML = renderPlatformBadge(store);
      document.getElementById('editKeyNote').innerHTML = isShopify
        ? '<strong>Store Key stays unchanged:</strong> Updating Shopify Store Domain, catalog URL, merchant contact, or Shopify tokens will apply immediately without changing the <code>store_key</code> inside your Shopify theme.'
        : '<strong>Store Key stays unchanged:</strong> Updating Store Name, catalog URL, merchant contact, or allowed domains applies immediately without changing your storefront <code>CARTBRIDGE_STORE_KEY</code>.';

      document.getElementById('editShopifyDomainGroup').style.display = isShopify ? '' : 'none';
      document.getElementById('editCallbackGroup').style.display = '';
      document.getElementById('editShopifySecretsGroup').style.display = isShopify ? '' : 'none';
      document.getElementById('edit_shopify_domain').required = isShopify;

      document.getElementById('edit_store_name').value = store.store_name || '';
      document.getElementById('edit_shopify_domain').value = store.shopify_domain || '';
      document.getElementById('edit_user_name').value = (store.user_name && store.user_name !== 'N/A') ? store.user_name : '';
      document.getElementById('edit_user_email').value = (store.user_email && store.user_email !== 'N/A') ? store.user_email : '';
      document.getElementById('edit_user_phone').value = (store.user_phone && store.user_phone !== 'N/A') ? store.user_phone : '';
      document.getElementById('edit_callback_base').value = store.public_server_url || currentGlobalServerUrl || currentRequestOrigin || '';
      document.getElementById('edit_source_url').value = store.source_url || '';
      const primaryShopLower = (store.shopify_domain || '').toLowerCase();
      document.getElementById('edit_allowed_domains').value = Array.isArray(store.allowed_domains)
        ? store.allowed_domains.filter(d => String(d || '').toLowerCase() !== primaryShopLower).join(', ')
        : '';
      document.getElementById('edit_shopify_token').value = '';
      document.getElementById('edit_webhook_secret').value = '';
      const errBox = document.getElementById('editErrorBox');
      errBox.textContent = '';
      errBox.className = 'edit-error-box';
      document.getElementById('editStoreModal').classList.add('active');
    }

    function closeEditStoreModal() {
      document.getElementById('editStoreModal').classList.remove('active');
    }

    document.getElementById('editStoreForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const storeId = document.getElementById('edit_store_id').value;
      const platform = document.getElementById('edit_store_platform').value || 'shopify';
      const isShopify = platform === 'shopify';
      const saveBtn = document.getElementById('editSaveBtn');
      const errBox = document.getElementById('editErrorBox');
      errBox.textContent = '';
      errBox.className = 'edit-error-box';
      saveBtn.disabled = true;
      saveBtn.textContent = 'Verifying & saving...';

      try {
        const tokenVal = isShopify ? document.getElementById('edit_shopify_token').value.trim() : '';
        if (isShopify && tokenVal && !tokenVal.startsWith('shpat_')) {
          throw new Error("Invalid token format: Shopify Admin API Access Tokens must start with 'shpat_'.");
        }
        const secretVal = isShopify ? document.getElementById('edit_webhook_secret').value.trim() : '';
        const publicUrlVal = validatePublicServerUrlInput(
          document.getElementById('edit_callback_base').value,
          { allowEmpty: true }
        );
        const payload = {
          store_name: document.getElementById('edit_store_name').value.trim(),
          user_name: document.getElementById('edit_user_name').value.trim(),
          user_email: document.getElementById('edit_user_email').value.trim(),
          user_phone: document.getElementById('edit_user_phone').value.trim(),
          source_url: document.getElementById('edit_source_url').value.trim(),
          allowed_domains: document.getElementById('edit_allowed_domains').value.trim(),
          public_server_url: publicUrlVal,
          callback_base_url: publicUrlVal
        };
        if (isShopify) {
          payload.shopify_domain = document.getElementById('edit_shopify_domain').value.trim();
          if (tokenVal) payload.shopify_token = tokenVal;
          if (secretVal) payload.webhook_secret = secretVal;
        }
        const res = await fetch('/api/admin/stores/' + encodeURIComponent(storeId), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const json = await res.json();
        if (!res.ok || json.status !== 'success') {
          throw new Error(json.message || 'Failed to update store');
        }
        closeEditStoreModal();
        showToast('Store updated (store key preserved)');
        async function toggleWhatsApp(id, checkboxEl) {
      try {
        const res = await fetch('/api/admin/stores/' + encodeURIComponent(id) + '/whatsapp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ whatsapp_enabled: Boolean(checkboxEl.checked) })
        });
        if (!res.ok) checkboxEl.checked = !checkboxEl.checked;
      } catch {
        checkboxEl.checked = !checkboxEl.checked;
      }
    }

    loadStats();
        await loadStores();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.className = 'edit-error-box active';
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Changes';
      }
    });

    // Delete Store & Permanently Revoke Key
    function confirmDeleteStore(storeId, storeName, shopifyDomain) {
      pendingStoreAction = { type: 'delete', storeId, storeName, shopifyDomain };
      document.getElementById('modalTitle').textContent = 'Delete Store & Disable Key';
      document.getElementById('modalDesc').textContent =
        'Are you sure you want to permanently delete "' + storeName + '" (' + shopifyDomain + ')? Its store key will be permanently disabled immediately and can never be reused.';
      document.getElementById('confirmActionBtn').textContent = 'Delete Permanently';
      document.getElementById('confirmModal').classList.add('active');
    }

    function closeConfirmModal() {
      document.getElementById('confirmModal').classList.remove('active');
      pendingStoreAction = null;
    }

    document.getElementById('confirmActionBtn').addEventListener('click', () => {
      if (pendingStoreAction) {
        const action = pendingStoreAction;
        closeConfirmModal();
        if (action.type === 'delete') {
          executeDeleteStore(action.storeId);
        } else {
          executeStatusChange(action.storeId, action.newStatus, action.checkbox);
        }
      }
    });

    async function executeDeleteStore(storeId) {
      try {
        const res = await fetch('/api/admin/stores/' + encodeURIComponent(storeId), {
          method: 'DELETE'
        });
        const json = await res.json();
        if (!res.ok || json.status !== 'success') {
          throw new Error(json.message || 'Failed to delete store');
        }
        showToast('Store deleted and key permanently disabled');
        async function toggleWhatsApp(id, checkboxEl) {
      try {
        const res = await fetch('/api/admin/stores/' + encodeURIComponent(id) + '/whatsapp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ whatsapp_enabled: Boolean(checkboxEl.checked) })
        });
        if (!res.ok) checkboxEl.checked = !checkboxEl.checked;
      } catch {
        checkboxEl.checked = !checkboxEl.checked;
      }
    }

    loadStats();
        loadStores();
      } catch (err) {
        alert('Error: ' + err.message);
      }
    }

    async function executeStatusChange(storeId, newStatus, checkbox) {
      try {
        const res = await fetch('/api/admin/stores/' + encodeURIComponent(storeId) + '/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: newStatus })
        });
        const json = await res.json();
        if (json.status === 'success') {
          checkbox.checked = (newStatus === 'enabled');
          const pill = checkbox.closest('.switch-wrap').querySelector('.status-pill');
          if (pill) {
            pill.className = 'status-pill ' + (newStatus === 'enabled' ? 'active' : 'disabled');
            pill.innerHTML = '<span class="status-dot ' + (newStatus === 'enabled' ? 'active' : 'disabled') + '"></span>' +
              (newStatus === 'enabled' ? 'Active' : 'Off');
          }
          showToast('Store status updated: ' + newStatus);
          async function toggleWhatsApp(id, checkboxEl) {
      try {
        const res = await fetch('/api/admin/stores/' + encodeURIComponent(id) + '/whatsapp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ whatsapp_enabled: Boolean(checkboxEl.checked) })
        });
        if (!res.ok) checkboxEl.checked = !checkboxEl.checked;
      } catch {
        checkboxEl.checked = !checkboxEl.checked;
      }
    }

    loadStats();
        } else {
          throw new Error(json.message || 'Failed to update store');
        }
      } catch (err) {
        alert('Error: ' + err.message);
        checkbox.checked = (newStatus !== 'enabled');
      }
    }

    function syncSetupPlatformFields() {
      const selectEl = document.getElementById('setup_platform');
      if (!selectEl) return;
      const platform = selectEl.value || 'shopify';
      const isShopify = platform === 'shopify';
      const shopifyWrap = document.getElementById('setupShopifyFields');
      const shopInput = document.getElementById('setup_shopify_store');
      const tokenInput = document.getElementById('setup_shopify_token');
      const domainsLabel = document.getElementById('setup_allowed_domains_label');
      const domainsHint = document.getElementById('setup_allowed_domains_hint');
      const submitBtn = document.getElementById('setupSubmitBtn');

      if (shopifyWrap) shopifyWrap.style.display = isShopify ? '' : 'none';
      if (shopInput) shopInput.required = isShopify;
      if (tokenInput) tokenInput.required = isShopify;

      if (isShopify) {
        if (domainsLabel) domainsLabel.textContent = 'Custom Storefront Domains (Optional)';
        if (domainsHint) domainsHint.textContent = 'Comma-separated custom domains allowed to use this key (primary Shopify domain is added automatically).';
        if (submitBtn) submitBtn.textContent = 'Verify & Connect Store';
      } else {
        if (domainsLabel) domainsLabel.textContent = 'Allowed Frontend Domains (Optional)';
        if (domainsHint) domainsHint.textContent = platform === 'custom'
          ? 'Optional storefront domains for direct browser requests. Leave blank for Next.js BFF server-to-server integration.'
          : 'Optional WordPress site domain(s) authorized to send direct browser requests.';
        if (submitBtn) submitBtn.textContent = platform === 'custom'
          ? 'Verify Source & Generate Next.js Key'
          : 'Verify Source & Generate WordPress Key';
      }
    }

    syncSetupPlatformFields();

    // Global Public CartBridge Server URL Settings Form
    const serverUrlForm = document.getElementById('serverUrlConfigForm');
    if (serverUrlForm) {
      serverUrlForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const saveBtn = document.getElementById('saveServerUrlBtn');
        const errBox = document.getElementById('serverUrlErrorBox');
        const resBox = document.getElementById('serverUrlResultBox');
        errBox.textContent = '';
        errBox.className = 'edit-error-box';
        resBox.className = 'setup-result';
        resBox.innerHTML = '';
        saveBtn.disabled = true;
        saveBtn.textContent = 'Validating & saving...';

        try {
          const cleanUrl = validatePublicServerUrlInput(
            document.getElementById('global_public_server_url').value,
            { allowEmpty: false }
          );
          const applyToAll = Boolean(document.getElementById('apply_url_to_all_stores').checked);

          const res = await fetch('/api/admin/settings/server-url', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              public_server_url: cleanUrl,
              apply_to_all_stores: applyToAll
            })
          });
          const json = await res.json();
          if (!res.ok || json.status !== 'success') {
            throw new Error(json.message || 'Failed to update Public CartBridge Server URL');
          }

          const d = json.data || {};
          syncServerUrlDisplays(d.public_server_url || cleanUrl, true);
          await loadStores();

          const whWarnings = Array.isArray(d.shopify_webhook_warnings) ? d.shopify_webhook_warnings : [];
          const warnHtml = (d.schema_migration_required || whWarnings.length > 0)
            ? '<div class="setup-warn-box">' +
                (d.schema_migration_required ? '<div><strong>Database note:</strong> Run the latest <code>schema.sql</code> migration in Supabase SQL Editor so global <code>app_settings</code> persists cleanly.</div>' : '') +
                (whWarnings.length > 0 ? '<div><strong>Shopify webhook sync notes:</strong> ' + escapeHtml(whWarnings.join('; ')) + '</div>' : '') +
              '</div>'
            : '';

          resBox.className = 'setup-result ok';
          resBox.innerHTML =
            '<div style="font-weight: 600; color: #065f46; margin-bottom: 4px;">Public CartBridge Server URL updated</div>' +
            '<div style="font-size: 12px; color: #047857;">Active URL: <strong>' + escapeHtml(d.public_server_url) + '</strong> &bull; Stores updated: ' + escapeHtml(String(d.stores_updated ?? 0)) + ' &bull; Shopify webhooks synced: ' + escapeHtml(String(d.shopify_webhooks_synced ?? 0)) + '</div>' +
            warnHtml;
          showToast('Public CartBridge Server URL saved');
        } catch (err) {
          errBox.textContent = err.message;
          errBox.className = 'edit-error-box active';
        } finally {
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save Public Server URL';
        }
      });
    }

    // Integrated Setup Form Submit
    const setupForm = document.getElementById('adminSetupForm');
    const setupBtn = document.getElementById('setupSubmitBtn');
    const setupBox = document.getElementById('setupResultBox');

    setupForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const platform = document.getElementById('setup_platform').value || 'shopify';
      const isShopify = platform === 'shopify';
      setupBtn.disabled = true;
      setupBtn.textContent = isShopify
        ? 'Verifying connections & registering store...'
        : 'Validating source catalog & generating store key...';
      setupBox.className = 'setup-result';
      setupBox.innerHTML = '';

      try {
        const tokenVal = isShopify ? document.getElementById('setup_shopify_token').value.trim() : '';
        const clientIdVal = isShopify ? (document.getElementById('setup_shopify_client_id')?.value.trim() || '') : '';
        if (isShopify && tokenVal && !tokenVal.startsWith('shpat_')) {
          throw new Error("Invalid token format: Shopify Admin API Access Tokens must start with 'shpat_'. It looks like you entered the App API Key or Client ID instead.");
        }

        const publicServerUrl = validatePublicServerUrlInput(
          document.getElementById('setup_callback_base').value,
          { allowEmpty: true }
        );

        const payload = {
          platform,
          store_name: document.getElementById('setup_store_name').value.trim(),
          user_name: document.getElementById('setup_user_name').value.trim(),
          user_email: document.getElementById('setup_user_email').value.trim(),
          source_url: document.getElementById('setup_source_url').value.trim(),
          allowed_domains: document.getElementById('setup_allowed_domains').value.trim(),
          public_server_url: publicServerUrl,
          callback_base_url: publicServerUrl
        };
        if (isShopify) {
          payload.shopify_store = document.getElementById('setup_shopify_store').value.trim();
          payload.shopify_token = tokenVal;
          payload.webhook_secret = document.getElementById('setup_webhook_secret').value.trim();
        }

        const res = await fetch('/api/admin/setup/store-key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });

        const json = await res.json();
        if (!res.ok || json.status !== 'success') {
          throw new Error(json.message || 'Setup verification failed');
        }

        const d = json.data;
        const resolvedServerUrl = d.public_server_url || currentGlobalServerUrl || currentRequestOrigin || '';
        const missingScopes = isShopify && Array.isArray(d.missing_scopes) ? d.missing_scopes : [];
        const missingHtml = missingScopes.length > 0
          ? '<div class="setup-warn-box"><strong>Missing Required Shopify Scopes:</strong> ' +
              missingScopes.map(sc => '<span class="scope-pill-warn" style="margin-left: 4px;">' + escapeHtml(sc) + '</span>').join('') +
              '<div style="margin-top: 4px;">Draft Order checkout or orders/create webhook will fail until these scopes are enabled in Shopify Admin.</div>' +
            '</div>'
          : '';

        const headerHtml = isShopify
          ? '<div style="font-weight: 600; color: #065f46; margin-bottom: 6px;">Connected to ' + escapeHtml(d.shopify_shop_name) + ' (' + escapeHtml(d.shopify_currency) + ')</div>' +
            '<div style="font-size: 12px; color: #047857; margin-bottom: 12px;">Source Catalog: ' + escapeHtml(d.source_store || d.source_url) + ' &bull; Domain Lock: ' + escapeHtml(d.shopify_domain || d.shopify_shop_name) + ' &bull; Webhook: ' + escapeHtml(d.webhook_status || 'unknown') + ' &bull; Server URL: ' + escapeHtml(resolvedServerUrl || 'Auto') + '</div>'
          : '<div style="font-weight: 600; color: #065f46; margin-bottom: 6px;">Registered ' + escapeHtml(formatPlatformLabel(d.platform || platform)) + ' Store: ' + escapeHtml(d.store_name || payload.store_name) + '</div>' +
            '<div style="font-size: 12px; color: #047857; margin-bottom: 12px;">Store ID: ' + escapeHtml(d.store_id || d.shopify_store) + ' &bull; Categories Verified: ' + escapeHtml(String(d.categories_found ?? 0)) + ' &bull; Server URL: ' + escapeHtml(resolvedServerUrl || 'Auto') + '</div>';

        let integrationHtml = '';
        let copyEnvBtnHtml = '';
        if (platform === 'custom') {
          integrationHtml =
            '<div style="font-size: 12px; font-weight: 500; color: #065f46; margin-top: 12px;">Next.js Integration (.env):</div>' +
            '<pre class="token-display" id="generatedIntegrationOut" style="white-space: pre-wrap; margin-top: 6px;"></pre>';
          copyEnvBtnHtml = '<button type="button" class="btn-secondary" id="copyEnvSnippetBtn">Copy .env Config</button>';
        } else if (platform === 'wordpress') {
          integrationHtml =
            '<div style="font-size: 12px; font-weight: 500; color: #065f46; margin-top: 12px;">WordPress Integration Snippet:</div>' +
            '<pre class="token-display" id="generatedIntegrationOut" style="white-space: pre-wrap; margin-top: 6px;"></pre>';
          copyEnvBtnHtml = '<button type="button" class="btn-secondary" id="copyEnvSnippetBtn">Copy WP Snippet</button>';
        } else if (resolvedServerUrl) {
          integrationHtml =
            '<div style="font-size: 12px; font-weight: 500; color: #065f46; margin-top: 12px;">Shopify SDK &amp; Webhook Server URL:</div>' +
            '<pre class="token-display" id="generatedIntegrationOut" style="white-space: pre-wrap; margin-top: 6px;"></pre>';
        }

        setupBox.className = 'setup-result ok';
        setupBox.innerHTML =
          headerHtml +
          missingHtml +
          '<div style="font-size: 12px; font-weight: 500; color: #065f46; margin-bottom: 4px;">Store Key:</div>' +
          '<div class="token-display" id="generatedKeyOut"></div>' +
          integrationHtml +
          '<div style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: 14px;">' +
            '<button type="button" class="btn-secondary" data-key="' + escapeHtml(d.store_key) + '" onclick="copyText(this.dataset.key)">Copy Store Key</button>' +
            copyEnvBtnHtml +
            '<button type="button" class="btn-primary" data-tab="stores" onclick="switchTab(this.dataset.tab)">Go to Stores List</button>' +
          '</div>';

        document.getElementById('generatedKeyOut').textContent = d.store_key;
        const integEl = document.getElementById('generatedIntegrationOut');
        if (integEl) {
          const lines = [];
          if (platform === 'custom') {
            lines.push('CARTBRIDGE_API_URL=' + resolvedServerUrl);
            lines.push('NEXT_PUBLIC_CARTBRIDGE_API_BASE_URL=' + resolvedServerUrl);
            lines.push('CARTBRIDGE_STORE_KEY=' + d.store_key);
          } else if (platform === 'wordpress') {
            lines.push('API Base URL: ' + resolvedServerUrl);
            lines.push('<script src="' + resolvedServerUrl + '/sdk/cartbridge.min.js">' + '<' + '/script>');
          } else {
            lines.push('Public Server URL: ' + resolvedServerUrl);
            lines.push('SDK URL: ' + resolvedServerUrl + '/sdk/cartbridge.min.js');
            if (d.webhook_address) lines.push('Webhook URL: ' + d.webhook_address);
          }
          const snippetText = lines.join('\\n');
          integEl.textContent = snippetText;
          const copyIntegBtn = document.getElementById('copyEnvSnippetBtn');
          if (copyIntegBtn) {
            copyIntegBtn.addEventListener('click', () => copyText(snippetText, 'Integration snippet copied to clipboard'));
          }
        }
        showToast(missingScopes.length > 0 ? 'Store saved with missing scopes warning' : 'Store successfully registered');
        async function toggleWhatsApp(id, checkboxEl) {
      try {
        const res = await fetch('/api/admin/stores/' + encodeURIComponent(id) + '/whatsapp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ whatsapp_enabled: Boolean(checkboxEl.checked) })
        });
        if (!res.ok) checkboxEl.checked = !checkboxEl.checked;
      } catch {
        checkboxEl.checked = !checkboxEl.checked;
      }
    }

    loadStats();
        loadStores();
      } catch (err) {
        setupBox.className = 'setup-result err';
        setupBox.textContent = err.message;
      } finally {
        setupBtn.disabled = false;
        syncSetupPlatformFields();
      }
    });

    // Change Password Form Submit
    document.getElementById('changePasswordForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const curr = document.getElementById('current_password').value;
      const next = document.getElementById('new_password').value;
      const conf = document.getElementById('confirm_password').value;

      if (next !== conf) {
        alert('New passwords do not match');
        return;
      }

      try {
        const res = await fetch('/api/admin/change-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ current_password: curr, new_password: next })
        });
        const json = await res.json();
        if (json.status === 'success') {
          showToast('Password updated successfully');
          document.getElementById('changePasswordForm').reset();
        } else {
          alert('Error: ' + (json.message || 'Failed to update password'));
        }
      } catch (err) {
        alert('Network error: ' + err.message);
      }
    });

    // Initialize Active Tab
    const hash = window.location.hash.replace('#', '');
    if (hash && ['dashboard', 'stores', 'setup', 'settings'].includes(hash)) {
      switchTab(hash);
    } else {
      switchTab('dashboard');
    }
    async function toggleWhatsApp(id, checkboxEl) {
      try {
        const res = await fetch('/api/admin/stores/' + encodeURIComponent(id) + '/whatsapp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ whatsapp_enabled: Boolean(checkboxEl.checked) })
        });
        if (!res.ok) checkboxEl.checked = !checkboxEl.checked;
      } catch {
        checkboxEl.checked = !checkboxEl.checked;
      }
    }

    loadStats();
    loadStores();
    loadServerList();
    loadServerMetrics();

    async function loadServerList() {
      try {
        const res = await fetch('/_worker/servers');
        if (!res.ok) return;
        const json = await res.json();
        const list = Array.isArray(json.servers) ? json.servers : [];
        const sel = document.getElementById('smServerSelect');
        if (!sel || list.length === 0) return;
        sel.innerHTML = '<option value="">Auto (Load Balanced)</option>' +
          list.map(u => '<option value="' + u + '">' + u.replace('https://', '').replace('http://', '') + '</option>').join('');
      } catch {}
    }

    async function loadServerMetrics() {
      try {
        const target = document.getElementById('smServerSelect')?.value || '';
        const res = await fetch('/api/admin/metrics', {
          headers: target ? { 'X-CB-Target-Server': target } : {}
        });
        const json = await res.json();
        if (!res.ok || json.status !== 'success') return;
        const d = json.data || {};
        document.getElementById('smUptime').textContent = (d.uptime_seconds || 0) + 's';
        document.getElementById('smMem').textContent = (d.memory_mb?.rss || 0) + ' / ' + (d.memory_mb?.heap_used || 0) + ' MB';
        document.getElementById('smCpu').textContent = (d.cpu_ms?.user || 0) + ' / ' + (d.cpu_ms?.system || 0) + ' ms';
        document.getElementById('smOut').textContent = String(d.outbound_requests ?? 0);
        const bwLabel = document.getElementById('smBandwidthLabel');
        if (bwLabel) bwLabel.textContent = ((d.outbound_kb || 0) >= 1024 ? ((d.outbound_kb / 1024).toFixed(2) + ' MB') : ((d.outbound_kb || 0) + ' KB'));
        const chart = document.getElementById('smBandwidthChart');
        const hist = Array.isArray(d.outbound_history) ? d.outbound_history : [];
        if (chart && hist.length > 0) {
          const grid = '<line x1="10" y1="20" x2="535" y2="20" stroke="#1e293b" stroke-width="1"/><line x1="10" y1="50" x2="535" y2="50" stroke="#1e293b" stroke-width="1"/><line x1="10" y1="80" x2="535" y2="80" stroke="#1e293b" stroke-width="1"/>';
          const maxVal = Math.max(1, ...hist.map(h => h.reqs || h.kb || 0));
          const midVal = Math.round(maxVal / 2);
          const yLabels = '<text x="542" y="24" fill="#94a3b8" font-size="10">' + maxVal + ' req</text>' +
            '<text x="542" y="54" fill="#94a3b8" font-size="10">' + midVal + ' req</text>' +
            '<text x="542" y="84" fill="#94a3b8" font-size="10">0</text>';
          const coords = hist.map((h, idx) => {
            const x = hist.length === 1 ? 270 : Math.round((idx / (hist.length - 1)) * 520) + 10;
            const y = 80 - Math.round(((h.reqs || h.kb || 0) / maxVal) * 60);
            return { x, y, ts: h.ts || '' };
          });
          const pts = coords.map(c => c.x + ',' + c.y).join(' ');
          const dots = coords.map(c => '<circle cx="' + c.x + '" cy="' + c.y + '" r="3" fill="#a78bfa" />').join('');
          const xLabels = coords.length === 1
            ? '<text x="270" y="96" text-anchor="middle" fill="#94a3b8" font-size="10">' + coords[0].ts + '</text>'
            : '<text x="10" y="96" fill="#94a3b8" font-size="10">' + coords[0].ts + '</text><text x="530" y="96" text-anchor="end" fill="#94a3b8" font-size="10">' + coords[coords.length - 1].ts + '</text>';
          chart.innerHTML = grid + yLabels + xLabels + (coords.length >= 2 ? '<polyline fill="none" stroke="#a78bfa" stroke-width="2.5" points="' + pts + '" />' : '') + dots;
        }
        const logsEl = document.getElementById('smLogs');
        logsEl.textContent = (d.logs || []).map(l => '[' + l.ts + '] [' + l.level + '] ' + l.msg).join('\\n') || 'No logs yet.';
      } catch {}
    }

    async function controlServer(action) {
      if (!confirm('Are you sure you want to ' + action + ' this server?')) return;
      try {
        const target = document.getElementById('smServerSelect')?.value || '';
        const res = await fetch('/api/admin/server-control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(target ? { 'X-CB-Target-Server': target } : {}) },
          body: JSON.stringify({ action })
        });
        const json = await res.json();
        alert(json.message || (res.ok ? 'Done' : 'Failed'));
      } catch (e) {
        alert('Error: ' + e.message);
      }
    }
  </script>
</body>
</html>`;
}

module.exports = {
    renderAdminLoginPage,
    renderAdminDashboardPage
};

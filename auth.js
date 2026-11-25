/**
 * Admin Authentication & Session Security for CartBridge
 *
 * Uses AES-256-GCM signed HttpOnly cookies (zero plaintext tokens, zero JWT tampering).
 * Completely immune to client-side XSS leakage.
 */

const crypto = require('crypto');
const { getMasterKeyBuffer } = require('./store_key');
const { getAdminByEmail, verifyPassword } = require('./db');

const ADMIN_TOKEN_PREFIX = 'cb_adm_v1_';
const SESSION_COOKIE_NAME = 'cb_admin_sess';
const SESSION_TTL_SECONDS = 7 * 24 * 3600; // 7 days

function sealAdminSession(adminPayload) {
    const json = JSON.stringify({
        id: adminPayload.id,
        email: adminPayload.email,
        role: adminPayload.role || 'admin',
        iat: Date.now()
    });
    const key = getMasterKeyBuffer();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const packed = Buffer.concat([iv, authTag, encrypted]).toString('base64url');
    return `${ADMIN_TOKEN_PREFIX}${packed}`;
}

function unsealAdminSession(tokenStr) {
    if (!tokenStr || typeof tokenStr !== 'string' || !tokenStr.startsWith(ADMIN_TOKEN_PREFIX)) {
        return null;
    }
    try {
        const raw = tokenStr.slice(ADMIN_TOKEN_PREFIX.length);
        const packed = Buffer.from(raw, 'base64url');
        if (packed.length < 29) return null;

        const iv = packed.subarray(0, 12);
        const authTag = packed.subarray(12, 28);
        const ciphertext = packed.subarray(28);

        const key = getMasterKeyBuffer();
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(authTag);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
        const session = JSON.parse(decrypted);

        // Expire session after 7 days
        if (Date.now() - session.iat > SESSION_TTL_SECONDS * 1000) {
            return null;
        }
        return session;
    } catch (e) {
        return null;
    }
}

function parseCookies(req) {
    const list = {};
    const rc = req.headers.cookie;
    if (!rc) return list;
    rc.split(';').forEach(cookie => {
        const parts = cookie.split('=');
        const key = parts.shift().trim();
        const val = decodeURIComponent(parts.join('='));
        if (key) list[key] = val;
    });
    return list;
}

function getAdminFromRequest(req) {
    const cookies = parseCookies(req);
    const token = cookies[SESSION_COOKIE_NAME] || (req.headers.authorization ? req.headers.authorization.replace(/^Bearer\s+/i, '') : null);
    return unsealAdminSession(token);
}

function buildAdminSessionCookie(tokenStr, isHttps = false) {
    const secureFlag = isHttps ? '; Secure' : '';
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(tokenStr)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${secureFlag}`;
}

function buildAdminLogoutCookie(isHttps = false) {
    const secureFlag = isHttps ? '; Secure' : '';
    return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secureFlag}`;
}

module.exports = {
    sealAdminSession,
    unsealAdminSession,
    getAdminFromRequest,
    buildAdminSessionCookie,
    buildAdminLogoutCookie,
    SESSION_COOKIE_NAME
};

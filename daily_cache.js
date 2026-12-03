/**
 * CartBridge Daily Midnight Cache (IST / Asia/Kolkata)
 *
 * Store-isolated daily cache refreshing once per day at 12:00 AM IST (UTC+05:30).
 * Used ONLY for eligible non-dynamic endpoints:
 *   - Home Page Trending Products API (GET /api/home, GET /api/products?sort=new&limit=8)
 *   - Internal Categories Lookup (categories.js, used by category-products & setup)
 *   - Store Info metadata (getStoreInfo)
 *   - Geo Pincode lookup (GET /api/geo/pincode)
 *   - Store Encryption Config discovery (getStoreConfig)
 *
 * Dynamic routes (/collection/all, /search, /api/product*, cart, auth, orders, checkout)
 * NEVER use this cache.
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MAX_DAILY_CACHE_SIZE = 1000;

const cacheStore = new Map();
const inFlightStore = new Map();
let midnightSweepTimer = null;
let nowProvider = () => Date.now();

function defaultNowProvider() {
    return Date.now();
}
nowProvider = defaultNowProvider;

/**
 * Returns the calendar date string (YYYY-MM-DD) in IST (Asia/Kolkata, UTC+05:30).
 */
function getIstDayKey(epochMs = nowProvider()) {
    const shifted = new Date(epochMs + IST_OFFSET_MS);
    const year = shifted.getUTCFullYear();
    const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const day = String(shifted.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/**
 * Returns the UTC epoch milliseconds of the next 12:00:00.000 AM IST boundary.
 */
function getNextIstMidnightMs(epochMs = nowProvider()) {
    const shifted = new Date(epochMs + IST_OFFSET_MS);
    return Date.UTC(
        shifted.getUTCFullYear(),
        shifted.getUTCMonth(),
        shifted.getUTCDate() + 1,
        0, 0, 0, 0
    ) - IST_OFFSET_MS;
}

/**
 * Remaining whole seconds until 12:00 AM IST for accurate client Cache-Control max-age.
 */
function getSecondsUntilIstMidnight(epochMs = nowProvider()) {
    return Math.max(0, Math.floor((getNextIstMidnightMs(epochMs) - epochMs) / 1000));
}

function deepFreeze(value) {
    if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
        return value;
    }
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            deepFreeze(value[i]);
        }
    } else {
        for (const key of Object.keys(value)) {
            deepFreeze(value[key]);
        }
    }
    return Object.freeze(value);
}

function shallowReturnSafe(value) {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.slice();
    }
    return { ...value };
}

function purgeExpiredEntries(currentMs = nowProvider()) {
    const currentDay = getIstDayKey(currentMs);
    for (const [key, entry] of cacheStore.entries()) {
        if (entry.dayKey !== currentDay || currentMs >= entry.expiresAt) {
            cacheStore.delete(key);
        }
    }
}

function scheduleNextMidnightSweep() {
    if (midnightSweepTimer) {
        clearTimeout(midnightSweepTimer);
        midnightSweepTimer = null;
    }
    if (cacheStore.size === 0) return;

    const currentMs = nowProvider();
    const delayMs = Math.max(50, getNextIstMidnightMs(currentMs) - currentMs + 25);
    midnightSweepTimer = setTimeout(() => {
        midnightSweepTimer = null;
        purgeExpiredEntries(nowProvider());
        scheduleNextMidnightSweep();
    }, delayMs);
    midnightSweepTimer.unref();
}

function getCachedEntry(key, currentMs = nowProvider()) {
    const entry = cacheStore.get(key);
    if (!entry) return null;

    const currentDay = getIstDayKey(currentMs);
    if (entry.dayKey !== currentDay || currentMs >= entry.expiresAt) {
        cacheStore.delete(key);
        return null;
    }

    // Refresh insertion order for LRU eviction
    cacheStore.delete(key);
    cacheStore.set(key, entry);
    return shallowReturnSafe(entry.data);
}

function setCachedEntry(key, data, startedMs, customTtlMs = null) {
    const dayKey = getIstDayKey(startedMs);
    const midnightAt = getNextIstMidnightMs(startedMs);
    const expiresAt = (typeof customTtlMs === 'number' && customTtlMs > 0)
        ? Math.min(midnightAt, startedMs + customTtlMs)
        : midnightAt;

    if (cacheStore.has(key)) {
        cacheStore.delete(key);
    } else if (cacheStore.size >= MAX_DAILY_CACHE_SIZE) {
        const oldestKey = cacheStore.keys().next().value;
        cacheStore.delete(oldestKey);
    }

    const stored = deepFreeze(structuredClone(data));
    cacheStore.set(key, {
        data: stored,
        dayKey,
        expiresAt,
        cachedAt: startedMs
    });

    if (nowProvider === defaultNowProvider) {
        scheduleNextMidnightSweep();
    }
}

/**
 * Reads from today's IST cache or fetches upstream once (coalescing concurrent misses).
 * Errors are never cached. Entries expire cleanly at 12:00 AM IST.
 */
async function getOrFetchDaily(key, fetcher, options = {}) {
    const {
        forceRefresh = false,
        shouldCache = (val) => val !== null && val !== undefined,
        ttlMs = null
    } = options;

    const currentMs = nowProvider();
    if (!forceRefresh) {
        const cached = getCachedEntry(key, currentMs);
        if (cached !== null) {
            return cached;
        }
    } else {
        cacheStore.delete(key);
    }

    const currentDayKey = getIstDayKey(currentMs);
    const existing = inFlightStore.get(key);
    if (!forceRefresh && existing && existing.dayKey === currentDayKey) {
        const shared = await existing.promise;
        return shallowReturnSafe(shared);
    }

    const startedMs = nowProvider();
    const startedDayKey = getIstDayKey(startedMs);

    const promise = Promise.resolve()
        .then(async () => {
            const fresh = await fetcher();
            if (shouldCache(fresh)) {
                const resolvedTtl = typeof ttlMs === 'function' ? ttlMs(fresh) : ttlMs;
                setCachedEntry(key, fresh, startedMs, resolvedTtl);
            }
            return fresh;
        })
        .finally(() => {
            if (inFlightStore.get(key) === entry) {
                inFlightStore.delete(key);
            }
        });

    const entry = { promise, dayKey: startedDayKey };
    inFlightStore.set(key, entry);

    const result = await promise;
    return shallowReturnSafe(result);
}

/**
 * Exports active non-expired entries (pure metadata snapshot) and hydrates safely
 * while discarding any entry whose dayKey or expiresAt crossed 12:00 AM IST.
 */
function exportSnapshot() {
    const currentMs = nowProvider();
    purgeExpiredEntries(currentMs);
    const entries = [];
    for (const [key, entry] of cacheStore.entries()) {
        entries.push([key, {
            data: structuredClone(entry.data),
            dayKey: entry.dayKey,
            expiresAt: entry.expiresAt,
            cachedAt: entry.cachedAt
        }]);
    }
    return entries;
}

function hydrateSnapshot(entries = []) {
    if (!Array.isArray(entries)) return 0;
    const currentMs = nowProvider();
    const currentDay = getIstDayKey(currentMs);
    let restored = 0;

    for (const item of entries) {
        if (!Array.isArray(item) || item.length !== 2) continue;
        const [key, entry] = item;
        if (!entry || entry.dayKey !== currentDay || currentMs >= entry.expiresAt) {
            continue;
        }
        if (cacheStore.size >= MAX_DAILY_CACHE_SIZE && !cacheStore.has(key)) {
            const oldestKey = cacheStore.keys().next().value;
            cacheStore.delete(oldestKey);
        }
        cacheStore.set(key, {
            data: deepFreeze(structuredClone(entry.data)),
            dayKey: entry.dayKey,
            expiresAt: entry.expiresAt,
            cachedAt: entry.cachedAt || currentMs
        });
        restored++;
    }
    if (restored > 0 && nowProvider === defaultNowProvider) {
        scheduleNextMidnightSweep();
    }
    return restored;
}

function setNowProviderForTests(fn) {
    nowProvider = typeof fn === 'function' ? fn : defaultNowProvider;
}

function clearForTests() {
    if (midnightSweepTimer) {
        clearTimeout(midnightSweepTimer);
        midnightSweepTimer = null;
    }
    cacheStore.clear();
    inFlightStore.clear();
    nowProvider = defaultNowProvider;
}

function getEntryMetadataForTests(key) {
    const entry = cacheStore.get(key);
    if (!entry) return null;
    return { dayKey: entry.dayKey, expiresAt: entry.expiresAt, cachedAt: entry.cachedAt };
}

module.exports = {
    IST_OFFSET_MS,
    getIstDayKey,
    getNextIstMidnightMs,
    getSecondsUntilIstMidnight,
    getOrFetchDaily,
    purgeExpiredEntries,
    exportSnapshot,
    hydrateSnapshot,
    setNowProviderForTests,
    clearForTests,
    getEntryMetadataForTests
};

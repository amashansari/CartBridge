/**
 * Lightweight Performance & Stability Monitor for CartBridge
 *
 * Uses built-in Node.js `perf_hooks` & `process` APIs (zero dependencies).
 * Collects CPU utilization, event loop lag, memory usage, active concurrency,
 * per-route latency, outbound upstream/Shopify timings, and cache hit/miss ratios
 * without logging or exposing secrets, tokens, OTPs, or environment credentials.
 */

const { monitorEventLoopDelay, performance } = require('perf_hooks');

const MAX_ROUTE_BUCKETS = 80;

const startedAt = Date.now();
let lastCpuSample = process.cpuUsage();
let lastCpuWallMs = performance.now();
let lastCpuPercent = 0;

let eventLoopMonitor = null;
try {
    eventLoopMonitor = monitorEventLoopDelay({ resolution: 20 });
    eventLoopMonitor.enable();
} catch {
    eventLoopMonitor = null;
}

const httpStats = {
    activeRequests: 0,
    peakActiveRequests: 0,
    totalRequests: 0,
    errorResponses5xx: 0,
    shedRequests503: 0,
    totalDurationMs: 0,
    maxDurationMs: 0
};

const routeBuckets = new Map();
const cacheCounters = Object.create(null);

const outboundStats = {
    upstream: {
        requests: 0,
        errors: 0,
        timeouts: 0,
        retries: 0,
        rateLimited429: 0,
        active: 0,
        queued: 0,
        peakActive: 0,
        totalDurationMs: 0,
        maxDurationMs: 0
    },
    shopify: {
        requests: 0,
        errors: 0,
        timeouts: 0,
        retries: 0,
        rateLimited429: 0,
        totalDurationMs: 0,
        maxDurationMs: 0
    }
};

function recordCacheHit(name) {
    const b = cacheCounters[name] || (cacheCounters[name] = { hits: 0, misses: 0 });
    b.hits++;
}

function recordCacheMiss(name) {
    const b = cacheCounters[name] || (cacheCounters[name] = { hits: 0, misses: 0 });
    b.misses++;
}

function normalizeMetricRoute(pathname) {
    if (!pathname) return '/';
    if (pathname.startsWith('/media/c/')) return '/media/c/:bucket/*';
    if (pathname.startsWith('/media/s/')) return '/media/s/:token';
    if (pathname.startsWith('/api/product/')) return '/api/product/:slug';
    if (/^\/api\/categor(?:y|ies)\/[^/]+\/products$/.test(pathname)) return '/api/categories/:id/products';
    if (/^\/api\/admin\/stores\/[^/]+\/status$/.test(pathname)) return '/api/admin/stores/:id/status';
    if (/^\/api\/admin\/stores\/[^/]+\/check-scopes$/.test(pathname)) return '/api/admin/stores/:id/check-scopes';
    if (/^\/api\/admin\/stores\/[^/]+$/.test(pathname)) return '/api/admin/stores/:id';
    return pathname;
}

function beginHttpRequest() {
    httpStats.activeRequests++;
    httpStats.totalRequests++;
    if (httpStats.activeRequests > httpStats.peakActiveRequests) {
        httpStats.peakActiveRequests = httpStats.activeRequests;
    }
    return performance.now();
}

function endHttpRequest(pathname, statusCode, startMs) {
    if (httpStats.activeRequests > 0) {
        httpStats.activeRequests--;
    }
    const dur = Math.max(0, performance.now() - startMs);
    httpStats.totalDurationMs += dur;
    if (dur > httpStats.maxDurationMs) {
        httpStats.maxDurationMs = dur;
    }
    if (statusCode >= 500) {
        httpStats.errorResponses5xx++;
    }

    const key = normalizeMetricRoute(pathname);
    let bucket = routeBuckets.get(key);
    if (!bucket) {
        if (routeBuckets.size >= MAX_ROUTE_BUCKETS) {
            const oldest = routeBuckets.keys().next().value;
            routeBuckets.delete(oldest);
        }
        bucket = { count: 0, errors5xx: 0, totalMs: 0, maxMs: 0 };
        routeBuckets.set(key, bucket);
    }
    bucket.count++;
    bucket.totalMs += dur;
    if (dur > bucket.maxMs) bucket.maxMs = dur;
    if (statusCode >= 500) bucket.errors5xx++;
}

function recordShedRequest() {
    httpStats.shedRequests503++;
}

function recordOutboundMetric(target, { durationMs = 0, error = false, timeout = false, retry = false, rateLimited = false } = {}) {
    const stats = outboundStats[target];
    if (!stats) return;
    if (!retry) {
        stats.requests++;
        stats.totalDurationMs += durationMs;
        if (durationMs > stats.maxDurationMs) stats.maxDurationMs = durationMs;
    } else {
        stats.retries++;
    }
    if (error) stats.errors++;
    if (timeout) stats.timeouts++;
    if (rateLimited) stats.rateLimited429++;
}

function updateUpstreamConcurrency(active, queued) {
    outboundStats.upstream.active = active;
    outboundStats.upstream.queued = queued;
    if (active > outboundStats.upstream.peakActive) {
        outboundStats.upstream.peakActive = active;
    }
}

function sampleCpuPercent() {
    const nowWall = performance.now();
    const elapsedMs = nowWall - lastCpuWallMs;
    const cpuDelta = process.cpuUsage(lastCpuSample);
    if (elapsedMs >= 50) {
        const usedMs = (cpuDelta.user + cpuDelta.system) / 1000;
        lastCpuPercent = Number(((usedMs / elapsedMs) * 100).toFixed(1));
        lastCpuSample = process.cpuUsage();
        lastCpuWallMs = nowWall;
    }
    return {
        recent_cpu_percent: lastCpuPercent,
        total_cpu_time_ms: Number(((process.cpuUsage().user + process.cpuUsage().system) / 1000).toFixed(1))
    };
}

function getDiagnosticsSnapshot() {
    const mem = process.memoryUsage();
    const cpu = sampleCpuPercent();
    const slowestRoutes = Array.from(routeBuckets.entries())
        .map(([route, b]) => ({
            route,
            count: b.count,
            errors_5xx: b.errors5xx,
            avg_ms: Number((b.totalMs / Math.max(1, b.count)).toFixed(2)),
            max_ms: Number(b.maxMs.toFixed(2))
        }))
        .sort((a, b) => b.avg_ms - a.avg_ms)
        .slice(0, 12);

    const caches = {};
    for (const [name, c] of Object.entries(cacheCounters)) {
        const total = c.hits + c.misses;
        caches[name] = {
            hits: c.hits,
            misses: c.misses,
            hit_rate_pct: total > 0 ? Number(((c.hits / total) * 100).toFixed(1)) : 0
        };
    }

    return {
        uptime_seconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
        process: {
            node_version: process.version,
            ...cpu,
            memory_mb: {
                rss: Number((mem.rss / 1048576).toFixed(1)),
                heap_used: Number((mem.heapUsed / 1048576).toFixed(1)),
                heap_total: Number((mem.heapTotal / 1048576).toFixed(1)),
                external: Number((mem.external / 1048576).toFixed(1))
            }
        },
        event_loop_ms: eventLoopMonitor ? {
            min: Number((eventLoopMonitor.min / 1e6).toFixed(2)),
            mean: Number((eventLoopMonitor.mean / 1e6).toFixed(2)),
            p50: Number((eventLoopMonitor.percentile(50) / 1e6).toFixed(2)),
            p95: Number((eventLoopMonitor.percentile(95) / 1e6).toFixed(2)),
            p99: Number((eventLoopMonitor.percentile(99) / 1e6).toFixed(2)),
            max: Number((eventLoopMonitor.max / 1e6).toFixed(2))
        } : null,
        http: {
            active_requests: httpStats.activeRequests,
            peak_active_requests: httpStats.peakActiveRequests,
            total_requests: httpStats.totalRequests,
            avg_duration_ms: httpStats.totalRequests > 0
                ? Number((httpStats.totalDurationMs / httpStats.totalRequests).toFixed(2))
                : 0,
            max_duration_ms: Number(httpStats.maxDurationMs.toFixed(2)),
            error_responses_5xx: httpStats.errorResponses5xx,
            shed_requests_503: httpStats.shedRequests503
        },
        slowest_routes: slowestRoutes,
        outbound: {
            upstream: {
                ...outboundStats.upstream,
                avg_duration_ms: outboundStats.upstream.requests > 0
                    ? Number((outboundStats.upstream.totalDurationMs / outboundStats.upstream.requests).toFixed(2))
                    : 0,
                max_duration_ms: Number(outboundStats.upstream.maxDurationMs.toFixed(2))
            },
            shopify: {
                ...outboundStats.shopify,
                avg_duration_ms: outboundStats.shopify.requests > 0
                    ? Number((outboundStats.shopify.totalDurationMs / outboundStats.shopify.requests).toFixed(2))
                    : 0,
                max_duration_ms: Number(outboundStats.shopify.maxDurationMs.toFixed(2))
            }
        },
        caches
    };
}

function stopMonitor() {
    if (eventLoopMonitor) {
        try {
            eventLoopMonitor.disable();
        } catch {
            // Ignore shutdown edge cases
        }
    }
}

function getActiveRequests() {
    return httpStats.activeRequests;
}

module.exports = {
    beginHttpRequest,
    endHttpRequest,
    getActiveRequests,
    recordShedRequest,
    recordCacheHit,
    recordCacheMiss,
    recordOutboundMetric,
    updateUpstreamConcurrency,
    getDiagnosticsSnapshot,
    stopMonitor
};

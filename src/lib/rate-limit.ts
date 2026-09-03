// $0 rate limiter — in-memory per-isolate sliding window.
// No KV/R2/D1. Protects the Free Tier (100k req/day) from abuse.
// Cloudflare also provides DDoS protection at the edge; this is app-level.

import type { Context, Next } from "hono";

export interface RateLimitOptions {
  /** Max requests per window per IP (default 60). */
  limit?: number;
  /** Window in seconds (default 60). */
  windowSec?: number;
  /** Per-route overrides: path prefix -> limit. */
  perRoute?: Record<string, number>;
  /** Message when limited. */
  message?: string;
}

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

// Cleanup every 2 mins to avoid unbounded growth (max ~ windowSec * unique IPs).
let lastSweep = Date.now();
function sweep(now: number) {
  if (now - lastSweep < 120_000) return;
  lastSweep = now;
  for (const [k, v] of buckets) {
    if (now >= v.resetAt) buckets.delete(k);
  }
  // Hard cap — if still huge, drop oldest half (abuse case).
  if (buckets.size > 5000) {
    let i = 0;
    for (const k of buckets.keys()) {
      if (i++ >= 2500) break;
      buckets.delete(k);
    }
  }
}

function getIp(c: Context): string {
  return (
    c.req.header("cf-connecting-ip") ??
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
    c.req.header("x-real-ip") ??
    "unknown"
  );
}

function getLimitForPath(path: string, opts: Required<Pick<RateLimitOptions, "limit" | "perRoute">> & { windowSec: number }): number {
  for (const [prefix, lim] of Object.entries(opts.perRoute)) {
    if (path.startsWith(prefix)) return lim;
  }
  return opts.limit;
}

export function rateLimit(options: RateLimitOptions = {}) {
  const limit = options.limit ?? 60;
  const windowSec = options.windowSec ?? 60;
  const perRoute = options.perRoute ?? {};
  const message = options.message ?? "rate_limited";

  return async (c: Context, next: Next) => {
    const now = Date.now();
    sweep(now);

    const ip = getIp(c);
    // Don't rate-limit localhost/health checks excessively
    const path = new URL(c.req.url).pathname;
    if (path === "/health" || path === "/") {
      await next();
      return;
    }

    const routeLimit = getLimitForPath(path, { limit, perRoute, windowSec });
    const key = `${ip}:${path.split("/").slice(0, 3).join("/")}`; // e.g. "1.2.3.4:/v1/og"
    const fallbackKey = `${ip}:global`;

    // Check route-specific bucket first, then global as a second wall.
    for (const k of [key, fallbackKey]) {
      const lim = k === fallbackKey ? limit : routeLimit;
      let b = buckets.get(k);
      if (!b || now >= b.resetAt) {
        b = { count: 0, resetAt: now + windowSec * 1000 };
        buckets.set(k, b);
      }
      b.count++;
      if (b.count > lim) {
        const retryAfter = Math.ceil((b.resetAt - now) / 1000);
        return c.json(
          {
            error: message,
            message: `Too many requests. Limit ${lim} per ${windowSec}s for ${k === fallbackKey ? "IP" : path}. Retry after ${retryAfter}s.`,
            retryAfter,
            limit: lim,
            windowSec,
          },
          429,
          {
            "Retry-After": String(retryAfter),
            "X-RateLimit-Limit": String(lim),
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(Math.ceil(b.resetAt / 1000)),
          },
        );
      }
    }

    await next();

    // Add rate-limit headers to successful responses
    const b = buckets.get(key);
    if (b) {
      const routeLim = getLimitForPath(path, { limit, perRoute, windowSec });
      c.header("X-RateLimit-Limit", String(routeLim));
      c.header("X-RateLimit-Remaining", String(Math.max(0, routeLim - b.count)));
      c.header("X-RateLimit-Reset", String(Math.ceil(b.resetAt / 1000)));
    }
  };
}

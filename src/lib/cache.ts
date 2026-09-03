// Cache helper built on the Cloudflare Cache API (free, edge-native).
// Uses the global `caches.default` namespace — no env binding required.

import type { Env } from "../types.js";

export interface CacheOptions {
  /** Cache key name. Will be namespaced with `name`. */
  key: string;
  /** Time-to-live in seconds. */
  ttl: number;
  /** Cache-Control header. Overrides TTL behavior. */
  cacheControl?: string;
  /** Extra response headers to merge. */
  headers?: Record<string, string>;
  /** Whether to allow stale-while-revalidate (default true). */
  swr?: boolean;
}

const VERSION = "v1";

export function buildCacheKey(name: string, key: string): Request {
  const url = `https://cache.local/${VERSION}/${name}?key=${encodeURIComponent(key)}`;
  return new Request(url, { method: "GET" });
}

/**
 * Wraps a handler with a cache lookup + populate step using the
 * Cloudflare Cache API (caches.default global). Requires c.executionCtx.
 */
export async function withCache(
  c: { executionCtx: { waitUntil: (p: Promise<unknown>) => void } },
  name: string,
  opts: CacheOptions,
  build: () => Promise<Response>,
): Promise<Response> {
  const cache = caches.default;
  const req = buildCacheKey(name, opts.key);
  const hit = await cache.match(req);
  if (hit) {
    const res = new Response(hit.body, hit);
    res.headers.set("x-cache", "HIT");
    return res;
  }
  const fresh = await build();
  // Only cache successful responses by default.
  if (fresh.ok) {
    const toCache = fresh.clone();
    const cacheControl =
      opts.cacheControl ??
      (opts.swr !== false
        ? `public, max-age=${opts.ttl}, stale-while-revalidate=${opts.ttl * 6}`
        : `public, max-age=${opts.ttl}`);
    toCache.headers.set("cache-control", cacheControl);
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        toCache.headers.set(k, v);
      }
    }
    c.executionCtx.waitUntil(cache.put(req, toCache));
  }
  fresh.headers.set("x-cache", "MISS");
  return fresh;
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function err(message: string, status = 400, extra: Record<string, unknown> = {}): Response {
  return json({ error: message, ...extra }, { status });
}

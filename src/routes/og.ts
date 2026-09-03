// OpenGraph / URL metadata extractor.
// Fetches a URL, parses the HTML for og:*, twitter:*, <title>, favicon,
// canonical, and site_name. Cached at the edge for 24h.

import { Hono } from "hono";
import type { Env } from "../types.js";
import { withCache, json, err } from "../lib/cache.js";
import { withCors } from "../lib/cors.js";

export interface OgData {
  title: string | null;
  description: string | null;
  image: string | null;
  favicon: string | null;
  site_name: string | null;
  canonical: string | null;
  type: string | null;
  url: string | null;
}

interface MetaEntry {
  key: string;
  value: string;
}

// Match <meta ...>, capturing name/property + content.
const META_RE = /<meta\b[^>]*>/gi;
// Match <link ...>, capturing rel + href.
const LINK_RE = /<link\b[^>]*>/gi;
// Match <title>...</title>.
const TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;

function attr(tag: string, name: string): string | null {
  // Allow quoted or single-quoted values, or unquoted up to whitespace.
  const re = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = tag.match(re);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3] ?? "").trim() || null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)));
}

function collectMeta(html: string): MetaEntry[] {
  const out: MetaEntry[] = [];
  const matches = html.match(META_RE);
  if (!matches) return out;
  for (const tag of matches) {
    const key =
      attr(tag, "property") ?? attr(tag, "name") ?? attr(tag, "itemprop");
    const value = attr(tag, "content");
    if (key && value !== null) out.push({ key: key.toLowerCase(), value });
  }
  return out;
}

function pickMeta(meta: MetaEntry[], names: string[]): string | null {
  const set = new Set(names.map((n) => n.toLowerCase()));
  for (const m of meta) {
    if (set.has(m.key)) return decodeEntities(m.value);
  }
  return null;
}

function pickLink(html: string, rels: string[]): string | null {
  const want = new Set(rels.map((r) => r.toLowerCase()));
  const links = html.match(LINK_RE);
  if (!links) return null;
  for (const tag of links) {
    const rel = attr(tag, "rel");
    if (!rel) continue;
    // rel can be space-separated (e.g. "icon shortcut").
    const tokens = rel.toLowerCase().split(/\s+/);
    if (!tokens.some((t) => want.has(t))) continue;
    const href = attr(tag, "href");
    if (href) return href.trim();
  }
  return null;
}

function resolveUrl(href: string, base: string): string | null {
  try {
    return new URL(href, base).toString();
  } catch {
    return null;
  }
}

function parseHtml(html: string, inputUrl: string): OgData {
  const meta = collectMeta(html);

  const titleRaw = (() => {
    const t = html.match(TITLE_RE);
    return t ? decodeEntities(t[1].trim()) : null;
  })();

  const faviconHref = pickLink(html, ["icon", "shortcut icon", "apple-touch-icon"]);
  const defaultFavicon = resolveUrl("/favicon.ico", inputUrl);
  const favicon =
    faviconHref !== null
      ? resolveUrl(faviconHref, inputUrl) ?? defaultFavicon
      : defaultFavicon;

  const canonicalHref = pickLink(html, ["canonical"]);
  const canonical = canonicalHref ? resolveUrl(canonicalHref, inputUrl) : null;

  return {
    title:
      pickMeta(meta, ["og:title", "twitter:title"]) ??
      titleRaw,
    description: pickMeta(meta, [
      "description",
      "og:description",
      "twitter:description",
    ]),
    image: pickMeta(meta, ["og:image", "twitter:image", "twitter:image:src"]),
    favicon,
    site_name: pickMeta(meta, ["og:site_name"]),
    canonical,
    type: pickMeta(meta, ["og:type"]),
    url: pickMeta(meta, ["og:url"]) ?? canonical ?? inputUrl,
  };
}

export const ogRoute = new Hono<{ Bindings: Env }>();

ogRoute.get("/", async (c) => {
  const raw = c.req.query("url");
  if (!raw) {
    return withCors(json({ error: "missing_url" }, { status: 400 }));
  }

  let inputUrl: string;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return withCors(json({ error: "invalid_url" }, { status: 400 }));
    }
    inputUrl = u.toString();
  } catch {
    return withCors(json({ error: "invalid_url" }, { status: 400 }));
  }

  return withCors(
    await withCache(
      c,
      "og",
      { key: inputUrl, ttl: 86400 },
      async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        try {
          const res = await fetch(inputUrl, {
            redirect: "follow",
            signal: controller.signal,
            headers: {
              "user-agent":
                "Mozilla/5.0 (compatible; high-utility-api-og/1.0; +https://github.com)",
              accept: "text/html,application/xhtml+xml",
            },
          });

          if (!res.ok) {
            return err("fetch_failed", 502, { status: res.status });
          }

          const ct = res.headers.get("content-type") ?? "";
          if (ct && !/text\/html|application\/xhtml/i.test(ct)) {
            return err("not_html", 415, { content_type: ct });
          }

          const html = await res.text();
          const data = parseHtml(html, inputUrl);
          return json({ ok: true, source: inputUrl, data });
        } catch (e) {
          const aborted = (e as { name?: string })?.name === "AbortError";
          return err(aborted ? "timeout" : "fetch_failed", aborted ? 504 : 502, {
            message: String((e as Error)?.message ?? e),
          });
        } finally {
          clearTimeout(timer);
        }
      },
    ),
  );
});

export default ogRoute;
// OpenGraph / URL metadata extractor.
// Fetches a URL, strips script/style noise, parses og:*, twitter:*, json-ld,
// <title>, meta description, favicon, canonical, and site_name. Favors
// real preview data: picks the largest hero image, resolves relative URLs,
// and derives fallbacks from JSON-LD / HTML when og: tags are missing.

import { Hono } from "hono";
import type { Env } from "../types.js";
import { json, err } from "../lib/cache.js";
import { withCors } from "../lib/cors.js";
import { stealthFetch } from "../lib/stealth.js";

export interface OgImage {
  url: string;
  width?: number;
  height?: number;
  alt?: string;
}

export interface OgData {
  title: string | null;
  description: string | null;
  image: string | null; // best/hero image (absolute URL)
  images: OgImage[]; // all candidate images, best first
  favicon: string | null;
  site_name: string | null;
  canonical: string | null;
  type: string | null;
  url: string | null;
  locale: string | null;
  video: string | null;
  audio: string | null;
  // Derived / fallback metadata
  author: string | null;
  keywords: string | null;
  datePublished: string | null;
  dateModified: string | null;
  ogPresent: boolean; // whether any og:* tags were found
}

interface MetaEntry {
  key: string;
  value: string;
}

// Strip <script>, <style>, <noscript>, <svg>, comments before parsing so that
// json-ld-in-script content doesn't leak and noise tags don't confuse links.
const NOISE_RE =
  /<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1\s*>|<\\?[a-z][^>]*\s(?:onerror|onload)=["'][^"']*["']/gi;
const COMMENT_RE = /<!--[\s\S]*?-->/g;

function stripNoise(html: string): string {
  return html.replace(NOISE_RE, "").replace(COMMENT_RE, "");
}

function attr(tag: string, name: string): string | null {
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
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);/g, (_, n) => {
      try {
        return String.fromCodePoint(parseInt(n, 10));
      } catch {
        return "";
      }
    });
}

// Collapse whitespace so title/description are single clean lines.
function clean(s: string): string {
  return decodeEntities(s).replace(/\s+/g, " ").trim();
}

function collectMeta(html: string): MetaEntry[] {
  const out: MetaEntry[] = [];
  const matches = html.match(/<meta\b[^>]*>/gi);
  if (!matches) return out;
  for (const tag of matches) {
    const key = attr(tag, "property") ?? attr(tag, "name") ?? attr(tag, "itemprop");
    const value = attr(tag, "content");
    if (key && value !== null) out.push({ key: key.toLowerCase(), value });
  }
  return out;
}

function pickMeta(meta: MetaEntry[], names: string[]): string | null {
  const set = new Set(names.map((n) => n.toLowerCase()));
  for (const m of meta) {
    if (set.has(m.key) && m.value.trim()) return clean(m.value);
  }
  return null;
}

function pickAllMeta(meta: MetaEntry[], names: string[]): string[] {
  const set = new Set(names.map((n) => n.toLowerCase()));
  return meta.filter((m) => set.has(m.key) && m.value.trim()).map((m) => m.value.trim());
}

function pickLinkHref(html: string, rels: string[]): string | null {
  const want = new Set(rels.map((r) => r.toLowerCase()));
  const links = html.match(/<link\b[^>]*>/gi);
  if (!links) return null;
  for (const tag of links) {
    const rel = attr(tag, "rel");
    if (!rel) continue;
    const tokens = rel.toLowerCase().split(/\s+/);
    if (tokens.some((t) => want.has(t))) {
      const href = attr(tag, "href");
      if (href) return href.trim();
    }
  }
  return null;
}

function resolveUrl(href: string, base: string): string | null {
  if (!href) return null;
  try {
    // URLs in meta content are often HTML-entity-encoded (&amp;, &quot;, ...)
    const decoded = decodeEntities(href).replace(/\s+/g, "%20").trim();
    return new URL(decoded, base).toString();
  } catch {
    return null;
  }
}

// --- JSON-LD extraction -----------------------------------------------------

interface JSONLD {
  headLine?: string;
  name?: string;
  headline?: string;
  title?: string;
  description?: string;
  image?: string | string[] | { url?: string } | { url?: string }[];
  datePublished?: string;
  dateModified?: string;
  author?: string | { name?: string } | Array<string | { name?: string }>;
  keywords?: string;
  publisher?: { name?: string };
  "@type"?: string | string[];
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function imageToString(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as { url?: unknown };
    if (typeof o.url === "string") return o.url;
  }
  return null;
}

function collectJSONLD(html: string): JSONLD[] {
  const out: JSONLD[] = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1].trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of arr) {
        if (item && typeof item === "object" && !Array.isArray(item)) out.push(item as JSONLD);
      }
    } catch {
      // tolerate malformed json-ld
    }
  }
  return out;
}

function firstJSONLD(cl: JSONLD[], pick: (d: JSONLD) => string | null | undefined): string | null {
  for (const d of cl) {
    const v = pick(d);
    if (v) return v;
  }
  return null;
}

// Return the first json-ld image string (prefer the largest array entry later).
function jsonldImages(cl: JSONLD[]): string[] {
  const imgs: string[] = [];
  for (const d of cl) {
    const img = d.image;
    if (!img) continue;
    const arr = Array.isArray(img) ? img : [img];
    for (const i of arr) {
      const s = imageToString(i);
      if (s) imgs.push(s);
    }
  }
  return imgs;
}

// --- Main parse -------------------------------------------------------------

function ogTypeFrom(meta: MetaEntry[], cl: JSONLD[]): string | null {
  return pickMeta(meta, ["og:type"]) ?? firstJSONLD(cl, (d) => asString(d["@type"]));
}

function authorToString(v: unknown): string | null {
  if (typeof v === "string") return v.trim() || null;
  if (Array.isArray(v)) {
    for (const item of v) {
      const s = authorToString(item);
      if (s) return s;
    }
    return null;
  }
  if (v && typeof v === "object") {
    const o = v as { name?: unknown };
    if (typeof o.name === "string" && o.name.trim()) return o.name.trim();
  }
  return null;
}

function parseHtml(html: string, inputUrl: string): OgData {
  const cleaned = stripNoise(html);
  const meta = collectMeta(cleaned);
  const cl = collectJSONLD(cleaned);

  const titleRaw = (() => {
    const t = cleaned.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    return t ? clean(t[1]) : null;
  })();

  const ogPresent =
    meta.some((m) => m.key.startsWith("og:")) || meta.some((m) => m.key.startsWith("twitter:"));

  // --- Image selection ---
  const ogImagesRaw: string[] = pickAllMeta(meta, ["og:image", "og:image:url", "twitter:image", "twitter:image:src"]);

  // Associate og:image:width / :height / :alt with their og:image by order.
  // The n-th image's width is the first og:image:width after the n-th og:image.
  const widths: string[] = [];
  const heights: string[] = [];
  const alts: string[] = [];
  {
    let imgNum = 0;
    for (const m of meta) {
      if (/^og:image(?::url)?$/.test(m.key) || /^twitter:image(?::src)?$/.test(m.key)) {
        imgNum = widths.push("", "", "");
        continue;
      }
      const wm = m.key.match(/^og:image(?::url)?(?::(\d+))?:width$/);
      const hm = m.key.match(/^og:image(?::url)?(?::(\d+))?:height$/);
      const am = m.key.match(/^og:image(?::url)?(?::(\d+))?:alt$/);
      const target = (idxStr?: string) => (idxStr ? Number(idxStr) - 1 : imgNum - 1);
      if (wm) {
        const i = target(wm[1]);
        if (i >= 0) widths[i] = m.value;
      }
      if (hm) {
        const i = target(hm[1]);
        if (i >= 0) heights[i] = m.value;
      }
      if (am) {
        const i = target(am[1]);
        if (i >= 0) alts[i] = m.value;
      }
    }
  }

  // Build a candidate list from og:images, deduping by URL and adding
  // width/height/alt if present.
  const candidates: OgImage[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < ogImagesRaw.length; i++) {
    const raw = ogImagesRaw[i];
    const abs = resolveUrl(raw, inputUrl);
    if (!abs || seen.has(abs)) continue;
    seen.add(abs);
    const cand: OgImage = { url: abs };
    const wN = widths[i] ? Number(widths[i]) : NaN;
    const hN = heights[i] ? Number(heights[i]) : NaN;
    if (Number.isFinite(wN) && wN > 0) cand.width = wN;
    if (Number.isFinite(hN) && hN > 0) cand.height = hN;
    if (alts[i]) cand.alt = alts[i];
    candidates.push(cand);
  }

  // Add JSON-LD images as lower-priority candidates.
  for (const raw of jsonldImages(cl)) {
    const abs = resolveUrl(raw, inputUrl);
    if (!abs || seen.has(abs)) continue;
    seen.add(abs);
    candidates.push({ url: abs });
  }

  // If no og/json-ld images, fall back to the first plausible <img> in the
  // cleaned page (skip tiny icon/avatar-class ones).
  if (candidates.length === 0) {
    const imgs = cleaned.match(/<img\b[^>]*>/gi);
    if (imgs) {
      for (const tag of imgs) {
        const src = attr(tag, "src") || attr(tag, "data-src") || attr(tag, "data-lazy-src");
        const alt = attr(tag, "alt");
        const cls = attr(tag, "class") ?? "";
        const w = attr(tag, "width");
        const h = attr(tag, "height");
        // Skip obvious placeholders/avatars/sprites.
        if (/avatar|logo|icon|spacer|pixel|placeholder|badge|emoji|tracking/i.test(cls + " " + (src ?? ""))) continue;
        const abs = resolveUrl(src ?? "", inputUrl);
        if (!abs || seen.has(abs)) continue;
        seen.add(abs);
        const cand: OgImage = { url: abs };
        const wN = w ? Number(w) : NaN;
        const hN = h ? Number(h) : NaN;
        if (Number.isFinite(wN) && wN > 0) cand.width = wN;
        if (Number.isFinite(hN) && hN > 0) cand.height = hN;
        if (alt) cand.alt = alt;
        candidates.push(cand);
      }
    }
  }

  // Rank: prefer images with a real width >= 200px (hero), then og:images in
  // order. Heuristic score: have-dimensions > larger > earlier.
  const scored = candidates.map((c, i) => {
    const w = c.width ?? 0;
    let score = 0;
    if (c.width && c.height) score += 1000; // explicit dims = og:image block
    else if (c.width) score += 500;
    score += Math.min(w, 1200); // favor larger within reason
    score -= i * 5; // stability tiebreak for order
    return { c, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0]?.c ?? null;
  const images = scored.map((s) => s.c);

  // --- Other fields ---
  const faviconHref = pickLinkHref(cleaned, ["icon", "shortcut icon", "apple-touch-icon"]);
  const favicon =
    faviconHref !== null ? resolveUrl(faviconHref, inputUrl) : resolveUrl("/favicon.ico", inputUrl);
  const canonicalHref = pickLinkHref(cleaned, ["canonical"]);

  const author =
    pickMeta(meta, ["author", "article:author", "twitter:creator", "og:author"]) ??
    firstJSONLD(cl, (d) => authorToString(d.author));

  const title =
    pickMeta(meta, ["og:title", "twitter:title"]) ??
    firstJSONLD(cl, (d) => d.headLine ?? d.name ?? d.headline ?? d.title) ??
    titleRaw;

  const description =
    pickMeta(meta, ["description", "og:description", "twitter:description"]) ??
    firstJSONLD(cl, (d) => d.description);

  const image = best ? best.url : null;

  const datePublished =
    pickMeta(meta, ["article:published_time", "og:article:published_time"]) ??
    firstJSONLD(cl, (d) => d.datePublished);

  const dateModified =
    pickMeta(meta, ["article:modified_time", "og:article:modified_time"]) ??
    firstJSONLD(cl, (d) => d.dateModified);

  return {
    title,
    description,
    image,
    images,
    favicon,
    site_name: pickMeta(meta, ["og:site_name"]),
    canonical: canonicalHref ? resolveUrl(canonicalHref, inputUrl) : null,
    type: ogTypeFrom(meta, cl),
    url: pickMeta(meta, ["og:url"]) ?? (canonicalHref ? resolveUrl(canonicalHref, inputUrl) : null) ?? inputUrl,
    locale: pickMeta(meta, ["og:locale", "og:locale:alternate"]),
    video: pickMeta(meta, ["og:video", "og:video:url", "twitter:player"]),
    audio: pickMeta(meta, ["og:audio", "og:audio:url"]),
    author,
    keywords: pickMeta(meta, ["keywords", "news_keywords"]) ?? firstJSONLD(cl, (d) => d.keywords),
    datePublished,
    dateModified,
    ogPresent,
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const { res, html, finalUrl } = await stealthFetch(inputUrl, controller.signal);

    if (!res.ok) {
      const host = (() => {
        try {
          return new URL(inputUrl).hostname;
        } catch {
          return "";
        }
      })();
      let hint: string | undefined;
      if (res.status === 429 || res.status === 403) {
        hint = "This site blocks automated crawling (429/403). Stealth fetch with real Chrome headers + cookies + Googlebot fallback still rejected.";
      } else if (res.status === 526) {
        hint = host.endsWith(".app.com")
          ? `Invalid host ${host}: you wrote .app.com but Vercel hosts are .app (e.g. https://${host.replace(".app.com", ".app")}).`
          : `TLS 526: invalid certificate for ${host}. Domain may not exist.`;
      } else if (res.status === 404) {
        hint = host.includes("vercel.app")
          ? `Vercel 404: deployment not found for ${host}. Check dashboard.`
          : `Origin 404 for ${inputUrl}.`;
      }
      return withCors(err("fetch_failed", 502, { status: res.status, hint, host }));
    }

    const ct = res.headers.get("content-type") ?? "";
    if (ct && !/text\/html|application\/xhtml/i.test(ct)) {
      return withCors(err("not_html", 415, { content_type: ct }));
    }

    const base = finalUrl || inputUrl;
    const data = parseHtml(html, base);
    return withCors(json({ ok: true, source: inputUrl, finalUrl, data, fetchedStatus: res.status, stealth: true }));
  } catch (e) {
    const aborted = (e as { name?: string })?.name === "AbortError";
    return withCors(err(aborted ? "timeout" : "fetch_failed", aborted ? 504 : 502, { message: String((e as Error)?.message ?? e) }));
  } finally {
    clearTimeout(timer);
  }
});

export default ogRoute;

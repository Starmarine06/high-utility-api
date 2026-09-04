// OpenGraph / URL metadata extractor.
// Fetches a URL, parses og:*, twitter:*, json-ld (<script type="application/ld+json">),
// <title>, meta description, favicon, canonical, site_name. Favors real preview
// data: picks the largest hero image, resolves relative URLs, decodes HTML
// entities, and derives fallbacks from JSON-LD / HTML when og: tags are missing.
//
// Extra output: product info (price/currency/availability/brand from
// og:product + JSON-LD Product), oEmbed (auto-discovered + fetched),
// and page/origin signals (status, finalUrl, redirects, content-type, bytes,
// response time, lang, theme-color, generator/CMS, robots, reading time,
// is_pdf/image/video/audio).
//
// Optional SVG preview card: ?card=generic|facebook|twitter.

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

export interface ProductInfo {
  price: number | null;
  currency: string | null;
  availability: string | null; // normalized: InStock, OutOfStock, PreOrder, ...
  condition: string | null; // New, Refurbished, Used, Damaged
  brand: string | null;
  sku: string | null;
  rating: number | null;
  reviewCount: number | null;
}

export interface RobotsInfo {
  noindex: boolean;
  nofollow: boolean;
}

export interface PageInfo {
  lang: string | null;
  themeColor: string | null;
  generator: string | null;
  cms: string | null; // normalized CMS name (WordPress, Hugo, ...) or null
  robots: RobotsInfo | null;
  readingTime: number | null; // minutes, ~220 wpm
  contentType: string | null;
  bytes: number | null;
  isPdf: boolean;
  isImage: boolean;
  isVideo: boolean;
  isAudio: boolean;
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
  ogPresent: boolean; // whether any og:/twitter: tags were found
  product: ProductInfo | null;
  oembed: Record<string, unknown> | null;
  page: PageInfo;
}

interface MetaEntry {
  key: string;
  value: string;
}

// Strip <script>, <style>, <noscript>, <svg>, comments before parsing so that
// noise tags don't confuse links/img extraction. (JSON-LD is extracted from
// the RAW html before this runs, so script content is still usable.)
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

interface JSONLDOffer {
  price?: string | number;
  priceCurrency?: string;
  availability?: string;
  condition?: string;
  url?: string;
}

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
  offers?: JSONLDOffer | JSONLDOffer[];
  brand?: string | { name?: string };
  sku?: string;
  aggregateRating?: { ratingValue?: string | number; reviewCount?: string | number };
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

// NOTE: must run on the RAW html — stripNoise() removes all <script> blocks,
// including these.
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

// Return all json-ld image strings.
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

function isType(d: JSONLD, type: string): boolean {
  const t = d["@type"];
  if (Array.isArray(t)) return t.map(String).includes(type);
  return String(t ?? "") === type;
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

function ogTypeFrom(meta: MetaEntry[], cl: JSONLD[]): string | null {
  return pickMeta(meta, ["og:type"]) ?? firstJSONLD(cl, (d) => asString(d["@type"]));
}

// --- Product extraction -----------------------------------------------------

function numOr(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const n = Number(v.replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function normAvailability(v: string): string {
  const last = (v.split(/[/:#]/).pop() ?? "").trim() || v;
  const low = last.toLowerCase();
  const map: Array<[RegExp, string]> = [
    [/instock|in stock|available/i, "InStock"],
    [/outofstock|sold.?out|oos/i, "OutOfStock"],
    [/preorder|pre.?order/i, "PreOrder"],
    [/backorder|back.?order/i, "BackOrder"],
    [/discontinued/i, "Discontinued"],
    [/instoreonly/i, "InStoreOnly"],
    [/limited/i, "LimitedAvailability"],
    [/onlineonly/i, "OnlineOnly"],
    [/reserved/i, "Reserved"],
  ];
  for (const [re, label] of map) if (re.test(low)) return label;
  return last;
}

function normCondition(v: string): string {
  const last = (v.split(/[/:#]/).pop() ?? "").trim() || v;
  const low = last.toLowerCase();
  const map: Array<[RegExp, string]> = [
    [/new/i, "New"],
    [/refurb/i, "Refurbished"],
    [/used/i, "Used"],
    [/damaged/i, "Damaged"],
  ];
  for (const [re, label] of map) if (re.test(low)) return label;
  return last;
}

function extractProduct(meta: MetaEntry[], cl: JSONLD[]): ProductInfo | null {
  const out: ProductInfo = {
    price: null,
    currency: null,
    availability: null,
    condition: null,
    brand: null,
    sku: null,
    rating: null,
    reviewCount: null,
  };

  // og:product / og:price meta first.
  const priceRaw = pickMeta(meta, ["product:price:amount", "product:price", "og:price:amount"]);
  if (priceRaw !== null) {
    const n = numOr(priceRaw);
    if (n !== null) out.price = n;
  }
  out.currency = pickMeta(meta, ["product:price:currency", "og:price:currency"]);
  out.availability = pickMeta(meta, ["product:availability"]);
  out.condition = pickMeta(meta, ["product:condition"]);
  out.brand = pickMeta(meta, ["product:brand", "product:brand:display_name"]);

  for (const d of cl) {
    if (!isType(d, "Product")) continue;
    if (out.brand === null && d.brand !== undefined) {
      out.brand = typeof d.brand === "string" ? d.brand.trim() || null : d.brand.name?.trim() ?? null;
    }
    if (out.sku === null) out.sku = asString(d.sku);
    const offers = d.offers;
    const arr = Array.isArray(offers) ? offers.filter(Boolean) : offers ? [offers] : [];
    for (const o of arr) {
      if (out.price === null && o.price !== undefined) out.price = numOr(o.price);
      if (out.currency === null && o.priceCurrency) out.currency = asString(o.priceCurrency);
      if (out.availability === null && o.availability) out.availability = normAvailability(String(o.availability));
      if (out.condition === null && o.condition) out.condition = normCondition(String(o.condition));
    }
    const r = d.aggregateRating;
    if (r) {
      if (out.rating === null) out.rating = numOr(r.ratingValue);
      if (out.reviewCount === null) out.reviewCount = numOr(r.reviewCount);
    }
  }

  const keys: (keyof ProductInfo)[] = ["price", "currency", "availability", "condition", "brand", "sku", "rating", "reviewCount"];
  for (const k of keys) if (out[k] !== null) return out;
  return null;
}

// --- Page signals -----------------------------------------------------------

const CMS_RULES: Array<[RegExp, string]> = [
  [/wordpress/i, "WordPress"],
  [/hugo/i, "Hugo"],
  [/ghost/i, "Ghost"],
  [/jekyll/i, "Jekyll"],
  [/wix/i, "Wix"],
  [/squarespace/i, "Squarespace"],
  [/blogger/i, "Blogger"],
  [/drupal/i, "Drupal"],
  [/joomla/i, "Joomla"],
  [/next\.js|nextjs/i, "Next.js"],
  [/gatsby/i, "Gatsby"],
  [/docusaurus/i, "Docusaurus"],
  [/astro/i, "Astro"],
  [/eleventy/i, "Eleventy"],
  [/vuepress/i, "VuePress"],
];

function detectCms(html: string, generator: string | null): string | null {
  if (generator) {
    for (const [re, name] of CMS_RULES) if (re.test(generator)) return name;
  }
  const low = html.toLowerCase();
  if (low.includes("wp-content") || low.includes("wp-json")) return "WordPress";
  if (low.includes("/_next/") || low.includes("__next_f")) return "Next.js";
  if (low.includes("gatsby-")) return "Gatsby";
  if (low.includes("docusaurus")) return "Docusaurus";
  return null;
}

function approxWords(cleaned: string): number {
  const txt = cleaned
    .replace(/<[^>]+>/g, " ")
    .replace(/[^\p{L}\p{N}']/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return txt ? txt.split(" ").length : 0;
}

function pageInfoFrom(
  html: string,
  meta: MetaEntry[],
  kind: PageKind,
  contentType: string | null,
  bytes: number | null,
): PageInfo {
  const langMatch = html.match(/<html\b[^>]*\blang=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const lang = langMatch ? langMatch[1] ?? langMatch[2] ?? langMatch[3] ?? null : null;
  const generator = pickMeta(meta, ["generator"]);
  const themeColor = pickMeta(meta, ["theme-color", "msapplication-TileColor"]);
  const robotsRaw = pickMeta(meta, ["robots", "googlebot", "bingbot"]);
  let robots: RobotsInfo | null = null;
  if (robotsRaw) {
    const low = robotsRaw.toLowerCase();
    const none = /\bnone\b/.test(low);
    robots = { noindex: none || /noindex/.test(low), nofollow: none || /nofollow/.test(low) };
  }
  const words = approxWords(html);
  return {
    lang: lang ? lang.trim() || null : null,
    themeColor: themeColor === null ? null : themeColor.trim(),
    generator,
    cms: detectCms(html, generator),
    robots,
    readingTime: words ? Math.max(1, Math.round(words / 220)) : null,
    contentType,
    bytes,
    isPdf: kind === "pdf",
    isImage: kind === "image",
    isVideo: kind === "video",
    isAudio: kind === "audio",
  };
}

// --- oEmbed ----------------------------------------------------------------

function pickOEmbed(html: string): string | null {
  const links = html.match(/<link\b[^>]*>/gi);
  if (!links) return null;
  let xmlFallback: string | null = null;
  for (const tag of links) {
    const rel = attr(tag, "rel");
    const type = attr(tag, "type");
    if (!rel || !type) continue;
    if (!rel.toLowerCase().split(/\s+/).includes("alternate")) continue;
    const t = type.toLowerCase();
    if (t.includes("json+oembed")) {
      const href = attr(tag, "href");
      if (href) return href.trim();
    }
    if (t.includes("xml+oembed") && !xmlFallback) {
      const href = attr(tag, "href");
      if (href) xmlFallback = href.trim();
    }
  }
  return xmlFallback;
}

async function fetchOEmbed(href: string, pageUrl: string, parentSignal: AbortSignal): Promise<Record<string, unknown> | null> {
  try {
    const u = new URL(href, pageUrl);
    if (!u.searchParams.has("url")) u.searchParams.set("url", pageUrl);
    if (!u.searchParams.has("format")) u.searchParams.set("format", "json");
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4000);
    const onAbort = () => ac.abort();
    if (parentSignal.aborted) return null;
    parentSignal.addEventListener("abort", onAbort);
    try {
      const r = await fetch(u.toString(), {
        signal: ac.signal,
        headers: { "user-agent": "Mozilla/5.0 (compatible; link-preview/1.0)", accept: "application/json" },
      });
      if (!r.ok) return null;
      const body = (await r.text()).trim();
      if (!body || body.length > 400_000) return null;
      return JSON.parse(body) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", onAbort);
    }
  } catch {
    return null;
  }
}

// --- Main parse -------------------------------------------------------------

function parseHtml(html: string, inputUrl: string): OgData {
  const cleaned = stripNoise(html);
  const meta = collectMeta(cleaned);
  // JSON-LD must be read from the RAW html (stripNoise removes <script>).
  const cl = collectJSONLD(html);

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
    product: extractProduct(meta, cl),
    oembed: null,
    page: pageInfoFrom(html, meta, "html", null, null),
  };
}

// --- Content-type classification -------------------------------------------

type PageKind = "html" | "pdf" | "image" | "video" | "audio";

function extKind(url: string): PageKind | null {
  const p = new URL(url).pathname.toLowerCase();
  if (/\.pdf$/.test(p)) return "pdf";
  if (/\.(png|jpe?g|gif|webp|avif|svg)$/.test(p)) return "image";
  if (/\.(mp4|webm|mov|m4v|mkv)$/.test(p)) return "video";
  if (/\.(mp3|wav|ogg|m4a|flac|aac)$/.test(p)) return "audio";
  return null;
}

function classifyMime(ct: string, url: string): PageKind | "other" {
  const t = (ct || "").split(";")[0].trim().toLowerCase();
  if (t === "text/html" || t === "application/xhtml+xml") return "html";
  if (t === "application/pdf") return "pdf";
  if (t.startsWith("image/")) return "image";
  if (t.startsWith("video/")) return "video";
  if (t.startsWith("audio/")) return "audio";
  try {
    const e = extKind(url);
    if (e) return e;
  } catch {
    // ignore bad URL
  }
  return "other";
}

function fileBaseName(url: string): string {
  try {
    const p = new URL(url).pathname;
    const seg = p.split("/").filter(Boolean).pop();
    if (seg) return decodeURIComponent(seg);
  } catch {
    // fall through
  }
  return url;
}

function viewablePreview(finalUrl: string, kind: PageKind, ct: string, bytes: number): OgData {
  const isImage = kind === "image";
  const name = fileBaseName(finalUrl);
  return {
    title: name,
    description: null,
    image: isImage ? finalUrl : null,
    images: isImage ? [{ url: finalUrl }] : [],
    favicon: null,
    site_name: null,
    canonical: null,
    type: kind,
    url: finalUrl,
    locale: null,
    video: kind === "video" ? finalUrl : null,
    audio: kind === "audio" ? finalUrl : null,
    author: null,
    keywords: null,
    datePublished: null,
    dateModified: null,
    ogPresent: false,
    product: null,
    oembed: null,
    page: {
      lang: null,
      themeColor: null,
      generator: null,
      cms: null,
      robots: null,
      readingTime: null,
      contentType: ct,
      bytes,
      isPdf: kind === "pdf",
      isImage,
      isVideo: kind === "video",
      isAudio: kind === "audio",
    },
  };
}

// --- SVG preview card --------------------------------------------------------

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Wrap text into <= maxLines of <= cols characters; ellipsize if truncated.
function wrapText(text: string, cols: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? cur + " " + w : w;
    if (cur && next.length > cols) {
      lines.push(cur);
      cur = w;
      if (lines.length >= maxLines) break;
    } else {
      cur = next;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  const original = words.join(" ");
  const have = lines.join(" ");
  if (have.length < original.length && lines.length) {
    lines[lines.length - 1] = lines[lines.length - 1].replace(/\s*\S*$/, "") + "…";
  }
  return lines;
}

function domainOf(u: string): string {
  try {
    return new URL(u).hostname;
  } catch {
    return u.replace(/^https?:\/\//, "").split(/[/?#]/)[0];
  }
}

function normalizeHex(s: string): string {
  return s.trim().replace(/^#/, "").toLowerCase();
}

function validHexColor(s: string | null | undefined): boolean {
  if (!s) return false;
  const v = s.trim();
  return /^#?[0-9a-f]{6}$/i.test(v);
}

// If a theme color is too dark to read on our dark card canvas, blend it
// toward white so the accent stays on-brand yet legible.
function accentColor(hex: string): string {
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (luma < 140) {
    const mix = (c: number) => Math.round(c + (255 - c) * 0.55).toString(16).padStart(2, "0");
    return `${mix(r)}${mix(g)}${mix(b)}`.toLowerCase();
  }
  return hex.toLowerCase();
}

// Render a 1200x630 social preview card as SVG (no paid browser needed).
function renderCard(d: OgData, pageUrl: string, _variant: string): string {
  const W = 1200;
  const H = 630;
  const domain = domainOf(pageUrl);
  const site = d.site_name?.trim() || domain;
  const title = d.title?.trim() || domain;
  const desc = d.description?.trim() ?? "";
  const theme: string | null = d.page?.themeColor ?? null;
  const accent = theme !== null && validHexColor(theme) ? "#" + accentColor(normalizeHex(theme)) : "#4f8cff";
  const image = d.image;

  const hero = image !== null;
  const label = site === domain ? esc(domain) : `${esc(site)} · ${esc(domain)}`;
  const titleLines = hero ? wrapText(title, 38, 3) : wrapText(title, 34, 4);
  let descLines = hero ? wrapText(desc, 64, 2) : wrapText(desc, 60, 3);
  const tStart = hero ? 478 : 282;
  const step = hero ? 56 : 60;
  const tBaselines = titleLines.map((_, i) => tStart + i * step);
  let dStart = tStart + titleLines.length * step - 6;
  const dStep = hero ? 34 : 38;
  while (descLines.length && dStart + (descLines.length - 1) * dStep > 606) descLines = descLines.slice(0, -1);
  const dBaselines = descLines.map((_, i) => dStart + i * dStep);

  const titleEls = tBaselines
    .map((y, i) => `<text x="60" y="${y}" font-size="${hero ? 50 : 54}" font-weight="700" fill="#f5f7fa">${esc(titleLines[i])}</text>`)
    .join("\n  ");
  const descEls = dBaselines
    .map((y, i) => `<text x="60" y="${y}" font-size="${hero ? 28 : 30}" fill="#b8c0cc">${esc(descLines[i])}</text>`)
    .join("\n  ");

  const heroEl = hero
    ? `<image href="${esc(image!)}" x="0" y="0" width="${W}" height="360" preserveAspectRatio="xMidYMid slice"/>`
    : "";
  const fadeEl = hero
    ? `<rect x="0" y="200" width="${W}" height="160" fill="url(#fade)"/>`
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#0e141b"/>
      <stop offset="1" stop-color="#1a2230"/>
    </linearGradient>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#0e141b" stop-opacity="0"/>
      <stop offset="1" stop-color="#0e141b" stop-opacity="0.92"/>
    </linearGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#bg)"/>
  ${heroEl}
  ${fadeEl}
  <text x="60" y="${hero ? 416 : 224}" font-size="24" font-weight="700" letter-spacing="1.5" fill="${accent}">${label}</text>
  <rect x="60" y="${hero ? 428 : 236}" width="48" height="4" rx="2" fill="${accent}"/>
  ${titleEls}
  ${descEls}
</svg>`;
}

// --- Route ------------------------------------------------------------------

export const ogRoute = new Hono<{ Bindings: Env }>();

ogRoute.get("/", async (c) => {
  const raw = c.req.query("url");
  const card = (c.req.query("card") ?? "").trim().toLowerCase();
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
  const timer = setTimeout(() => controller.abort(), 15000);
  const t0 = Date.now();
  try {
    const { res, html, finalUrl, redirects } = await stealthFetch(inputUrl, controller.signal);
    const responseTimeMs = Date.now() - t0;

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
    const bytes = new TextEncoder().encode(html).length;
    const final = finalUrl || inputUrl;
    const kind = classifyMime(ct, final);

    if (kind === "other") {
      return withCors(err("not_html", 415, { content_type: ct, finalUrl: final, status: res.status }));
    }

    // Non-HTML but viewable (pdf / image / video / audio): return a minimal
    // preview instead of a hard error.
    if (kind !== "html") {
      const data = viewablePreview(final, kind, ct, bytes);
      if (card) {
        return withCors(new Response(renderCard(data, final, card), { headers: { "content-type": "image/svg+xml; charset=utf-8" } }));
      }
      return withCors(json({ ok: true, source: inputUrl, finalUrl: final, fetchedStatus: res.status, redirects, responseTimeMs, stealth: true, data }));
    }

    const data = parseHtml(html, final);
    data.page = { ...data.page, contentType: ct, bytes };

    if (card) {
      return withCors(new Response(renderCard(data, final, card), { headers: { "content-type": "image/svg+xml; charset=utf-8" } }));
    }

    // oEmbed: only for the JSON response (card doesn't need it), 4s budget.
    const oembedHref = pickOEmbed(html);
    if (oembedHref) {
      data.oembed = await fetchOEmbed(oembedHref, final, controller.signal);
    }

    return withCors(json({ ok: true, source: inputUrl, finalUrl: final, fetchedStatus: res.status, redirects, responseTimeMs, stealth: true, data }));
  } catch (e) {
    const aborted = (e as { name?: string })?.name === "AbortError";
    return withCors(err(aborted ? "timeout" : "fetch_failed", aborted ? 504 : 502, { message: String((e as Error)?.message ?? e) }));
  } finally {
    clearTimeout(timer);
  }
});

export default ogRoute;
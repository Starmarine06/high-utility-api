// Dynamic SVG badge generator — shields.io parity.
// $0 cost: pure string templating, no deps. Cached at the edge for 1y.

import { Hono } from "hono";
import type { Env } from "../types.js";
import { withCache, json } from "../lib/cache.js";
import { withCors } from "../lib/cors.js";

// ---------- Color resolution (shields.io palette) ----------
// https://github.com/badges/shields/blob/master/badge-maker/lib/color.js
const NAMED: Record<string, string> = {
  brightgreen: "#4c1", // #44cc11 shorthand
  green: "#97ca00",
  yellowgreen: "#a4a61d",
  yellow: "#dfb317",
  orange: "#fe7d37",
  red: "#e05d44",
  blue: "#007ec6",
  lightgrey: "#9f9f9f",
  lightgray: "#9f9f9f",
  grey: "#9f9f9f",
  gray: "#9f9f9f",
  critical: "#e05d44",
  important: "#fe7d37",
  success: "#4c1",
  informational: "#007ec6",
  informative: "#007ec6",
  inactive: "#9f9f9f",
};

const STATUS_DEFAULTS: Record<string, string> = {
  passing: NAMED.brightgreen,
  success: NAMED.brightgreen,
  passingtests: NAMED.brightgreen,
  ok: NAMED.brightgreen,
  passingtest: NAMED.brightgreen,
  failing: NAMED.red,
  failed: NAMED.red,
  failure: NAMED.red,
  error: NAMED.red,
  critical: NAMED.red,
  pending: NAMED.yellow,
  unknown: NAMED.lightgrey,
  n_a: NAMED.lightgrey,
  "n/a": NAMED.lightgrey,
  none: NAMED.lightgrey,
  inactive: NAMED.lightgrey,
};

function normalizeHex(input: string): string | null {
  let s = input.trim().toLowerCase();
  if (!s) return null;
  if (NAMED[s]) return NAMED[s];
  // allow with or without #
  if (/^#?([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s)) {
    if (!s.startsWith("#")) s = "#" + s;
    return s;
  }
  // css names (shields supports a small set via css-color)
  if (/^(red|green|blue|yellow|orange|grey|gray|lightgrey|lightgray|brightgreen|yellowgreen)$/i.test(s)) {
    return NAMED[s.toLowerCase()] ?? null;
  }
  return null;
}

function resolveColor(raw: string | undefined, status: string): string {
  if (!raw || raw === "auto" || raw === "default") {
    const k = status.toLowerCase();
    return STATUS_DEFAULTS[k] ?? NAMED.lightgrey;
  }
  const n = normalizeHex(raw);
  if (n) return n;
  // unknown string -> treat as status default, shields falls back to lightgrey
  return STATUS_DEFAULTS[status.toLowerCase()] ?? NAMED.lightgrey;
}

function resolveLabelColor(raw: string | undefined): string | null {
  if (!raw) return null;
  return normalizeHex(raw);
}

// ---------- Verdana 11px width table (shields.io approximation) ----------
// Tuned to match badge-maker's anafanafo measurement. Workers have no canvas.
const W: Record<string, number> = {
  " ": 3.5, "!": 4.2, '"': 5, "#": 9, $: 7, "%": 10, "&": 8, "'": 3.5, "(": 4.5, ")": 4.5,
  "*": 6, "+": 7, ",": 4, "-": 5, ".": 4, "/": 5,
  "0": 7, "1": 7, "2": 7, "3": 7, "4": 7, "5": 7, "6": 7, "7": 7, "8": 7, "9": 7,
  ":": 4, ";": 4, "<": 7, "=": 7, ">": 7, "?": 6, "@": 11,
  A: 8, B: 8, C: 8, D: 9, E: 7, F: 7, G: 9, H: 9, I: 4.5, J: 5.5, K: 8, L: 7, M: 11, N: 9, O: 9, P: 8, Q: 9, R: 8, S: 7, T: 7, U: 9, V: 8, W: 11, X: 8, Y: 7, Z: 7,
  "[": 4.5, "\\": 5, "]": 4.5, "^": 7, _: 7, "`": 5,
  a: 7, b: 7, c: 6, d: 7, e: 7, f: 4.5, g: 7, h: 7, i: 4.5, j: 4.5, k: 7, l: 4.5, m: 11, n: 7, o: 7, p: 7, q: 7, r: 5, s: 6, t: 5, u: 7, v: 7, w: 10, x: 7, y: 7, z: 6,
  "{": 5, "|": 4.5, "}": 5, "~": 7,
};

function measure(text: string, isBold: boolean): number {
  let w = 0;
  for (const ch of text) w += W[ch] ?? 7;
  // shields adds ~1px letter-spacing + bold adds ~0.5px per char
  const base = w + Math.max(0, text.length - 1) * 0.2;
  return Math.ceil(base + (isBold ? text.length * 0.4 : 0));
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

// ---------- SVG generation ----------
export interface BadgeOptions {
  label: string;
  status: string;
  color: string;
  style: string;
  logo?: string;
  logoColor?: string;
  labelColor?: string;
  logoWidth?: number;
}

const STYLES = new Set(["flat", "flat-square", "plastic", "for-the-badge", "social"]);

export function buildSvg(opts: BadgeOptions): string {
  const style = STYLES.has(opts.style) ? opts.style : "flat";
  const isBig = style === "for-the-badge";
  const isBold = style === "plastic" || isBig;
  const fontSize = isBig ? 14 : 11;
  const height = isBig ? 28 : 20;
  // shields: for-the-badge uppercases both sides; others preserve case
  const labelText = isBig ? (opts.label || "").toUpperCase() : (opts.label || "");
  const statusText = isBig ? (opts.status || "").toUpperCase() : (opts.status || "");

  const labelW = measure(labelText, isBold);
  const statusW = measure(statusText, isBold);

  const logoW = opts.logo ? (opts.logoWidth ?? 14) : 0;
  const logoPad = logoW ? 3 : 0;
  // shields paddings: 6px outer + 4px inner per side
  const leftW = labelW + 10 + logoW + logoPad;
  const rightW = statusW + 10;
  const totalW = leftW + rightW;

  const statusColor = resolveColor(opts.color, opts.status);
  const labelBgRaw = resolveLabelColor(opts.labelColor);
  const labelBg = labelBgRaw ?? (style === "social" ? "#555" : "#555");
  const leftFill = style === "social" ? "#f7f7f7" : labelBg;
  const rightFill = statusColor;

  // Text positions (centered in each half)
  const labelX = logoW ? 6 + logoW + logoPad + labelW / 2 : 6 + labelW / 2 + 1;
  const statusX = leftW + 5 + statusW / 2 + 1;
  const textY = isBig ? 19 : 14; // baseline tuned to Verdana
  const shadowY = textY + 0.5;

  const fontWeight = isBold ? "bold" : "normal";
  const rx = style === "flat-square" || isBig ? 0 : 3;

  // Shadows only for flat/plastic (shields does text-shadow)
  const hasShadow = style === "flat" || style === "plastic";
  const gradient = style === "plastic"
    ? `<linearGradient id="g" x2="0" y2="100%"><stop offset="0" stop-color="#fff" stop-opacity=".7"/><stop offset=".1" stop-color="#fff" stop-opacity=".15"/><stop offset=".9" stop-color="#000" stop-opacity=".15"/><stop offset="1" stop-color="#000" stop-opacity=".4"/></linearGradient>`
    : "";

  // Correct rounded corners: clip inner seam so only outer corners are rounded (shields behavior)
  const useClip = rx > 0;
  const clipId = `r${Math.abs(hashStr(`${opts.label}|${opts.status}|${style}|${totalW}`)).toString(36)}`;

  // Logo: supports data: / https: URLs as-is, or simple-icons slug (e.g. logo=github)
  function resolveLogoHref(raw: string, logoColor: string | undefined): string {
    if (/^(data:|https?:\/\/)/i.test(raw)) return raw;
    // simple-icons slug: shields uses https://cdn.simpleicons.org/<slug>/<color>
    const slug = raw.toLowerCase().replace(/[^a-z0-9+.-]/g, "");
    if (!slug) return raw;
    const color = logoColor ? logoColor.replace(/^#/, "") : "white";
    // simpleicons CDN expects hex without #; fallback to white for named colors
    const hex = /^[0-9a-f]{3,8}$/i.test(color) ? color : "white";
    return `https://cdn.simpleicons.org/${encodeURIComponent(slug)}/${encodeURIComponent(hex)}`;
  }

  let logoSvg = "";
  if (opts.logo) {
    const h = isBig ? 16 : 14;
    const y = (height - h) / 2;
    const x = 5;
    const href = escapeXml(resolveLogoHref(opts.logo, opts.logoColor));
    logoSvg = `<image x="${x}" y="${y}" width="${h}" height="${h}" href="${href}" xlink:href="${href}" preserveAspectRatio="xMidYMid meet"/>`;
  }

  const leftTextColor = style === "social" ? "#333" : "#fff";
  const rightTextColor = style === "social" ? "#fff" : "#fff";
  // social right side always white on statusColor; left side dark on light bg
  const leftShadow = hasShadow && (style as string) !== "social" ? `<text x="${labelX}" y="${shadowY}" fill="#010101" fill-opacity=".3" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="${fontSize}" font-weight="${fontWeight}" text-anchor="middle">${escapeXml(labelText)}</text>` : "";
  const rightShadow = hasShadow ? `<text x="${statusX}" y="${shadowY}" fill="#010101" fill-opacity=".3" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="${fontSize}" font-weight="${fontWeight}" text-anchor="middle">${escapeXml(statusText)}</text>` : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${totalW}" height="${height}" role="img" aria-label="${escapeXml(labelText)}: ${escapeXml(statusText)}">
<title>${escapeXml(labelText)}: ${escapeXml(statusText)}</title>
<defs>${gradient}${useClip ? `<clipPath id="${clipId}"><rect width="${totalW}" height="${height}" rx="${rx}"/></clipPath>` : ""}</defs>
<g ${useClip ? `clip-path="url(#${clipId})"` : ""}>
  <rect width="${leftW}" height="${height}" fill="${leftFill}"/>
  <rect x="${leftW}" width="${rightW}" height="${height}" fill="${rightFill}"/>
  ${style === "plastic" ? `<rect width="${totalW}" height="${height}" fill="url(#g)" rx="${rx}"/>` : ""}
</g>
${logoSvg}
<g font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="${fontSize}" text-rendering="geometricPrecision">
  ${leftShadow}
  ${rightShadow}
  <text x="${labelX}" y="${textY}" fill="${leftTextColor}" font-weight="${fontWeight}" text-anchor="middle">${escapeXml(labelText)}</text>
  <text x="${statusX}" y="${textY}" fill="${rightTextColor}" font-weight="${fontWeight}" text-anchor="middle">${escapeXml(statusText)}</text>
</g>
</svg>`;
}

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

// ---------- Route ----------
export const badgeRoute = new Hono<{ Bindings: Env }>();

const PRESETS = [
  { label: "build", status: "passing", color: "brightgreen" },
  { label: "build", status: "failing", color: "red" },
  { label: "coverage", status: "95%", color: "brightgreen" },
  { label: "coverage", status: "80%", color: "yellow" },
  { label: "license", status: "MIT", color: "blue" },
  { label: "version", status: "1.0.0", color: "blue" },
  { label: "downloads", status: "42k/month", color: "brightgreen" },
  { label: "chat", status: "on discord", color: "informational" },
];

badgeRoute.get("/presets", (c) => withCors(json({ ok: true, presets: PRESETS })));

function parseBadgeQuery(q: Record<string, string | undefined>) {
  // shields compat: message is alias for status, also support ?label=&message=&color=
  const label = String(q.label ?? "build").slice(0, 80) || "build";
  const status = String(q.status ?? q.message ?? "passing").slice(0, 80) || "passing";
  const colorRaw = q.color ?? "auto";
  const style = String(q.style ?? "flat");
  const logo = q.logo ? String(q.logo).slice(0, 2048) : undefined;
  const logoColor = q.logoColor ? String(q.logoColor).slice(0, 32) : undefined;
  const labelColor = q.labelColor ? String(q.labelColor).slice(0, 32) : undefined;
  const logoWidth = q.logoWidth ? Math.max(8, Math.min(64, parseInt(String(q.logoWidth), 10) || 14)) : undefined;
  const cacheBust = q.cacheBust === "1" || q.cacheSeconds === "0";
  return { label, status, colorRaw, style, logo, logoColor, labelColor, logoWidth, cacheBust };
}

// shields-style path: /v1/badge/:label/:status/:color  (e.g. /v1/badge/build/passing/brightgreen)
badgeRoute.get("/:label/:status/:color", async (c) => {
  const label = decodeURIComponent(c.req.param("label") ?? "build");
  const status = decodeURIComponent(c.req.param("status") ?? "passing");
  const colorRaw = decodeURIComponent(c.req.param("color") ?? "auto");
  const q = c.req.query();
  // query can override style/logo etc.
  const parsed = parseBadgeQuery({ ...q, label, status, color: colorRaw });
  return renderBadge(c, parsed);
});

badgeRoute.get("/:label/:status", async (c) => {
  const label = decodeURIComponent(c.req.param("label") ?? "build");
  const status = decodeURIComponent(c.req.param("status") ?? "passing");
  const q = c.req.query();
  const parsed = parseBadgeQuery({ ...q, label, status });
  return renderBadge(c, parsed);
});

badgeRoute.get("/", async (c) => {
  const parsed = parseBadgeQuery(c.req.query() as Record<string, string | undefined>);
  return renderBadge(c, parsed);
});

async function renderBadge(c: any, parsed: ReturnType<typeof parseBadgeQuery>) {
  try {
    const { label, status, colorRaw, style, logo, logoColor, labelColor, logoWidth, cacheBust } = parsed;
    const svg = buildSvg({
      label,
      status,
      color: colorRaw,
      style: STYLES.has(style) ? style : "flat",
      logo,
      logoColor,
      labelColor,
      logoWidth,
    });
    const cacheControl = cacheBust ? "no-store" : "public, max-age=31536000, immutable";
    const build = async (): Promise<Response> =>
      withCors(new Response(svg, { status: 200, headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": cacheControl } }));
    if (cacheBust) return build();
    const key = `${label}|${status}|${colorRaw}|${style}|${logo ?? ""}|${logoColor ?? ""}|${labelColor ?? ""}|${logoWidth ?? ""}`;
    return await withCache(c, "badge", { key, ttl: 31536000, cacheControl, swr: false }, build);
  } catch {
    const safe = buildSvg({ label: "badge", status: "error", color: "red", style: "flat" });
    return withCors(new Response(safe, { status: 200, headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store" } }));
  }
}

export default badgeRoute;

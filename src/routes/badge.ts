// Dynamic SVG badge generator (shields.io-style).
// $0 cost: pure string templating, no deps. Cached at the edge for 1y.

import { Hono } from "hono";
import type { Env } from "../types.js";
import { withCache, json } from "../lib/cache.js";
import { withCors } from "../lib/cors.js";

// ---------- Color resolution ----------

const NAMED_COLORS: Record<string, string> = {
  red: "#e05d44",
  green: "#4c1",
  blue: "#007ec6",
  yellow: "#dfb317",
  orange: "#fe7d37",
  lightgrey: "#9f9f9f",
  brightgreen: "#4c1",
};

const KEYWORD_COLORS: Record<string, string> = {
  success: "#4c1",
  critical: "#e05d44",
  important: "#e05d44",
  informational: "#007ec6",
  inactive: "#9f9f9f",
};

const STATUS_DEFAULTS: Record<string, string> = {
  passing: "#4c1",
  failing: "#e05d44",
  pending: "#dfb317",
  unknown: "#9f9f9f",
};

function resolveColor(input: string | undefined, status: string): string {
  if (!input || input === "auto" || input === "default") {
    return STATUS_DEFAULTS[status.toLowerCase()] ?? STATUS_DEFAULTS.unknown;
  }
  const k = input.toLowerCase();
  if (KEYWORD_COLORS[k]) return KEYWORD_COLORS[k];
  if (NAMED_COLORS[k]) return NAMED_COLORS[k];
  // Hex (#rgb or #rrggbb) — accept as-is.
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(input)) return input.toLowerCase();
  // Bare hex without # (shields-style).
  if (/^[0-9a-f]{3}$/i.test(input) || /^[0-9a-f]{6}$/i.test(input)) {
    return "#" + input.toLowerCase();
  }
  // Unknown, fall back to status default.
  return STATUS_DEFAULTS[status.toLowerCase()] ?? STATUS_DEFAULTS.unknown;
}

function lighten(hex: string): string {
  // Used by social style: lighten the left rect fill.
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  if (full.length !== 6) return "#555";
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  // Mix 65% with #555.
  const mix = (c: number) => Math.round(0.35 * c + 0.65 * 85);
  const toHex = (n: number) => n.toString(16).padStart(2, "0");
  return "#" + toHex(mix(r)) + toHex(mix(g)) + toHex(mix(b));
}

// ---------- Text measurement ----------
// Cheap, monospace-style approximation. Workers have no canvas, so we use a
// width table for common chars and fall back to a sensible default. Tuned so
// shields.io-style badges look right at fontSize 11.

const CHAR_WIDTHS: Record<string, number> = {
  " ": 4,
  i: 5,
  l: 5,
  I: 5,
  ".": 5,
  ",": 5,
  ":": 5,
  ";": 5,
  "'": 5,
  "!": 5,
  "|": 5,
  "`": 5,
  t: 6,
  f: 6,
  r: 6,
  j: 6,
  "1": 7,
  "-": 6,
  a: 8,
  c: 8,
  e: 8,
  s: 8,
  u: 8,
  z: 8,
  x: 8,
  "0": 8,
  "2": 8,
  "3": 8,
  "4": 8,
  "5": 8,
  "6": 8,
  "7": 8,
  "8": 8,
  "9": 8,
  o: 8,
  n: 8,
  b: 8,
  d: 8,
  g: 8,
  h: 8,
  k: 8,
  p: 8,
  q: 8,
  v: 8,
  y: 8,
  A: 9,
  B: 9,
  C: 9,
  D: 9,
  E: 9,
  F: 9,
  G: 9,
  H: 9,
  J: 9,
  K: 9,
  L: 9,
  N: 9,
  O: 9,
  P: 9,
  Q: 9,
  R: 9,
  S: 9,
  T: 9,
  U: 9,
  V: 9,
  X: 9,
  Y: 9,
  Z: 9,
  m: 12,
  w: 12,
  M: 12,
  W: 12,
};

function measure(text: string, fontSize: number, isBold: boolean): number {
  let total = 0;
  for (const ch of text) {
    const w = CHAR_WIDTHS[ch] ?? 9;
    total += w;
  }
  // Scale by fontSize (base table is at ~11px).
  let width = (total * fontSize) / 11;
  if (isBold) width *= 1.08;
  return Math.ceil(width);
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
}

const STYLES = new Set(["flat", "flat-square", "plastic", "for-the-badge", "social"]);

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildSvg(opts: BadgeOptions): string {
  const style = STYLES.has(opts.style) ? opts.style : "flat";
  const isBig = style === "for-the-badge";
  const isBold = style === "plastic";
  const fontSize = isBig ? 14 : 11;
  const height = isBig ? 28 : 20;
  const xHeight = isBig ? 10.5 : 7.5;

  const labelText = opts.label || "";
  const statusText = opts.status || "";

  const labelWidth = measure(labelText, fontSize, isBold);
  const statusWidth = measure(statusText, fontSize, isBold);

  // Logo: ~14px slot inside left rect.
  const logoW = opts.logo ? 14 : 0;
  const labelPadLeft = logoW > 0 ? 5 : 5;
  const labelPadRight = 5;
  const statusPadLeft = 5;
  const statusPadRight = 5;

  const labelBgW = labelWidth + labelPadLeft + labelPadRight + logoW;
  const statusBgW = statusWidth + statusPadLeft + statusPadRight;
  const totalW = labelBgW + statusBgW;

  // Resolve colors.
  const statusColor = resolveColor(opts.color, opts.status);
  const labelBg = opts.labelColor ?? (style === "social" ? lighten(statusColor) : "#555");

  // Geometry / decoration per style.
  let rx = 0;
  let filter = "";
  let leftFill = labelBg;
  let rightFill = statusColor;
  let extraDefs = "";
  let extraRect = "";

  switch (style) {
    case "flat":
      rx = 3;
      filter = `<filter id="s" x="-50%" y="-50%" width="200%" height="200%">
        <feGaussianBlur in="SourceAlpha" stdDeviation="0.5"/>
        <feOffset dx="0" dy="1" result="off"/>
        <feComponentTransfer><feFuncA type="linear" slope="0.22"/></feComponentTransfer>
        <feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>`;
      break;
    case "flat-square":
      rx = 0;
      break;
    case "plastic":
      rx = 3;
      extraDefs = `<linearGradient id="g" x2="0" y2="100%">
        <stop offset="0" stop-color="#fff" stop-opacity=".7"/>
        <stop offset=".1" stop-color="#fff" stop-opacity=".15"/>
        <stop offset=".9" stop-color="#000" stop-opacity=".15"/>
        <stop offset="1" stop-color="#000" stop-opacity=".35"/>
      </linearGradient>`;
      // Use the status color for both halves (classic plastic), with 1px border.
      leftFill = labelBg;
      rightFill = statusColor;
      extraRect = `<rect width="${totalW}" height="${height}" fill="url(#g)" rx="${rx}"/>`;
      break;
    case "for-the-badge":
      rx = 0;
      break;
    case "social":
      rx = 3;
      // social style: lighter left, status color right.
      leftFill = lighten(labelBg);
      rightFill = statusColor;
      break;
  }

  // Text positions.
  const labelX = logoW + labelPadLeft + labelWidth / 2;
  const labelTextX = labelX; // anchored center on measured width
  const statusTextX = labelBgW + statusPadLeft + statusWidth / 2;
  const textY = Math.round(height / 2 + xHeight / 2);

  const labelStr = labelText.toUpperCase();
  const statusStr = statusText.toUpperCase();
  const fontWeight = isBold || isBig ? "bold" : "normal";

  // Logo <image> if provided.
  let logoSvg = "";
  if (opts.logo) {
    const logoH = isBig ? 18 : 14;
    const logoY = (height - logoH) / 2;
    const logoX = 5;
    const href = escapeXml(opts.logo);
    logoSvg = `<image x="${logoX}" y="${logoY}" width="${logoH}" height="${logoH}" href="${href}" preserveAspectRatio="xMidYMid meet"/>`;
  }

  // Shield the filter id (avoid collisions across multiple badges in same doc).
  const fid = "s" + Math.abs(hashStr(`${opts.label}|${opts.status}|${style}`)).toString(36);

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${totalW}" height="${height}" role="img" aria-label="${escapeXml(labelStr)}: ${escapeXml(statusStr)}">
  <title>${escapeXml(labelStr)}: ${escapeXml(statusStr)}</title>
  <defs>${extraDefs}<filter id="${fid}" x="-50%" y="-50%" width="200%" height="200%">
        <feGaussianBlur in="SourceAlpha" stdDeviation="0.5"/>
        <feOffset dx="0" dy="1" result="off"/>
        <feComponentTransfer><feFuncA type="linear" slope="0.22"/></feComponentTransfer>
        <feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter></defs>
  <linearGradient id="g" x2="0" y2="100%">
    <stop offset="0" stop-color="#fff" stop-opacity=".7"/>
    <stop offset=".1" stop-color="#fff" stop-opacity=".15"/>
    <stop offset=".9" stop-color="#000" stop-opacity=".15"/>
    <stop offset="1" stop-color="#000" stop-opacity=".35"/>
  </linearGradient>
  <g filter="${style === "flat" ? `url(#${fid})` : "none"}">
    <rect width="${labelBgW}" height="${height}" fill="${leftFill}" rx="${rx}"/>
    <rect x="${labelBgW}" width="${statusBgW}" height="${height}" fill="${rightFill}" rx="${rx}"/>
    ${extraRect}
  </g>
  ${logoSvg}
  <g fill="#fff" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="${fontSize}" font-weight="${fontWeight}" text-rendering="geometricPrecision">
    <text x="${labelTextX}" y="${textY}" text-anchor="middle">${escapeXml(labelStr)}</text>
    <text x="${statusTextX}" y="${textY}" text-anchor="middle">${escapeXml(statusStr)}</text>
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
  { label: "build", status: "passing", color: "4c1" },
  { label: "build", status: "failing", color: "e05d44" },
  { label: "coverage", status: "95%", color: "97ca00" },
  { label: "license", status: "MIT", color: "blue" },
  { label: "version", status: "1.0.0", color: "informational" },
];

badgeRoute.get("/presets", (c) =>
  withCors(json({ ok: true, presets: PRESETS })),
);

badgeRoute.get("/", async (c) => {
  try {
    const q = c.req.query();

    const label = String(q.label ?? "build").slice(0, 80) || "build";
    const status = String(q.status ?? "passing").slice(0, 80) || "passing";
    const colorRaw = q.color ?? "auto";
    const style = String(q.style ?? "flat");
    const logo = q.logo ? String(q.logo).slice(0, 2048) : undefined;
    const logoColor = q.logoColor ? String(q.logoColor).slice(0, 16) : undefined;
    const labelColor = q.labelColor ? String(q.labelColor).slice(0, 16) : undefined;
    const cacheBust = q.cacheBust === "1";

    const svg = buildSvg({
      label,
      status,
      color: colorRaw,
      style: STYLES.has(style) ? style : "flat",
      logo,
      logoColor,
      labelColor,
    });

    const cacheControl = cacheBust
      ? "no-store"
      : "public, max-age=31536000, immutable";

    const build = async (): Promise<Response> => {
      const res = new Response(svg, {
        status: 200,
        headers: {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": cacheControl,
        },
      });
      return withCors(res);
    };

    if (cacheBust) {
      return build();
    }

    const key = `${label}|${status}|${colorRaw}|${style}|${logo ?? ""}|${logoColor ?? ""}|${labelColor ?? ""}`;
    return await withCache(c, "badge", { key, ttl: 31536000, cacheControl, swr: false }, build);
  } catch {
    // Never 500 — fall back to a minimal safe badge.
      const safe = buildSvg({
        label: "badge",
        status: "ok",
        color: "#4c1",
        style: "flat",
      });
      return withCors(
        new Response(safe, {
          status: 200,
          headers: {
            "content-type": "image/svg+xml; charset=utf-8",
            "cache-control": "no-store",
          },
        }),
      );
  }
});

export default badgeRoute;
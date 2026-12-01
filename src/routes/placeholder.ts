// SVG placeholder images: GET /v1/placeholder?w=&h=&text=&bg=&fg=
// Pure string templating, no external calls.

import { Hono } from "hono";
import type { Env } from "../types.js";
import { err } from "../lib/cache.js";
import { withCors } from "../lib/cors.js";

const MAX_SIDE = 4000;
const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function side(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= MAX_SIDE ? n : null;
}

function color(raw: string | undefined, fallback: string): string | null {
  if (raw === undefined) return fallback;
  const m = HEX.exec(raw);
  return m ? `#${m[1]}` : null;
}

export const placeholderRoute = new Hono<{ Bindings: Env }>();

placeholderRoute.get("/", (c) => {
  const w = side(c.req.query("w"), 600);
  const h = side(c.req.query("h"), w ?? 600);
  if (w === null || h === null) return withCors(err("invalid_size", 400, { max: MAX_SIDE }));
  const bg = color(c.req.query("bg"), "#cccccc");
  const fg = color(c.req.query("fg"), "#555555");
  if (bg === null || fg === null) return withCors(err("invalid_color", 400));

  const label = (c.req.query("text") ?? `${w}×${h}`).slice(0, 100);
  // Shrink the type until the label fits the width (a glyph is about 0.6em).
  const size = Math.max(1, Math.floor(Math.min(h / 4, w / (Math.max(label.length, 1) * 0.65))));
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="100%" height="100%" fill="${bg}"/>` +
    `<text x="50%" y="50%" fill="${fg}" font-family="sans-serif" font-size="${size}" ` +
    `text-anchor="middle" dominant-baseline="central">${escapeXml(label)}</text></svg>`;

  return withCors(
    new Response(svg, {
      headers: {
        "content-type": "image/svg+xml; charset=utf-8",
        "cache-control": "public, max-age=31536000, immutable",
      },
    }),
  );
});

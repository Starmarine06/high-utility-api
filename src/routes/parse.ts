// Readability-lite + HTML -> Markdown converter.
// Pure TypeScript, zero new deps. Designed for the Cloudflare Workers
// Free Tier bundle budget: no jsdom, no linkedom, no @mozilla/readability.

import { Hono } from "hono";
import type { Env } from "../types.js";
import { json, err } from "../lib/cache.js";
import { withCors } from "../lib/cors.js";
import { stealthFetch } from "../lib/stealth.js";

// --- HTML entity decode (minimal but covers the common cases). -----------

const ENTITY_TABLE: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "(c)",
  reg: "(R)",
  hellip: "...",
  mdash: "--",
  ndash: "-",
  laquo: "<<",
  raquo: ">>",
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code)) return m;
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    return ENTITY_TABLE[body.toLowerCase()] ?? m;
  });
}

// --- HTML cleanup --------------------------------------------------------

// Strip script/style/noscript/svg/iframe blocks, then HTML comments.
const STRIP_BLOCK_RE =
  /<(script|style|noscript|svg|iframe)\b[\s\S]*?<\/\1\s*>/gi;
const COMMENT_RE = /<!--[\s\S]*?-->/g;

function stripBlocks(html: string): string {
  return html.replace(STRIP_BLOCK_RE, "").replace(COMMENT_RE, "");
}

// Find the first <article>...</article>, else <main>...</main>, else <body>...</body>.
// Returns "" if none found (caller falls back to full html).
function extractRoot(html: string): string {
  for (const tag of ["article", "main", "body"]) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "i");
    const m = html.match(re);
    if (m) return m[0];
  }
  return html;
}

// Pull <title>...</title> for metadata.
function extractTitle(html: string): string | null {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1].trim()) : null;
}

// Pull <meta name="author" content="..."> or byline-ish meta tags.
function extractByline(html: string): string | null {
  const metaRe = /<meta\b[^>]*>/gi;
  const matches = html.match(metaRe);
  if (!matches) return null;
  for (const tag of matches) {
    const name = (attr(tag, "name") ?? attr(tag, "property") ?? "").toLowerCase();
    if (name === "author" || name === "byline" || name === "article:author") {
      const content = attr(tag, "content");
      if (content) return decodeEntities(content.trim());
    }
  }
  return null;
}

// Attribute extractor, double- or single-quoted, or unquoted.
function attr(tag: string, name: string): string | null {
  const re = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = tag.match(re);
  if (!m) return null;
  const v = (m[1] ?? m[2] ?? m[3] ?? "").trim();
  return v || null;
}

// Resolve a possibly-relative URL against a base.
function resolveUrl(href: string, base: string | null): string {
  if (!base) return href;
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

// --- HTML -> Markdown ----------------------------------------------------
//
// We tokenize by walking the HTML string with a tiny recursive-descent-ish
// scanner: read text, on `<` switch on the tag. Unknown / non-rendered tags
// have their inner content skipped. Handlers keep an array of block-level
// lines, with inline formatting resolved per line.

interface ConvertCtx {
  baseUrl: string | null;
  /** Currently rendered "list item index" when inside an <ol>. */
  olIndex: number;
  /** Recursion depth guard — bail at 64 to prevent stack overflow. */
  depth: number;
}

type InlinePiece =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "strong"; value: InlinePiece[] }
  | { kind: "em"; value: InlinePiece[] }
  | { kind: "link"; href: string; value: InlinePiece[] }
  | { kind: "image"; alt: string; src: string }
  | { kind: "br" }
  | { kind: "hr" };

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "section",
  "header",
  "footer",
  "aside",
  "figure",
  "figcaption",
  "details",
  "summary",
  "address",
]);

const SKIP_CONTENT_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "svg",
  "iframe",
  "head",
  "form",
  "button",
  "input",
  "select",
  "textarea",
  "object",
  "embed",
  "video",
  "audio",
  "source",
  "track",
  "canvas",
]);

function isWhitespace(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

function skipWhitespace(s: string, i: number): number {
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
}

function findTagEnd(s: string, i: number): number {
  // i points at '<'. Find the matching '>' (not inside an attribute quote).
  let quote: string | null = null;
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === ">") return j;
  }
  return s.length;
}

function readTag(s: string, i: number): { tag: string; selfClosing: boolean; end: number } {
  const end = findTagEnd(s, i);
  const raw = s.slice(i + 1, end);
  const selfClosing = raw.endsWith("/");
  const cleaned = raw.replace(/\/$/, "").trim();
  const tag = cleaned.split(/\s/)[0].toLowerCase();
  return { tag, selfClosing, end: end + 1 };
}

function inlineToMarkdown(pieces: InlinePiece[]): string {
  let out = "";
  for (const p of pieces) {
    switch (p.kind) {
      case "text":
        out += p.value;
        break;
      case "code":
        out += "`" + p.value + "`";
        break;
      case "strong":
        out += "**" + inlineToMarkdown(p.value) + "**";
        break;
      case "em":
        out += "*" + inlineToMarkdown(p.value) + "*";
        break;
      case "link": {
        const text = inlineToMarkdown(p.value) || p.href;
        out += "[" + text + "](" + p.href + ")";
        break;
      }
      case "image":
        out += "![" + p.alt + "](" + p.src + ")";
        break;
      case "br":
        out += "  \n";
        break;
      case "hr":
        // Handled at block level; should never appear inline.
        break;
    }
  }
  // Collapse runs of whitespace, but preserve trailing two-space hard breaks.
  return out.replace(/[ \t\f\v]+/g, " ").replace(/\n[ \t]+/g, "\n");
}

function collectInline(s: string, start: number, stop: number, ctx: ConvertCtx): InlinePiece[] {
  if (ctx.depth > 64) return [{ kind: "text", value: "..." }];
  const pieces: InlinePiece[] = [];
  let buf = "";
  const flush = () => {
    if (buf.length) {
      pieces.push({ kind: "text", value: decodeEntities(buf) });
      buf = "";
    }
  };
  let i = start;
  while (i < stop) {
    const ch = s[i];
    if (ch !== "<") {
      buf += ch;
      i++;
      continue;
    }
    const { tag, selfClosing, end } = readTag(s, i);
    if (tag.startsWith("!")) {
      // Comment / doctype / CDATA — skip.
      i = end;
      continue;
    }
    if (tag === "br") {
      flush();
      pieces.push({ kind: "br" });
      i = end;
      continue;
    }
    if (tag === "strong" || tag === "b") {
      flush();
      const inner = collectInline(s, end, findMatchingClose(s, end, tag), { ...ctx, depth: ctx.depth + 1 });
      pieces.push({ kind: "strong", value: inner });
      i = advancePastClose(s, end, tag);
      continue;
    }
    if (tag === "em" || tag === "i") {
      flush();
      const inner = collectInline(s, end, findMatchingClose(s, end, tag), { ...ctx, depth: ctx.depth + 1 });
      pieces.push({ kind: "em", value: inner });
      i = advancePastClose(s, end, tag);
      continue;
    }
    if (tag === "code") {
      flush();
      const inner = collectInline(s, end, findMatchingClose(s, end, tag), { ...ctx, depth: ctx.depth + 1 });
      // For <code>, collapse to a single text run (ignore nested markup).
      const text = collectPlainText(s, end, findMatchingClose(s, end, tag));
      void inner;
      pieces.push({ kind: "code", value: decodeEntities(text) });
      i = advancePastClose(s, end, tag);
      continue;
    }
    if (tag === "a") {
      flush();
      const closeStart = findMatchingClose(s, end, tag);
      const tagText = s.slice(i, end);
      const href = attr(tagText, "href") ?? "";
      const inner = collectInline(s, end, closeStart, { ...ctx, depth: ctx.depth + 1 });
      const abs = href ? resolveUrl(href, ctx.baseUrl) : "";
      pieces.push({ kind: "link", href: abs, value: inner });
      i = advancePastClose(s, end, tag);
      continue;
    }
    if (tag === "img") {
      flush();
      const tagText = s.slice(i, end);
      const src = attr(tagText, "src") ?? "";
      const alt = attr(tagText, "alt") ?? "";
      pieces.push({ kind: "image", alt: decodeEntities(alt), src: resolveUrl(src, ctx.baseUrl) });
      i = end;
      continue;
    }
    if (SKIP_CONTENT_TAGS.has(tag) || BLOCK_TAGS.has(tag)) {
      // Inline collection is best-effort; just treat the tag as text.
      buf += " ";
      i = end;
      continue;
    }
    // Unknown inline tag: drop, keep inner content as plain.
    flush();
    const inner = collectInline(s, end, findMatchingClose(s, end, tag), { ...ctx, depth: ctx.depth + 1 });
    pieces.push(...inner);
    i = advancePastClose(s, end, tag);
  }
  flush();
  return pieces;
}

function collectPlainText(s: string, start: number, stop: number): string {
  let out = "";
  for (let i = start; i < stop; i++) {
    if (s[i] === "<") {
      const { end } = readTag(s, i);
      i = end - 1;
      continue;
    }
    out += s[i];
  }
  return out;
}

// Find the start index of the matching </tag>, accounting for nested same-tag.
// Iterative: walks forward once, counting open/close depth.
function findMatchingClose(s: string, from: number, tag: string): number {
  const openPat = `<${tag}\\b`;
  const closePat = `</${tag}\\s*>`;
  const openRe = new RegExp(openPat, "gi");
  const closeRe = new RegExp(closePat, "gi");
  let depth = 1;
  let pos = from;
  while (depth > 0 && pos < s.length) {
    openRe.lastIndex = pos;
    closeRe.lastIndex = pos;
    const nextOpen = openRe.exec(s);
    const nextClose = closeRe.exec(s);
    if (!nextClose) return s.length;
    if (nextOpen && nextOpen.index < nextClose.index) {
      pos = nextOpen.index + nextOpen[0].length;
      depth++;
    } else {
      pos = nextClose.index + nextClose[0].length;
      depth--;
      if (depth === 0) return nextClose.index;
    }
  }
  return s.length;
}

function advancePastClose(s: string, from: number, tag: string): number {
  const closeIdx = findMatchingClose(s, from, tag);
  // "g" so that lastIndex counts: without it this finds the first close tag in
  // the page and the walk loops forever on any two sibling elements.
  const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
  closeRe.lastIndex = closeIdx;
  const m = closeRe.exec(s);
  return m ? m.index + m[0].length : s.length;
}

// Walk top-level nodes, emitting markdown lines.
function walkBlocks(s: string, start: number, stop: number, ctx: ConvertCtx): string[] {
  if (ctx.depth > 64) return ["[depth limit]"];
  const out: string[] = [];
  let i = start;
  while (i < stop) {
    i = skipWhitespace(s, i);
    if (i >= stop) break;
    if (s[i] !== "<") {
      // Stray text between blocks — flush as paragraph if non-empty.
      const next = s.indexOf("<", i);
      const txt = s.slice(i, next === -1 ? stop : next);
      const trimmed = decodeEntities(txt).trim();
      if (trimmed) out.push(trimmed, "");
      i = next === -1 ? stop : next;
      continue;
    }
    const { tag, selfClosing, end } = readTag(s, i);
    if (tag.startsWith("!")) {
      i = end;
      continue;
    }

    // Headings.
    const headingMatch = /^h([1-6])$/.exec(tag);
    if (headingMatch) {
      const level = Number(headingMatch[1]);
      const close = findMatchingClose(s, end, tag);
      const inline = collectInline(s, end, close, { ...ctx, depth: ctx.depth + 1 });
      const text = inlineToMarkdown(inline).trim();
      if (text) out.push("#".repeat(level) + " " + text, "");
      i = advancePastClose(s, end, tag);
      continue;
    }

    if (tag === "p") {
      const close = findMatchingClose(s, end, tag);
      const inline = collectInline(s, end, close, { ...ctx, depth: ctx.depth + 1 });
      const text = inlineToMarkdown(inline).trim();
      if (text) out.push(text, "");
      i = advancePastClose(s, end, tag);
      continue;
    }

    if (tag === "blockquote") {
      const close = findMatchingClose(s, end, tag);
      const inner = walkBlocks(s, end, close, { ...ctx, depth: ctx.depth + 1 }).join("\n").trim();
      if (inner) {
        for (const line of inner.split("\n")) {
          out.push("> " + line);
        }
        out.push("");
      }
      i = advancePastClose(s, end, tag);
      continue;
    }

    if (tag === "pre") {
      const close = findMatchingClose(s, end, tag);
      // Look for nested <code> first.
      const inner = s.slice(end, close);
      const codeMatch = inner.match(/<code\b[^>]*>([\s\S]*?)<\/code>/i);
      let codeBody: string;
      if (codeMatch) {
        codeBody = decodeEntities(codeMatch[1].replace(/<[^>]+>/g, ""));
      } else {
        codeBody = decodeEntities(inner.replace(/<[^>]+>/g, ""));
      }
      out.push("```", codeBody.replace(/\n+$/, ""), "```", "");
      i = advancePastClose(s, end, tag);
      continue;
    }

    if (tag === "hr" || (tag === "hr" && selfClosing) || /^\/?hr$/.test(tag)) {
      out.push("---", "");
      i = end;
      continue;
    }

    if (tag === "ul" || tag === "ol") {
      const close = findMatchingClose(s, end, tag);
      const items: string[] = [];
      let idx = 1;
      const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
      let m: RegExpExecArray | null;
      while ((m = liRe.exec(s.slice(end, close))) !== null) {
        const liInner = m[1];
        const inline = collectInline(s, end + m.index, end + m.index, { ...ctx, depth: ctx.depth + 1 }); // unused
        // Render li body via block walk so nested lists / paragraphs work.
        const body = walkBlocks(s, end + m.index, end + m.index + liInner.length, { ...ctx, depth: ctx.depth + 1 })
          .join("\n")
          .trim()
          .replace(/\n+/g, " ");
        const marker = tag === "ul" ? "-" : `${idx}.`;
        items.push(`${marker} ${body}`);
        idx++;
        void inline;
      }
      if (items.length) {
        out.push(...items, "");
      }
      i = advancePastClose(s, end, tag);
      continue;
    }

    if (SKIP_CONTENT_TAGS.has(tag)) {
      i = advancePastClose(s, end, tag);
      continue;
    }

    if (BLOCK_TAGS.has(tag)) {
      const close = findMatchingClose(s, end, tag);
      const inner = walkBlocks(s, end, close, { ...ctx, depth: ctx.depth + 1 });
      if (inner.length) out.push(...inner);
      i = advancePastClose(s, end, tag);
      continue;
    }

    // Unknown tag: skip the whole element if it has a close, else skip the tag.
    if (selfClosing) {
      i = end;
    } else {
      // Include the tag itself, so a bare <a> or <strong> keeps its link or emphasis.
      const past = advancePastClose(s, end, tag);
      const inline = collectInline(s, i, past, { ...ctx, depth: ctx.depth + 1 });
      const text = inlineToMarkdown(inline).trim();
      if (text) out.push(text, "");
      i = past;
    }
  }
  return out;
}

function htmlToMarkdown(html: string, baseUrl: string | null): string {
  const cleaned = stripBlocks(html);
  const root = extractRoot(cleaned);
  const ctx: ConvertCtx = { baseUrl, olIndex: 1, depth: 0 };
  const lines = walkBlocks(root, 0, root.length, ctx);
  // Collapse 3+ blank lines to one, trim trailing whitespace.
  const collapsed: string[] = [];
  let blanks = 0;
  for (const line of lines) {
    if (line === "") {
      blanks++;
      if (blanks <= 1) collapsed.push("");
      continue;
    }
    blanks = 0;
    collapsed.push(line);
  }
  return collapsed.join("\n").replace(/^\n+|\n+$/g, "") + "\n";
}

// Quick & dirty plain-text extractor (used for `text` field).
function htmlToText(html: string): string {
  const cleaned = stripBlocks(html).replace(STRIP_BLOCK_RE, "");
  const noTags = cleaned.replace(/<[^>]+>/g, " ");
  return decodeEntities(noTags).replace(/\s+/g, " ").trim();
}

export const parseRoute = new Hono<{ Bindings: Env }>();

async function fetchHtml(target: string): Promise<{ html: string; finalUrl: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const { res, html, finalUrl } = await stealthFetch(target, controller.signal);
    if (!res.ok) throw Object.assign(new Error(`fetch_failed_${res.status}`), { status: 502 });
    const ct = res.headers.get("content-type") ?? "";
    if (ct && !/text\/html|application\/xhtml/i.test(ct)) throw Object.assign(new Error(`not_html:${ct}`), { status: 415 });
    return { html, finalUrl };
  } finally {
    clearTimeout(timer);
  }
}

// Next.js pages often render client side, leaving the copy only in this blob.
function extractNextDataText(html: string): string | null {
  const m = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      const s = v.trim();
      if (s.length > 25 && s.length < 5000 && !seen.has(s) && /[a-zA-Z]{3,}/.test(s) && !/^https?:\/\//.test(s) && !/^[0-9a-f-]{20,}$/i.test(s)) {
        seen.add(s);
        out.push(s);
      }
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  try {
    walk(JSON.parse(m[1]));
  } catch {
    return null;
  }
  return out.length ? out.join("\n\n") : null;
}

function extractJsonLdText(html: string): string[] {
  const out: string[] = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    try {
      const texts = JSON.stringify(JSON.parse(m[1])).match(/"[^"]{20,}"/g) ?? [];
      for (const t of texts) out.push(t.slice(1, -1));
    } catch {
      // A broken block is skipped.
    }
  }
  return out;
}

// Paragraph-aligned chunks plus an outline, ready to feed a language model.
function chunkForLlm(markdown: string, maxChars = 4000) {
  const headings = [...markdown.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1].trim());
  const links = [...markdown.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g)].map((m) => `${m[1]} -> ${m[2]}`);
  const chunks: string[] = [];
  let cur = "";
  for (const b of markdown.split(/\n{2,}/)) {
    if ((cur + "\n\n" + b).length > maxChars && cur) {
      chunks.push(cur.trim());
      cur = b;
    } else cur = cur ? cur + "\n\n" + b : b;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return { chunks, headings, links };
}

function llmBlock(markdown: string, limit: number) {
  const { chunks, headings, links } = chunkForLlm(markdown.slice(0, limit));
  return { chunks, headings, links: links.slice(0, 50), tokensEst: Math.ceil(markdown.length / 4), chunkCount: chunks.length };
}

function buildParseResult(args: {
  source: string;
  html: string;
  baseUrl: string | null;
  cached: boolean;
}) {
  const { html, baseUrl, source, cached } = args;
  try {
    const nextDataText = extractNextDataText(html);
    const cleaned = stripBlocks(html);
    const title = extractTitle(cleaned);
    const byline = extractByline(cleaned);
    let text = htmlToText(cleaned);
    let markdown = htmlToMarkdown(cleaned, baseUrl);
    let fallbackUsed: string | null = null;
    // Thin result: fall back to the page's embedded data.
    if (markdown.trim().length < 400 && nextDataText && nextDataText.length > markdown.length) {
      markdown = `# ${title ?? "Untitled"}\n\n${nextDataText}\n\n---\n\n${markdown}`.trim() + "\n";
      text = nextDataText + "\n\n" + text;
      fallbackUsed = "__NEXT_DATA__";
    }
    if (markdown.trim().length < 400) {
      const ld = extractJsonLdText(html);
      if (ld.length) {
        markdown += "\n\n<!-- json-ld -->\n" + ld.join("\n\n");
        fallbackUsed = fallbackUsed ? `${fallbackUsed}+json-ld` : "json-ld";
      }
    }
    return json({
      ok: true,
      source,
      title,
      byline,
      markdown,
      text,
      length: text.length,
      lengthMarkdown: markdown.length,
      cached,
      fallbackUsed,
      llm: llmBlock(markdown, 50000),
    });
  } catch (e) {
    // Pathological markup: return plain text rather than a 500.
    const title = extractTitle(html);
    const text = htmlToText(stripBlocks(html)).slice(0, 40000);
    const markdown = `# ${title ?? "Untitled"}\n\n${text.slice(0, 30000)}`;
    return json({
      ok: true,
      source,
      title,
      byline: null,
      markdown,
      text,
      length: text.length,
      lengthMarkdown: markdown.length,
      cached,
      fallbackUsed: "stack-overflow-fallback",
      warning: String((e as Error)?.message ?? e).slice(0, 200),
      llm: llmBlock(markdown, 20000),
    });
  }
}

parseRoute.get("/", async (c) => {
  const raw = c.req.query("url");
  if (!raw) return withCors(err("missing_url", 400));
  let inputUrl: string;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return withCors(err("invalid_url", 400));
    inputUrl = u.toString();
  } catch {
    return withCors(err("invalid_url", 400));
  }
  // No cache — stealth fetch every time
  try {
    const { html, finalUrl } = await fetchHtml(inputUrl);
    return withCors(buildParseResult({ source: inputUrl, html, baseUrl: finalUrl, cached: false }));
  } catch (e) {
    const status = (e as { status?: number })?.status ?? 502;
    const message = (e as Error)?.message ?? "fetch_failed";
    return withCors(err(message, status));
  }
});

parseRoute.post("/", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return withCors(err("invalid_json", 400));
  }
  const obj = (body ?? {}) as { url?: unknown; html?: unknown };
  const sourceUrl = typeof obj.url === "string" ? obj.url : null;
  const rawHtml = typeof obj.html === "string" ? obj.html : null;

  if (!sourceUrl && !rawHtml) {
    return withCors(err("missing_input", 400, { want: "url | html" }));
  }

  // If a URL was supplied, fetch it. POST bypasses the cache by design.
  if (sourceUrl) {
    let inputUrl: string;
    try {
      const u = new URL(sourceUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        return withCors(err("invalid_url", 400));
      }
      inputUrl = u.toString();
    } catch {
      return withCors(err("invalid_url", 400));
    }
    try {
      const { html, finalUrl } = await fetchHtml(inputUrl);
      return withCors(buildParseResult({ source: inputUrl, html, baseUrl: finalUrl, cached: false }));
    } catch (e) {
      const status = (e as { status?: number })?.status ?? 502;
      const message = (e as Error)?.message ?? "fetch_failed";
      const aborted = message === "timeout";
      return withCors(err(aborted ? "timeout" : message, aborted ? 504 : status));
    }
  }

  // Raw HTML path. Relative URLs are kept as-is (no baseUrl provided).
  // To resolve relative URLs, send `{ html, url }` instead.
  return withCors(buildParseResult({ source: "raw", html: rawHtml!, baseUrl: null, cached: false }));
});

export default parseRoute;
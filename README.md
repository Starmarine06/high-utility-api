# High-Utility API

> 5 developer micro-APIs
> Live: **https://high-utility-api.high-utility-api.workers.dev**

[![Deploy](https://high-utility-api.high-utility-api.workers.dev/v1/badge?label=deploy&status=Cloudflare%20Workers&color=F38020)](https://high-utility-api.high-utility-api.workers.dev)
[![TypeScript](https://high-utility-api.high-utility-api.workers.dev/v1/badge?label=TypeScript&status=strict&color=3178C6)](https://github.com/Starmarine06/high-utility-api)
[![Cost](https://high-utility-api.high-utility-api.workers.dev/v1/badge?label=cost&status=%240%2Fmo&color=brightgreen)](https://high-utility-api.high-utility-api.workers.dev)
[![License: MIT](https://high-utility-api.high-utility-api.workers.dev/v1/badge?label=license&status=MIT&color=yellow)](LICENSE)
<!-- Badges above are dogfooded via this API's own /v1/badge endpoint (shields.io replacement) -->

A single Hono + TypeScript worker that exposes 5 high-utility endpoints devs actually need. No database, no auth, no paid deps — pure edge compute + `caches.default`.

| # | Endpoint | What it does | Cache |
|---|----------|--------------|-------|
| 1 | `GET /v1/og?url=` | OpenGraph / URL metadata (title, desc, image, favicon, canonical) | 24h edge |
| 2 | `POST /v1/parse` | Readability: HTML or blog URL → clean Markdown + text | 1h (GET) |
| 3 | `POST /v1/echo/create` → `ANY /v1/echo/:id` → `GET /:id/logs` | Disposable webhook inspector (Stripe/GitHub-style) | 1h TTL, in-memory ring |
| 4 | `GET /v1/fake?seed=&count=&type=` | Deterministic fake data (`user`, `address`, `card`, `transaction`, `company`, `product`, `lorem`) | 1h edge |
| 5 | `GET /v1/badge?label=&status=&color=&style=` | Dynamic SVG status badges (shields.io-style, 5 styles) | 1y immutable CDN |

---

## Quickstart

```bash
git clone https://github.com/Starmarine06/high-utility-api.git
cd high-utility-api
npm install
npm run dev          # http://127.0.0.1:8787
npm run typecheck    # tsc --noEmit
npm test             # node test/run.mjs (requires wrangler dev running)
npm run deploy       # wrangler deploy
```

Requires Node 18+ and `npx wrangler login` once.

---

## Endpoints

### 1. OpenGraph / URL Metadata Extractor — `GET /v1/og`

Fetches a URL and returns `title`, `description`, `image` (+ `images[]`), `favicon`, `site_name`, `canonical`, `type`, `url`, plus optional `locale`, `video`, `audio`, `author`, `keywords`, `datePublished`, `dateModified`.

Priority: `og:*`/`twitter:*` meta → JSON-LD (`application/ld+json` on the page) → HTML fallbacks (`<title>`, `<h1>`, first plausible `<img>`). Script/style/nav noise is stripped before parsing, so no ads/scripts leak into fields.

```bash
curl "https://high-utility-api.high-utility-api.workers.dev/v1/og?url=https://github.com"
```

```json
{
  "ok": true,
  "source": "https://github.com/",
  "data": {
    "title": "GitHub · Build and ship software…",
    "description": "GitHub is where over 100M developers…",
    "image": "https://github.githubassets.com/images/modules/site/social-cards/github-social.png",
    "images": [{ "url": "https://github.githubassets.com/images/modules/site/social-cards/github-social.png" }],
    "favicon": "https://github.com/favicon.ico",
    "site_name": "GitHub",
    "canonical": "https://github.com/",
    "type": "object",
    "url": "https://github.com/"
  }
}
```

Error shapes: `{ "error": "missing_url" }` / `{ "error": "invalid_url" }` (400), `{ "error": "fetch_failed" }` (502), `{ "error": "timeout" }` (504).

---

### 2. Readability / HTML → Markdown Parser — `POST /v1/parse`

Strips ads/nav/boilerplate and returns clean Markdown + plain text. Essential for LLM/RAG/RSS.

```bash
# From raw HTML
curl -X POST https://high-utility-api.high-utility-api.workers.dev/v1/parse \
  -H 'Content-Type: application/json' \
  -d '{"html":"<h1>Hello</h1><p>World</p><script>ads()</script>"}'

# From a URL
curl -X POST https://high-utility-api.high-utility-api.workers.dev/v1/parse \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/blog-post"}'

# Or GET convenience
curl "https://high-utility-api.high-utility-api.workers.dev/v1/parse?url=https://example.com"
```

```json
{
  "ok": true,
  "source": "https://example.com/blog-post",
  "title": "Example Blog Post",
  "byline": "Jane Doe",
  "markdown": "# Example Blog Post\n\nReal content here…\n",
  "text": "Example Blog Post\n\nReal content here…",
  "length": 482,
  "lengthMarkdown": 510,
  "cached": false
}
```

Converter covers `h1–h6`, `p`, `br`, `hr`, `strong`/`em`, `code`/`pre`, `blockquote`, `a`, `img`, `ul`/`ol`/`li`; strips `script`/`style`/`noscript`/`svg`/`iframe` + comments.

---

### 3. Disposable Webhook / Request Echo — `POST /v1/echo/create`

Generate a one-off endpoint to inspect webhooks without ngrok.

```bash
# 1. Create a bin (TTL default 1h, max 24h)
curl -X POST https://high-utility-api.high-utility-api.workers.dev/v1/echo/create \
  -H 'Content-Type: application/json' -d '{"ttlSeconds": 3600}'
# → { "ok": true, "id": "a1b2c3d4e5f6", "url": "/v1/echo/a1b2c3d4e5f6", "ttl": 3600000 }

# 2. Send anything to it (any method, any body, any headers)
curl -X POST https://high-utility-api.high-utility-api.workers.dev/v1/echo/a1b2c3d4e5f6 \
  -H 'X-Stripe-Signature: whsec_...' -d '{"type":"payment_intent.succeeded"}'

# 3. Read the log
curl https://high-utility-api.high-utility-api.workers.dev/v1/echo/a1b2c3d4e5f6/logs
# → { "ok": true, "id": "a1b2c3d4e5f6", "count": 1, "entries": [{ "method":"POST","headers":{...},"body":"...","ip":"...","receivedAt":... }] }
```

`entries` is an in-memory ring (cap 200). Auto-expires after `ttl`. Useful for Stripe/GitHub/Shopify webhook testing.

---

### 4. Deterministic Fake Data — `GET /v1/fake`

Faker-style, seeded, zero-DB.

```bash
curl "https://high-utility-api.high-utility-api.workers.dev/v1/fake?type=user&count=3&seed=42&locale=en"
curl "https://high-utility-api.high-utility-api.workers.dev/v1/fake?type=card&count=2&seed=7"
curl "https://high-utility-api.high-utility-api.workers.dev/v1/fake/types"  # metadata
```

```json
{
  "ok": true, "type": "user", "count": 3, "seed": "42", "locale": "en",
  "data": [
    { "id": "...", "fullName": "Ava Patel", "email": "ava.patel42@example.com", "phone": "+1-555-0100", ... }
  ]
}
```

| Param | Values | Default |
|-------|--------|---------|
| `type` | `user` `address` `card` `transaction` `company` `product` `lorem` | `user` |
| `count` | 1–500 | 10 |
| `seed` | any string/int (same seed → same output) | random |
| `locale` | `en` `es` `fr` `de` `it` `ja` `pt_BR` | `en` |
| `fields` | comma list, e.g. `firstName,email` | all |

Cards use Visa/MC/Amex prefixes and pass the Luhn checksum.

---

### 5. Dynamic SVG Badge — `GET /v1/badge`

Embeddable in READMEs (shields.io replacement — dogfooded at the top of this README).

```markdown
![build](https://high-utility-api.high-utility-api.workers.dev/v1/badge?label=build&status=passing&color=4c1)
![with logo](https://high-utility-api.high-utility-api.workers.dev/v1/badge?label=build&status=passing&logo=github)
![npm](https://high-utility-api.high-utility-api.workers.dev/v1/badge?label=npm&status=v1.0.0&logo=npm&logoColor=red)
```

```bash
# Query style (shields compat: ?label=&message=&color= also works)
curl "https://high-utility-api.high-utility-api.workers.dev/v1/badge?label=coverage&status=95%25&color=97ca00&style=flat"
curl "https://high-utility-api.high-utility-api.workers.dev/v1/badge?label=build&status=passing&style=for-the-badge"
# Path style (also supported)
curl "https://high-utility-api.high-utility-api.workers.dev/v1/badge/build/passing/brightgreen"
curl "https://high-utility-api.high-utility-api.workers.dev/v1/badge/build/passing/brightgreen?logo=github&logoColor=white"
curl "https://high-utility-api.high-utility-api.workers.dev/v1/badge/presets"
```

| Param | Values | Default |
|-------|--------|---------|
| `label` | any string | `build` |
| `status` / `message` | any string (`message` is alias) | `passing` |
| `color` | hex (`#4c1`, `4c1`, `#ff0000`, `a4a61d`), named (`green`, `yellowgreen`, `lightgrey`), or shields keyword (`success`→brightgreen, `critical`→red, `informational`→blue) | auto from `status` |
| `style` | `flat` `flat-square` `plastic` `for-the-badge` `social` | `flat` |
| `logo` | simple-icons slug (`github`, `npm`, `discord`, `javascript`, …) or `https://` / `data:` URL | — |
| `logoColor` | hex for slug tint (`ff0000`, `white`) | `white` |
| `logoWidth` | 8–64 | `14` (16 for `for-the-badge`) |
| `labelColor` | override left-side bg (hex) | `#555` (`#f7f7f7` text `#333` for `social`) |
| `cacheBust` | `1` to emit `no-store` | off (immutable 1y otherwise) |

Returns `image/svg+xml` (Verdana 11px, clipPath-rounded, text-shadow like shields). Eight presets at `/v1/badge/presets`. Path style `/v1/badge/:label/:status/:color` also works.

---

## Architecture

```
src/
  index.ts              Hono app, CORS, /health, / route, error handler
  types.ts              Env bindings
  lib/
    cache.ts            withCache() over global caches.default (no KV/R2/D1)
    cors.ts             permissive CORS headers
    echo-store.ts       in-memory ring, createEndpoint/recordHitWithBody/getEntries
  routes/
    og.ts               regex DOM parser, 6s fetch timeout, 24h cache
    parse.ts            pure-TS readability-lite + HTML→Markdown
    echo.ts             POST /create, ALL /:id, GET /:id/logs
    fake.ts             mulberry32 PRNG + per-locale pools, Luhn-valid cards
    badge.ts            string-templated SVG, measure() width table, 5 styles
test/
  *.test.mjs            per-route Node tests (gracefully skip if dev server offline)
  run.mjs               runner (exit 2 = offline skip)
```

**Why `$0/mo`:** single Worker on the Cloudflare Free Tier (100k req/day, 30M CPU ms/mo). Uses only `caches.default` — no KV/R2/D1, no external Redis, no paid auth, no native binaries. Pure string/regex/PRNG work. CDN-edge cache does the heavy lifting.

---

## Deployment

```bash
npx wrangler login
npx wrangler deploy          # https://high-utility-api.<subdomain>.workers.dev
npx wrangler dev             # local
npx wrangler tail            # production logs
```

Set a custom subdomain once at `https://dash.cloudflare.com/<account>/workers/subdomain` if deploying on a fresh account (first-deploy warning).

---

## License

MIT — see [LICENSE](LICENSE).

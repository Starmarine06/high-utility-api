// Smoke test for /v1/og against a local wrangler dev server.
// Run: node test/og.test.mjs (requires wrangler dev on :8787)
// Skips gracefully if the server isn't reachable.

import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

const BASE = "http://127.0.0.1:8787";

async function serverUp() {
  try {
    const res = await fetch(`${BASE}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, headers: res.headers };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("missing url returns 400 missing_url", async () => {
  const { status, body } = await getJson("/v1/og");
  assert.equal(status, 400);
  assert.equal(body.error, "missing_url");
});

test("invalid url returns 400 invalid_url", async () => {
  const { status, body } = await getJson("/v1/og?url=not-a-url");
  assert.equal(status, 400);
  assert.equal(body.error, "invalid_url");
});

test("non-http scheme returns 400 invalid_url", async () => {
  const { status, body } = await getJson(
    "/v1/og?url=" + encodeURIComponent("ftp://example.com"),
  );
  assert.equal(status, 400);
  assert.equal(body.error, "invalid_url");
});

test("example.com returns expected shape", async () => {
  const { status, body } = await getJson(
    "/v1/og?url=" + encodeURIComponent("https://example.com"),
  );
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.source, "https://example.com/");
  assert.ok(body.data, "data field missing");
  // example.com has <title>Example Domain</title>
  assert.equal(body.data.title, "Example Domain");
  // Required keys all present.
  for (const key of [
    "title",
    "description",
    "image",
    "favicon",
    "site_name",
    "canonical",
    "type",
    "url",
  ]) {
    assert.ok(key in body.data, `missing key: ${key}`);
  }
});

test("github.com returns ok shape", async () => {
  const { status, body } = await getJson(
    "/v1/og?url=" + encodeURIComponent("https://github.com"),
  );
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.ok(body.data.title, "title should be present");
  assert.ok(body.data.favicon, "favicon should be resolved to absolute URL");
  assert.match(body.data.favicon, /^https?:\/\//);
});

test("new fields: page, product, oembed present", async () => {
  const { status, body } = await getJson(
    "/v1/og?url=" + encodeURIComponent("https://github.com"),
  );
  assert.equal(status, 200);
  assert.ok(body.data.page, "page object missing");
  assert.equal(typeof body.data.page.readingTime, "number");
  assert.equal(typeof body.data.page.isPdf, "boolean");
  assert.equal(body.fetchedStatus, 200);
  assert.equal(typeof body.redirects, "number");
  assert.equal(typeof body.responseTimeMs, "number");
  // product/oembed may be null but the keys must exist.
  assert.ok(Object.hasOwn(body.data, "product"));
  assert.ok(Object.hasOwn(body.data, "oembed"));
});

test("card=generic returns an SVG", async () => {
  const res = await fetch(
    `${BASE}/v1/og?card=generic&url=${encodeURIComponent("https://github.com")}`,
  );
  assert.equal(res.ok, true);
  const ct = res.headers.get("content-type") ?? "";
  assert.match(ct, /image\/svg\+xml/i, "expected image/svg+xml");
  const svg = await res.text();
  assert.match(svg, /^<svg/, "expected svg root");
  assert.match(svg, /font-weight="700"/, "expected title element");
});

test("pdf URL returns a viewable preview (not 415)", async () => {
  const { status, body } = await getJson(
    "/v1/og?url=" + encodeURIComponent("https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf"),
  );
  assert.equal(status, 200);
  assert.equal(body.data.type, "pdf");
  assert.equal(body.data.page.isPdf, true);
});

test("oEmbed discovered for YouTube", async () => {
  const { status, body } = await getJson(
    "/v1/og?url=" + encodeURIComponent("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
  );
  assert.equal(status, 200);
  assert.ok(body.data.oembed, "expected oembed object for YouTube");
  assert.equal(body.data.oembed.provider_name, "YouTube");
  assert.equal(body.data.oembed.type, "video");
});

test("CORS headers present", async () => {
  const res = await fetch(
    `${BASE}/v1/og?url=${encodeURIComponent("https://example.com")}`,
  );
  assert.equal(
    res.headers.get("access-control-allow-origin"),
    "*",
    "CORS header missing",
  );
});

let passed = 0;
let failed = 0;

if (!(await serverUp())) {
  console.log("SKIP: wrangler dev not reachable at " + BASE);
  console.log("Start it with `npm run dev` in another terminal, then re-run.");
  process.exit(0);
}

for (const { name, fn } of tests) {
  try {
    await fn();
    console.log("ok  ", name);
    passed++;
  } catch (e) {
    console.log("FAIL", name);
    console.log("    " + (e?.stack ?? e));
    failed++;
  }
  await wait(50);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
// Smoke test for /v1/badge against a local wrangler dev server.
// Run: node test/badge.test.mjs (requires wrangler dev on :8787)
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

async function getRaw(path) {
  const res = await fetch(`${BASE}${path}`);
  const body = await res.text();
  return { status: res.status, body, headers: res.headers };
}

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, headers: res.headers };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("GET /v1/badge default passing returns svg with green fill", async () => {
  const { status, body, headers } = await getRaw(
    "/v1/badge?label=build&status=passing",
  );
  assert.equal(status, 200);
  assert.match(
    headers.get("content-type") ?? "",
    /^image\/svg\+xml/,
    "Content-Type should be image/svg+xml",
  );
  assert.match(body, /<svg/, "body should contain <svg");
  assert.match(body, /passing/, "body should contain 'passing'");
  // Status color for 'passing' resolves to #4c1.
  assert.match(body, /fill="#4c1"/, "body should contain fill=\"#4c1\"");
});

test("GET /v1/badge for-the-badge uses height 28", async () => {
  const { status, body } = await getRaw(
    "/v1/badge?label=build&status=passing&style=for-the-badge",
  );
  assert.equal(status, 200);
  assert.match(body, /height="28"/, "for-the-badge should have height 28");
});

test("GET /v1/badge/presets returns >= 5 presets", async () => {
  const { status, body } = await getJson("/v1/badge/presets");
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.presets), "presets should be an array");
  assert.ok(
    body.presets.length >= 5,
    `expected >=5 presets, got ${body.presets.length}`,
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
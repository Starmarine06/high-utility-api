// Smoke test for /v1/placeholder against a local wrangler dev server.
// Exit 2 means the server isn't running.

import assert from "node:assert/strict";

const BASE = "http://127.0.0.1:8787";

try {
  await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1000) });
} catch {
  console.log("SKIP: wrangler dev not reachable");
  process.exit(2);
}

const ok = await fetch(`${BASE}/v1/placeholder?w=320&h=200&text=%3Cb%3E&bg=000&fg=fff`);
assert.equal(ok.status, 200);
assert.match(ok.headers.get("content-type"), /^image\/svg\+xml/);
const svg = await ok.text();
assert.match(svg, /width="320" height="200"/);
assert.match(svg, /&lt;b&gt;/);
assert.match(svg, /fill="#000"/);

for (const bad of ["w=0", "w=99999", "h=abc", "bg=red%22"]) {
  const res = await fetch(`${BASE}/v1/placeholder?${bad}`);
  assert.equal(res.status, 400, bad);
}
console.log("placeholder: ok");

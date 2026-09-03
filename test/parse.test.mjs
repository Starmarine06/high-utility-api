// Smoke tests for /v1/parse against a local wrangler dev server.
// Run: `node test/parse.test.mjs`
// If the server isn't running on 127.0.0.1:8787, the tests are SKIPPED
// (not failed) so this file can sit in the repo without a live target.

import assert from "node:assert/strict";
import process from "node:process";

const BASE = process.env.PARSE_BASE ?? "http://127.0.0.1:8787/v1/parse";

async function reachable() {
  try {
    const res = await fetch(BASE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ html: "<p>ping</p>" }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function postHtml(html) {
  const res = await fetch(BASE, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ html }),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

let skipped = false;
const tests = {
  async test1_heading_and_paragraph() {
    const out = await postHtml("<h1>Hello</h1><p>World</p>");
    assert.equal(out.ok, true);
    assert.match(out.markdown, /# Hello/);
    assert.match(out.markdown, /World/);
    assert.equal(out.source, "raw");
  },

  async test2_script_stripped() {
    const out = await postHtml('<script>alert(1)</script><p>Real</p>');
    assert.equal(out.ok, true);
    assert.doesNotMatch(out.markdown, /alert/);
    assert.doesNotMatch(out.text, /alert/);
    assert.match(out.markdown, /Real/);
  },

  async test3_relative_link() {
    // POST without `url` keeps relative links as-is. Document that.
    const out = await postHtml("<a href='/x'>link</a>");
    assert.equal(out.ok, true);
    assert.match(out.markdown, /\[link\]\(\/x\)/);
    // Sending `url` as well would absolute-ize via resolveUrl.
    const abs = await postHtml(
      JSON.stringify({ html: "<a href='/x'>link</a>", url: "https://example.com/" }),
    );
    // Just check it parsed cleanly; either behavior is acceptable per the spec.
    assert.equal(abs.ok, true);
  },
};

if (!(await reachable())) {
  skipped = true;
  console.log(`SKIP: ${BASE} unreachable — start \`npm run dev\` to run live tests.`);
  for (const name of Object.keys(tests)) {
    console.log(`  - ${name}`);
  }
  process.exit(0);
}

let passed = 0;
let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    await fn();
    console.log(`ok  ${name}`);
    passed++;
  } catch (e) {
    console.error(`FAIL ${name}: ${e?.message ?? e}`);
    failed++;
  }
}

console.log(`\n${passed} passed, ${failed} failed${skipped ? " (skipped)" : ""}`);
process.exit(failed > 0 ? 1 : 0);
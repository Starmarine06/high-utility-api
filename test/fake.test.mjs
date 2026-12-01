// Smoke test for /v1/fake route. Runs against `wrangler dev` on 127.0.0.1:8787.
// Usage: (1) wrangler dev in another shell, (2) node test/fake.test.mjs
//
// Verifies:
//   - count=5 returns 5 objects
//   - same (seed, type, count) yields deep-equal output (determinism)
//   - card.number starts with Visa (4xxx) or Mastercard (5xxx)
//   - fields=firstName,email projects each object to exactly those two keys

import assert from "node:assert/strict";

const BASE = "http://127.0.0.1:8787";

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`);
  assert.equal(res.status, 200, `${path} should return 200`);
  return res.json();
}

async function main() {
  // 1. count=5 returns 5 objects.
  const r1 = await getJson("/v1/fake?type=user&count=5&seed=42&locale=en");
  assert.equal(r1.ok, true, "ok should be true");
  assert.equal(r1.type, "user", "type should be user");
  assert.equal(r1.count, 5, "count should be 5");
  assert.equal(r1.locale, "en", "locale should be en");
  assert.ok(Array.isArray(r1.data), "data should be an array");
  assert.equal(r1.data.length, 5, `data.length should be 5 (got ${r1.data.length})`);
  assert.equal(r1.fields, null, "fields should be null when not provided");
  console.log(`count=5 -> data.length=${r1.data.length}`);

  // 2. Determinism — same query twice yields identical output.
  const r2 = await getJson("/v1/fake?type=user&count=5&seed=42&locale=en");
  assert.deepEqual(r2, r1, "identical seed+type+count+locale must produce deep-equal response");
  console.log("determinism: deep-equal across two requests");

  // 3. Card numbers must start with Visa (4), MC (5) or Amex (37).
  const r3 = await getJson("/v1/fake?type=card&count=3");
  assert.equal(r3.ok, true, "card.ok should be true");
  assert.equal(r3.type, "card", "card.type should be card");
  assert.equal(r3.data.length, 3, "card.data.length should be 3");
  for (const card of r3.data) {
    const n = String(card.number);
    assert.ok(/^(4|5|37)/.test(n), `card.number must start with 4, 5 or 37 (got ${n})`);
    assert.ok(n.length >= 13 && n.length <= 19, `card.number length plausible (got ${n.length})`);
  }
  console.log(`cards: prefix OK for ${r3.data.length} cards`);

  // 4. Field projection — fields=firstName,email -> exactly those two keys.
  const r4 = await getJson("/v1/fake?type=user&count=3&fields=firstName,email");
  assert.equal(r4.ok, true, "fields.ok should be true");
  assert.equal(r4.count, 3, "fields.count should be 3");
  assert.ok(Array.isArray(r4.fields) && r4.fields.length === 2, "fields echo should be 2 entries");
  assert.deepEqual(r4.fields, ["firstName", "email"], "fields echo order preserved");
  for (const obj of r4.data) {
    const keys = Object.keys(obj).sort();
    assert.deepEqual(
      keys,
      ["email", "firstName"],
      `each object should have exactly {firstName, email} (got ${JSON.stringify(keys)})`,
    );
  }
  console.log(`projection: ${r4.data.length} objects, each ${Object.keys(r4.data[0]).length} keys`);

  console.log("OK");
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
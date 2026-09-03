// Smoke test for /v1/echo route. Runs against `wrangler dev` on 127.0.0.1:8787.
// Usage: (1) wrangler dev in another shell, (2) node test/echo.test.mjs

import assert from "node:assert/strict";

const BASE = "http://127.0.0.1:8787";

async function main() {
  // 1. Create an endpoint.
  const createRes = await fetch(`${BASE}/v1/echo/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ttlSeconds: 600 }),
  });
  assert.equal(createRes.status, 200, "create should return 200");
  const created = await createRes.json();
  assert.equal(created.ok, true, "create.ok should be true");
  assert.ok(created.id && typeof created.id === "string", "create.id must be a string");
  const { id } = created;
  console.log(`created endpoint ${id} ttl=${created.ttl}`);

  // 2. Hit it: POST with body + custom header.
  const hitRes = await fetch(`${BASE}/v1/echo/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test": "yes" },
    body: JSON.stringify({ foo: "bar" }),
  });
  assert.equal(hitRes.status, 200, "hit should return 200");
  const hitJson = await hitRes.json();
  assert.equal(hitJson.ok, true, "hit.ok should be true");
  assert.equal(hitJson.id, id, "hit.id should match created id");
  assert.ok(typeof hitJson.receivedAt === "number", "receivedAt should be a number");

  // 3. Fetch logs and assert entry is present with body + headers preserved.
  const logsRes = await fetch(`${BASE}/v1/echo/${id}/logs`);
  assert.equal(logsRes.status, 200, "logs should return 200");
  const logs = await logsRes.json();
  assert.equal(logs.ok, true, "logs.ok should be true");
  assert.equal(logs.id, id, "logs.id should match");
  assert.ok(logs.count >= 1, `logs.count >= 1 (got ${logs.count})`);
  assert.ok(Array.isArray(logs.entries), "logs.entries should be an array");

  const match = logs.entries.find((e) => e.headers && e.headers["x-test"] === "yes");
  assert.ok(match, "should find an entry with x-test: yes header");
  assert.ok(
    typeof match.body === "string" && match.body.includes('"foo":"bar"'),
    `body should contain {"foo":"bar"} (got ${JSON.stringify(match.body)})`,
  );
  console.log(`logs: count=${logs.count}, body=${match.body}`);
  console.log("OK");
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exit(1);
});
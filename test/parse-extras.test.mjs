// The fallbacks and llm block of /v1/parse. Exit 2 means the dev server is off.
import assert from "node:assert/strict";

const BASE = process.env.API_BASE ?? "http://127.0.0.1:8787";

try {
  await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1000) });
} catch {
  console.log("SKIP: wrangler dev not reachable");
  process.exit(2);
}

const parse = async (html) =>
  (await fetch(`${BASE}/v1/parse`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ html }) })).json();

const next = await parse('<div id="app"></div><script id="__NEXT_DATA__" type="application/json">{"a":"A sentence that only lives in the data blob."}</script>');
assert.equal(next.fallbackUsed, "__NEXT_DATA__");
assert.match(next.markdown, /only lives in the data blob/);

const ld = await parse('<p>x</p><script type="application/ld+json">{"description":"Structured data description text here"}</script>');
assert.equal(ld.fallbackUsed, "json-ld");

const long = await parse("<h1>Title</h1>" + "<p>word word word word word word word word word word</p>".repeat(200));
assert.equal(long.fallbackUsed, null);
assert.deepEqual(long.llm.headings, ["Title"]);
assert.ok(long.llm.chunkCount > 1 && long.llm.chunks.every((c) => c.length <= 4000));
console.log("parse extras: ok");

const siblings = await parse("<p>one</p><p>two</p><div><p>three</p></div><div>four</div>");
assert.deepEqual(siblings.markdown.split(/\n+/).filter(Boolean), ["one", "two", "three", "four"]);
console.log("parse siblings: ok");

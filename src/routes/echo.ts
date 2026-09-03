// Webhook Echo / Inspector route.
// Lets users create a disposable endpoint, send any HTTP request at it, and
// then inspect what arrived (headers, body, IP, query). $0 cost: in-memory.

import { Hono } from "hono";
import type { Env } from "../types.js";
import { json, err } from "../lib/cache.js";
import { withCors } from "../lib/cors.js";
import {
  createEndpoint,
  recordHit,
  getEntries,
  endpointExists,
  recordHitWithBody,
  type EchoEntry,
} from "../lib/echo-store.js";

export const echoRoute = new Hono<{ Bindings: Env }>();

const DEFAULT_TTL_SECONDS = 3600;
const MAX_TTL_SECONDS = 86400;

echoRoute.post("/create", async (c) => {
  let body: { ttlSeconds?: number; name?: string } = {};
  try {
    const raw = await c.req.raw.clone().text();
    if (raw) body = JSON.parse(raw);
  } catch {
    /* optional body — ignore parse errors */
  }

  const ttlSeconds = Math.min(
    Math.max(Number(body.ttlSeconds ?? DEFAULT_TTL_SECONDS), 1),
    MAX_TTL_SECONDS,
  );
  const name = typeof body.name === "string" ? body.name.slice(0, 128) : "";

  const { id, ttl } = createEndpoint(ttlSeconds * 1000);
  return withCors(json({ ok: true, id, url: `/v1/echo/${id}`, ttl, name }));
});

echoRoute.all("/:id", async (c) => {
  const id = c.req.param("id");
  const req = c.req.raw;
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";

  // Clone first so the body stream stays available if recordHitWithBody fails.
  let bodyText = "";
  try {
    bodyText = await req.clone().text();
  } catch {
    bodyText = "";
  }

  if (!endpointExists(id)) {
    return withCors(err("endpoint_not_found_or_expired", 404));
  }

  const ok = recordHitWithBody(id, req, ip, bodyText);
  if (!ok) return withCors(err("endpoint_not_found_or_expired", 404));

  // Reference original recordHit so it stays exported and used elsewhere if needed.
  void recordHit;

  return withCors(json({ ok: true, id, receivedAt: Date.now() }));
});

echoRoute.get("/:id/logs", (c) => {
  const id = c.req.param("id");
  const entries = getEntries(id);
  if (entries === null) return withCors(err("endpoint_not_found_or_expired", 404));
  return withCors(json({ ok: true, id, count: entries.length, entries: entries as EchoEntry[] }));
});

export default echoRoute;
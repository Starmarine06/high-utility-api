import { Hono } from "hono";
import type { Env } from "./types.js";
import { ogRoute } from "./routes/og.js";
import { parseRoute } from "./routes/parse.js";
import { echoRoute } from "./routes/echo.js";
import { fakeRoute } from "./routes/fake.js";
import { badgeRoute } from "./routes/badge.js";
import { withCors, corsHeaders } from "./lib/cors.js";
import { json } from "./lib/cache.js";

const app = new Hono<{ Bindings: Env }>();

// CORS preflight — short-circuit with 204.
app.options("*", () => new Response(null, { status: 204, headers: corsHeaders() }));

// Root landing — quick health + index.
app.get("/", (c) =>
  withCors(
    json({
      name: "high-utility-api",
      version: "v1",
      cost: "$0/mo on Cloudflare Workers Free Tier",
      endpoints: [
        "GET  /v1/og?url=<url>",
        "POST /v1/parse         body: { url | html }",
        "POST /v1/echo/create   -> { id, url, ttl }",
        "ANY  /v1/echo/:id      logs the request",
        "GET  /v1/echo/:id/logs returns the captured requests",
        "GET  /v1/fake?seed=&count=&type=",
        "GET  /v1/badge?label=&status=&color=",
      ],
    }),
  ),
);

app.get("/health", (c) => withCors(json({ ok: true, ts: Date.now() })));

app.route("/v1/og", ogRoute);
app.route("/v1/parse", parseRoute);
app.route("/v1/echo", echoRoute);
app.route("/v1/fake", fakeRoute);
app.route("/v1/badge", badgeRoute);

// 404 + global error handler.
app.notFound((c) => withCors(json({ error: "not_found", path: c.req.path }, { status: 404 })));
app.onError((err, c) =>
  withCors(json({ error: "internal", message: String(err?.message ?? err) }, { status: 500 })),
);

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => app.fetch(req, env, ctx),
};

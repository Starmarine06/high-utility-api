import { Hono } from "hono";
import type { Env } from "./types.js";
import { ogRoute } from "./routes/og.js";
import { parseRoute } from "./routes/parse.js";
import { echoRoute } from "./routes/echo.js";
import { fakeRoute } from "./routes/fake.js";
import { badgeRoute } from "./routes/badge.js";
import { placeholderRoute } from "./routes/placeholder.js";
import { withCors, corsHeaders } from "./lib/cors.js";
import { json } from "./lib/cache.js";
import { rateLimit } from "./lib/rate-limit.js";

const app = new Hono<{ Bindings: Env }>();

// CORS preflight — short-circuit with 204 (before rate limit).
app.options("*", () => new Response(null, { status: 204, headers: corsHeaders() }));

// $0 protection: 60 req/min per IP globally, tighter on expensive fetch routes.
// Uses in-memory sliding window per isolate (no KV cost). Cloudflare edge DDoS
// is the outer layer; this is the app-level wall to stay inside 100k req/day.
app.use(
  "*",
  rateLimit({
    limit: 60,
    windowSec: 60,
    perRoute: {
      "/v1/og": 30, // outbound fetch
      "/v1/parse": 30, // outbound fetch + parsing
      "/v1/fake": 60,
      "/v1/badge": 100, // cheap SVG, higher limit for README embeds
      "/v1/echo": 60,
      "/v1/placeholder": 100,
    },
  }),
);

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
        "GET  /v1/placeholder?w=&h=&text=&bg=&fg=",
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
app.route("/v1/placeholder", placeholderRoute);

// 404 + global error handler.
app.notFound((c) => withCors(json({ error: "not_found", path: c.req.path }, { status: 404 })));
app.onError((err, c) =>
  withCors(json({ error: "internal", message: String(err?.message ?? err) }, { status: 500 })),
);

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => app.fetch(req, env, ctx),
};

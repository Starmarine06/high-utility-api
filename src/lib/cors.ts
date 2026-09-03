// Permissive CORS so the API can be called from any browser app.
// Cost: 0$. Standard preflight handling.

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS,PATCH,HEAD",
  "access-control-allow-headers": "content-type,authorization,x-requested-with",
  "access-control-max-age": "86400",
};

export function corsHeaders(): Headers {
  return new Headers(CORS_HEADERS);
}

export function withCors(res: Response): Response {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

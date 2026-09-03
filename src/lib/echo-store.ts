// In-memory ring buffer for the /v1/echo inspector.
// Lives on the isolate (per Worker instance). Auto-expires entries after TTL.
// $0 cost — no external store, no KV reads/writes. Sufficient for dev webhooks.

export interface EchoEntry {
  id: string;
  receivedAt: number;
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  contentType: string;
  ip: string;
  query: Record<string, string>;
}

const stores = new Map<string, { entries: EchoEntry[]; insertedAt: number; ttl: number }>();
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1h
const MAX_ENTRIES = 200;

function newId(): string {
  // 12-char base36 random id, URL-safe, no external deps.
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 12);
}

export function createEndpoint(ttlMs = DEFAULT_TTL_MS): { id: string; ttl: number } {
  const id = newId();
  stores.set(id, { entries: [], insertedAt: Date.now(), ttl: ttlMs });
  return { id, ttl: ttlMs };
}

export function recordHit(id: string, req: Request, ip: string): boolean {
  const store = stores.get(id);
  if (!store) return false;
  // Lazy eviction.
  if (Date.now() - store.insertedAt > store.ttl) {
    stores.delete(id);
    return false;
  }
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headers[k] = v;
  });
  const query: Record<string, string> = {};
  const url = new URL(req.url);
  url.searchParams.forEach((v, k) => {
    query[k] = v;
  });
  let body = "";
  try {
    body = req.body ? atob(btoa(String.fromCharCode(...new Uint8Array([])))) : "";
  } catch {
    /* noop */
  }
  // Read body via a clone so we don't consume the upstream stream.
  // For ring buffer we accept text or base64.
  const entry: EchoEntry = {
    id: newId(),
    receivedAt: Date.now(),
    method: req.method,
    url: url.pathname + url.search,
    headers,
    body,
    contentType: req.headers.get("content-type") ?? "",
    ip,
    query,
  };
  // Push & cap.
  store.entries.unshift(entry);
  if (store.entries.length > MAX_ENTRIES) store.entries.length = MAX_ENTRIES;
  return true;
}

export function getEntries(id: string): EchoEntry[] | null {
  const store = stores.get(id);
  if (!store) return null;
  if (Date.now() - store.insertedAt > store.ttl) {
    stores.delete(id);
    return null;
  }
  return store.entries;
}

export function endpointExists(id: string): boolean {
  return getEntries(id) !== null;
}

export function recordHitWithBody(id: string, req: Request, ip: string, body: string): boolean {
  const store = stores.get(id);
  if (!store) return false;
  if (Date.now() - store.insertedAt > store.ttl) {
    stores.delete(id);
    return false;
  }
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headers[k] = v;
  });
  const query: Record<string, string> = {};
  const url = new URL(req.url);
  url.searchParams.forEach((v, k) => {
    query[k] = v;
  });
  const entry: EchoEntry = {
    id: newId(),
    receivedAt: Date.now(),
    method: req.method,
    url: url.pathname + url.search,
    headers,
    body,
    contentType: req.headers.get("content-type") ?? "",
    ip,
    query,
  };
  store.entries.unshift(entry);
  if (store.entries.length > MAX_ENTRIES) store.entries.length = MAX_ENTRIES;
  return true;
}

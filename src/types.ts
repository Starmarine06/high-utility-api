// Type bindings for Cloudflare Worker env. Extend as new bindings are added.
export interface Env {
  CACHE: Cache;
  // Uncomment if KV is added later:
  // ECHO_STORE: KVNamespace;
}

/**
 * Cache-aside layer with a Redis backend.
 *
 * - Redis: when UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN (or Vercel's KV_REST_API_URL / KV_REST_API_TOKEN)
 *   are set, values are stored in Redis through the Upstash REST API, which works from serverless functions
 *   without holding a TCP connection. Commands are sent as JSON arrays: ["SET", key, value, "EX", ttl].
 * - Fallback: otherwise a bounded in-memory LRU store is used (per server instance).
 *
 * cached() reads the key; on a miss it calls the loader, stores the result with a TTL and returns it.
 * Writes elsewhere call invalidate() so readers never see stale data for longer than one request.
 * Cache errors fail open: the loader result is returned and the error is only logged.
 */

export interface CacheStore {
  readonly kind: "redis" | "memory";
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(keys: string[]): Promise<void>;
}

const KEY_PREFIX = "ari:";

export function createMemoryStore(maxEntries = 500, now = () => Date.now()): CacheStore {
  const entries = new Map<string, { value: string; expiresAt: number }>();
  return {
    kind: "memory",
    async get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= now()) { entries.delete(key); return null; }
      entries.delete(key); entries.set(key, entry); // move to the end: most recently used
      return entry.value;
    },
    async set(key, value, ttlSeconds) {
      entries.delete(key);
      entries.set(key, { value, expiresAt: now() + ttlSeconds * 1000 });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value as string); // evict least recently used
    },
    async del(keys) { for (const key of keys) entries.delete(key); },
  };
}

export function createRedisRestStore(url: string, token: string, fetchImpl: typeof fetch = fetch): CacheStore {
  async function command(args: (string | number)[]) {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(1_500),
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Redis ${args[0]} failed with ${response.status}`);
    const data = await response.json() as { result?: unknown; error?: string };
    if (data.error) throw new Error(`Redis ${args[0]} error: ${data.error}`);
    return data.result;
  }
  return {
    kind: "redis",
    async get(key) { const result = await command(["GET", key]); return typeof result === "string" ? result : null; },
    async set(key, value, ttlSeconds) { await command(["SET", key, value, "EX", Math.max(1, Math.round(ttlSeconds))]); },
    async del(keys) { if (keys.length) await command(["DEL", ...keys]); },
  };
}

const globalCache = globalThis as unknown as { __ariCacheStore?: CacheStore };

export function getCacheStore(): CacheStore {
  if (globalCache.__ariCacheStore) return globalCache.__ariCacheStore;
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  globalCache.__ariCacheStore = url && token ? createRedisRestStore(url.replace(/\/$/, ""), token) : createMemoryStore();
  return globalCache.__ariCacheStore;
}

/** Cache-aside read. `null`/`undefined` loader results are not cached, so a missing record is re-checked next time. */
export async function cached<T>(key: string, ttlSeconds: number, loader: () => Promise<T>, store: CacheStore = getCacheStore()): Promise<T> {
  const fullKey = KEY_PREFIX + key;
  try {
    const hit = await store.get(fullKey);
    if (hit !== null) return JSON.parse(hit) as T;
  } catch (error) {
    console.error("Cache read failed", error instanceof Error ? error.message : error);
  }
  const value = await loader();
  if (value !== null && value !== undefined) {
    try { await store.set(fullKey, JSON.stringify(value), ttlSeconds); }
    catch (error) { console.error("Cache write failed", error instanceof Error ? error.message : error); }
  }
  return value;
}

export async function invalidate(keys: string[], store: CacheStore = getCacheStore()) {
  try { await store.del(keys.map((key) => KEY_PREFIX + key)); }
  catch (error) { console.error("Cache invalidation failed", error instanceof Error ? error.message : error); }
}

export const cacheKeys = {
  agentContext: (room: string) => `agent-context:${room}`,
  ownerRoles: (userId: string) => `roles:${userId}`,
};

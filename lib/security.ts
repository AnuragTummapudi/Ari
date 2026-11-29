import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time string comparison for secrets.
 * Both values are hashed first, so the comparison time does not leak the length or the
 * position of the first differing character (a plain `===` returns early on the first mismatch).
 */
export function safeEqual(a: string | null | undefined, b: string | null | undefined) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

/** Agent → API calls carry the shared INTERNAL_API_SECRET in the x-internal-secret header. Fails closed when unset. */
export function isInternalRequest(req: Request) {
  const secret = process.env.INTERNAL_API_SECRET;
  return Boolean(secret) && safeEqual(req.headers.get("x-internal-secret"), secret);
}

/** Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`. Fails closed when CRON_SECRET is unset. */
export function isCronRequest(req: Request) {
  const secret = process.env.CRON_SECRET;
  return Boolean(secret) && safeEqual(req.headers.get("authorization"), `Bearer ${secret}`);
}

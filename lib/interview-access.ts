import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Candidate interview links carry a signed JWT (RFC 7519) using HS256 (HMAC-SHA256).
 *   header  = base64url({"alg":"HS256","typ":"JWT"})
 *   payload = base64url({"iss":"ari","aud":"ari-interview","sub":<interviewId>,"iat":..,"exp":..})
 *   token   = header.payload.base64url(HMAC_SHA256(secret, header + "." + payload))
 * Verification pins the algorithm (rejects "alg":"none" and any other alg), compares the signature in
 * constant time, then checks issuer, audience, subject and expiry.
 */
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 14;
const ISSUER = "ari";
const AUDIENCE = "ari-interview";
const CLOCK_SKEW_SECONDS = 60;
const JWT_HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");

type InterviewClaims = { iss?: unknown; aud?: unknown; sub?: unknown; iat?: unknown; exp?: unknown };

function signingKey() {
  const secret = process.env.INTERVIEW_TOKEN_SECRET || process.env.INTERNAL_API_SECRET;
  if (!secret || secret.length < 32) throw new Error("INTERVIEW_TOKEN_SECRET or INTERNAL_API_SECRET must contain at least 32 characters.");
  return secret;
}

function hmac(input: string) {
  return createHmac("sha256", signingKey()).update(input).digest();
}

function signatureMatches(signedInput: string, signature: string) {
  let expected: Buffer;
  try { expected = hmac(signedInput); } catch { return false; }
  const actual = Buffer.from(signature, "base64url");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function decodeJson<T>(part: string): T | null {
  try { return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as T; } catch { return null; }
}

/** Issue a JWT that lets the holder join one interview for 14 days. */
export function createInterviewAccessToken(interviewId: string, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const payload = Buffer.from(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: interviewId, iat, exp: iat + TOKEN_TTL_SECONDS })).toString("base64url");
  const signedInput = `${JWT_HEADER}.${payload}`;
  return `${signedInput}.${hmac(signedInput).toString("base64url")}`;
}

function verifyJwt(header: string, payload: string, signature: string, nowSeconds: number) {
  const decodedHeader = decodeJson<{ alg?: unknown; typ?: unknown }>(header);
  if (!decodedHeader || decodedHeader.alg !== "HS256" || decodedHeader.typ !== "JWT") return null; // algorithm pinning
  if (!signatureMatches(`${header}.${payload}`, signature)) return null;
  const claims = decodeJson<InterviewClaims>(payload);
  if (!claims || claims.iss !== ISSUER || claims.aud !== AUDIENCE) return null;
  if (typeof claims.sub !== "string" || !claims.sub) return null;
  if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) return null;
  if (typeof claims.iat === "number" && claims.iat > nowSeconds + CLOCK_SKEW_SECONDS) return null;
  return claims.sub;
}

/**
 * Links issued before the JWT format used `payload.signature`, signed over the payload alone.
 * They are still accepted until they expire (at most 14 days after this change), so existing invitations keep working.
 */
function verifyLegacy(payload: string, signature: string, nowSeconds: number) {
  if (!signatureMatches(payload, signature)) return null;
  const claims = decodeJson<InterviewClaims>(payload);
  return claims && typeof claims.sub === "string" && claims.sub && typeof claims.exp === "number" && claims.exp > nowSeconds ? claims.sub : null;
}

/** Returns the interview id the token grants access to, or null if it is malformed, tampered with or expired. */
export function getInterviewIdFromAccessToken(token: string | null | undefined, now = Date.now()) {
  if (!token || token.length > 2048) return null;
  const parts = token.split(".");
  const nowSeconds = Math.floor(now / 1000);
  if (parts.length === 3 && parts.every(Boolean)) return verifyJwt(parts[0], parts[1], parts[2], nowSeconds);
  if (parts.length === 2 && parts.every(Boolean)) return verifyLegacy(parts[0], parts[1], nowSeconds);
  return null;
}

export function verifyInterviewAccessToken(token: string | null | undefined, interviewId: string, now = Date.now()) {
  return getInterviewIdFromAccessToken(token, now) === interviewId;
}

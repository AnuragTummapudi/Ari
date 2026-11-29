import { createHmac } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createInterviewAccessToken, getInterviewIdFromAccessToken } from "../lib/interview-access";
import { isCronRequest, isInternalRequest, safeEqual } from "../lib/security";

const SECRET = "test-only-secret-with-at-least-32-characters";
const now = 1_800_000_000_000;
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const sign = (input: string) => createHmac("sha256", SECRET).update(input).digest("base64url");

beforeAll(() => {
  process.env.INTERNAL_API_SECRET = SECRET;
  delete process.env.INTERVIEW_TOKEN_SECRET;
});

describe("interview access JWT", () => {
  it("issues a standard three-part HS256 JWT with issuer, audience, subject and expiry", () => {
    const token = createInterviewAccessToken("interview-1", now);
    const [header, payload, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(claims).toMatchObject({ iss: "ari", aud: "ari-interview", sub: "interview-1", iat: now / 1000, exp: now / 1000 + 14 * 24 * 3600 });
    expect(signature).toBe(sign(`${header}.${payload}`));
  });

  it("rejects alg=none, a different algorithm, wrong audience and tampered claims", () => {
    const claims = { iss: "ari", aud: "ari-interview", sub: "interview-1", iat: now / 1000, exp: now / 1000 + 60 };
    const none = `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.x`;
    expect(getInterviewIdFromAccessToken(none, now)).toBeNull();
    const hs512Input = `${b64({ alg: "HS512", typ: "JWT" })}.${b64(claims)}`;
    expect(getInterviewIdFromAccessToken(`${hs512Input}.${sign(hs512Input)}`, now)).toBeNull();
    const wrongAudInput = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ ...claims, aud: "other-app" })}`;
    expect(getInterviewIdFromAccessToken(`${wrongAudInput}.${sign(wrongAudInput)}`, now)).toBeNull();
    const [header, , signature] = createInterviewAccessToken("interview-1", now).split(".");
    expect(getInterviewIdFromAccessToken(`${header}.${b64({ ...claims, sub: "interview-2" })}.${signature}`, now)).toBeNull();
  });

  it("still accepts unexpired links issued in the legacy two-part format", () => {
    const payload = b64({ sub: "interview-legacy", exp: now / 1000 + 60 });
    expect(getInterviewIdFromAccessToken(`${payload}.${sign(payload)}`, now)).toBe("interview-legacy");
    expect(getInterviewIdFromAccessToken(`${payload}.${sign(payload)}`, now + 61_000)).toBeNull();
  });
});

describe("service authentication", () => {
  it("compares secrets in constant time and fails closed when unset", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("", "")).toBe(false);
    expect(isInternalRequest(new Request("http://x", { headers: { "x-internal-secret": SECRET } }))).toBe(true);
    expect(isInternalRequest(new Request("http://x", { headers: { "x-internal-secret": "wrong" } }))).toBe(false);
    delete process.env.CRON_SECRET;
    expect(isCronRequest(new Request("http://x", { headers: { authorization: "Bearer " } }))).toBe(false);
    process.env.CRON_SECRET = "cron-secret";
    expect(isCronRequest(new Request("http://x", { headers: { authorization: "Bearer cron-secret" } }))).toBe(true);
  });
});

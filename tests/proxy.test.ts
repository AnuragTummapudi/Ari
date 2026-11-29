import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "../proxy";

beforeAll(() => {
  process.env.INTERNAL_API_SECRET = "test-only-secret-with-at-least-32-characters";
  process.env.CRON_SECRET = "cron-secret";
});

const request = (path: string, headers: Record<string, string> = {}) => new NextRequest(new URL(path, "http://localhost"), { headers });

describe("proxy (middleware)", () => {
  it("blocks agent routes without the internal secret before they reach the handler", async () => {
    const blocked = proxy(request("/api/agent/context?room=r"));
    expect(blocked.status).toBe(401);
    expect(blocked.headers.get("x-request-id")).toBeTruthy();
    const allowed = proxy(request("/api/agent/context?room=r", { "x-internal-secret": process.env.INTERNAL_API_SECRET! }));
    expect(allowed.headers.get("x-middleware-next")).toBe("1");
  });

  it("requires the cron bearer secret for scheduled jobs", () => {
    expect(proxy(request("/api/cron/cleanup")).status).toBe(401);
    expect(proxy(request("/api/cron/cleanup", { authorization: "Bearer cron-secret" })).headers.get("x-middleware-next")).toBe("1");
  });

  it("rejects oversized bodies with 413 and adds security headers to passed requests", () => {
    expect(proxy(request("/api/roles", { "content-length": String(5 * 1024 * 1024) })).status).toBe(413);
    const passed = proxy(request("/api/roles", { "x-request-id": "req-12345678" }));
    expect(passed.headers.get("x-request-id")).toBe("req-12345678");
    expect(passed.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

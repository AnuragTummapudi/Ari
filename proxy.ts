import { NextResponse, type NextRequest } from "next/server";
import { safeEqual } from "@/lib/security";

/**
 * Proxy (Next.js 16's name for middleware). Runs on the Node.js runtime before any /api route handler and
 * applies the cross-cutting rules in one place:
 *   1. Request id: every request gets an x-request-id (kept if a valid one was sent) for log correlation.
 *   2. Body-size limit: requests whose Content-Length is over the route's limit get 413 before any body is read.
 *   3. Service authentication: /api/agent/* and /api/integrity need the internal secret, /api/cron/* needs the
 *      cron secret. Bad credentials get 401 here, so the request never reaches the handler.
 *   4. Security headers on every API response.
 * These are fast, optimistic checks only. Each route still authenticates and authorizes on its own (ownership
 * checks need the database), so a mistake in the matcher can never expose data: defence in depth.
 */

const MB = 1024 * 1024;

function bodyLimitFor(pathname: string) {
  if (pathname === "/api/resume/parse") return 11 * MB;      // multipart resume upload (10 MB file + form overhead)
  if (pathname === "/api/agent/resume-chunks") return 2 * MB; // up to 200 chunks with 384-number embeddings
  return 256 * 1024;
}

function requiredCredential(pathname: string, request: NextRequest): { ok: boolean } | null {
  if (pathname.startsWith("/api/agent/") || pathname === "/api/integrity") {
    const secret = process.env.INTERNAL_API_SECRET;
    return { ok: Boolean(secret) && safeEqual(request.headers.get("x-internal-secret"), secret) };
  }
  if (pathname.startsWith("/api/cron/")) {
    const secret = process.env.CRON_SECRET;
    return { ok: Boolean(secret) && safeEqual(request.headers.get("authorization"), `Bearer ${secret}`) };
  }
  return null; // session, candidate-token and public routes authenticate inside the handler
}

function withSecurityHeaders(response: NextResponse, requestId: string) {
  response.headers.set("x-request-id", requestId);
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const incomingId = request.headers.get("x-request-id");
  const requestId = incomingId && /^[\w-]{8,64}$/.test(incomingId) ? incomingId : crypto.randomUUID();

  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > bodyLimitFor(pathname)) {
    return withSecurityHeaders(NextResponse.json({ error: "Request body is too large" }, { status: 413 }), requestId);
  }

  const credential = requiredCredential(pathname, request);
  if (credential && !credential.ok) {
    return withSecurityHeaders(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), requestId);
  }

  // Forward the request id to the route handler as a request header.
  const headers = new Headers(request.headers);
  headers.set("x-request-id", requestId);
  return withSecurityHeaders(NextResponse.next({ request: { headers } }), requestId);
}

export const config = {
  matcher: ["/api/:path*"],
};

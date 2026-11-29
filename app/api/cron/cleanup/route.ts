import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { isCronRequest } from "@/lib/security";
import { pruneSessions } from "@/lib/analytics/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ABANDONED_AFTER_HOURS = 6;
const RATE_LIMIT_GRACE_MS = 60_000;
const ANALYTICS_RETENTION_DAYS = 365;

/**
 * Daily maintenance job, scheduled by Vercel Cron (vercel.json → "crons"). Vercel calls this with
 * `Authorization: Bearer <CRON_SECRET>`; any other caller gets 401. Each step is idempotent, so a
 * retried or duplicated run is harmless.
 *  1. Delete expired RateLimit rows (the limiter resets rows in place but never deletes them).
 *  2. Mark interviews stuck IN_PROGRESS for more than 6 hours as INCOMPLETE (tab closed without "End interview").
 *  3. Prune MongoDB analytics sessions older than a year, when analytics is enabled.
 */
export async function GET(req: Request) {
  if (!isCronRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const startedAt = Date.now();
  try {
    const now = new Date();
    const [rateLimits, abandoned] = await Promise.all([
      prisma.rateLimit.deleteMany({ where: { resetAt: { lt: new Date(now.getTime() - RATE_LIMIT_GRACE_MS) } } }),
      prisma.interview.updateMany({
        where: { status: "IN_PROGRESS", updatedAt: { lt: new Date(now.getTime() - ABANDONED_AFTER_HOURS * 60 * 60 * 1000) } },
        data: { status: "INCOMPLETE" },
      }),
    ]);
    const analyticsSessions = await pruneSessions(ANALYTICS_RETENTION_DAYS).catch((error) => {
      console.error("Analytics pruning failed", error instanceof Error ? error.message : error);
      return 0;
    });
    const summary = { rateLimitRowsDeleted: rateLimits.count, interviewsMarkedIncomplete: abandoned.count, analyticsSessionsPruned: analyticsSessions, durationMs: Date.now() - startedAt };
    console.info(JSON.stringify({ event: "cron_cleanup", ...summary }));
    return NextResponse.json(summary);
  } catch (error) {
    console.error("Cleanup job failed", error);
    return NextResponse.json({ error: "Cleanup failed" }, { status: 503 });
  }
}

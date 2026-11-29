import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { isInternalRequest } from "@/lib/security";
import { internalIntegrityEventSchema, parseJsonBody } from "@/lib/validation";
import { recordSessionEvent } from "@/lib/analytics/store";

export const runtime = "nodejs";

// Agent → API: record an integrity event. Same storage as the candidate route, authenticated by the internal secret.
export async function POST(req: Request) {
  if (!isInternalRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = await parseJsonBody(req, internalIntegrityEventSchema);
  if (!parsed.ok) return parsed.response;
  const { interviewId, event, at, durationMs } = parsed.data;
  try {
    const row = await prisma.interview.findUnique({ where: { id: interviewId } });
    if (!row) return NextResponse.json({ error: "Interview not found" }, { status: 404 });
    const list = Array.isArray(row.integrityEvents) ? row.integrityEvents : [];
    const entry = { event, at: at || new Date().toISOString(), durationMs };
    await prisma.interview.update({ where: { id: interviewId }, data: { integrityEvents: [...list, entry].slice(-100) } });
    await recordSessionEvent(
      { interviewId, roleId: row.roleId, candidateId: row.candidateId, isPractice: row.isPractice, status: row.status },
      { type: event, at: new Date(entry.at), durationMs },
    );
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Integrity event persistence failed", error);
    return NextResponse.json({ error: "Could not save integrity event" }, { status: 503 });
  }
}

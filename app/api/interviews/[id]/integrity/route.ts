import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyInterviewAccessToken } from "@/lib/interview-access";
import { integrityEventSchema, parseJsonBody } from "@/lib/validation";
import { recordSessionEvent } from "@/lib/analytics/store";

export const runtime = "nodejs";

// Candidate browser → API: log a tab switch or camera event. Context for reviewers only, never scored.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!verifyInterviewAccessToken(req.headers.get("x-interview-access"), id)) return NextResponse.json({ error: "Interview access expired" }, { status: 401 });
  const parsed = await parseJsonBody(req, integrityEventSchema);
  if (!parsed.ok) return parsed.response;
  const { event, at, durationMs } = parsed.data;
  try {
    const interview = await prisma.interview.findUnique({ where: { id } });
    if (!interview) return NextResponse.json({ error: "Interview not found" }, { status: 404 });
    const previous = Array.isArray(interview.integrityEvents) ? interview.integrityEvents : [];
    const entry = { event, at: at || new Date().toISOString(), durationMs };
    await prisma.interview.update({ where: { id }, data: { integrityEvents: [...previous, entry].slice(-100) } });
    await recordSessionEvent(
      { interviewId: id, roleId: interview.roleId, candidateId: interview.candidateId, isPractice: interview.isPractice, status: interview.status },
      { type: event, at: new Date(entry.at), durationMs },
    );
    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (error) {
    console.error("Integrity event persistence failed", error);
    return NextResponse.json({ error: "Could not save event" }, { status: 503 });
  }
}

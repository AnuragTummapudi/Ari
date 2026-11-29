import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { nextStage, STAGES, type InterviewStage } from "@/lib/interview";
import { isInternalRequest } from "@/lib/security";
import { parseJsonBody, transcriptTurnSchema } from "@/lib/validation";

export const runtime = "nodejs";

// Agent → API: persist one confirmed (final) transcript turn and advance the interview stage.
export async function POST(req: Request) {
  if (!isInternalRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = await parseJsonBody(req, transcriptTurnSchema);
  if (!parsed.ok) return parsed.response;
  const { room, speaker, text, startedAt } = parsed.data; // text is already sanitized and length-capped
  try {
    const interview = await prisma.interview.findUnique({ where: { roomName: room }, include: { turns: { select: { speaker: true, stage: true } } } });
    if (!interview) return NextResponse.json({ error: "Interview not found" }, { status: 404 });
    const turnStage = (STAGES.includes(interview.stage as InterviewStage) ? interview.stage : "opening") as InterviewStage;
    const priorAnswers = interview.turns.filter((t) => t.speaker === "CANDIDATE" && t.stage === turnStage).length;
    const next = speaker === "CANDIDATE" ? nextStage(turnStage, priorAnswers + 1) : turnStage;
    const coverage = Array.isArray(interview.coverage) ? interview.coverage as string[] : [];
    const [turn] = await prisma.$transaction([
      prisma.turn.create({ data: { interviewId: interview.id, speaker, text, stage: turnStage, skillTags: [], startedAt: startedAt ? new Date(startedAt) : new Date(), final: true } }),
      prisma.interview.update({ where: { id: interview.id }, data: { status: "IN_PROGRESS", stage: next, ...(speaker === "CANDIDATE" ? { coverage: Array.from(new Set([...coverage, turnStage])) } : {}) } }),
    ]);
    return NextResponse.json({
      id: turn.id,
      speaker: turn.speaker,
      text: turn.text,
      stage: next,
      stageIndex: Math.min(Math.max(STAGES.indexOf(next), 0), 5),
      startedAt: turn.startedAt.toISOString(),
    }, { status: 201 });
  } catch (error) {
    console.error("Transcript persistence failed", error);
    return NextResponse.json({ error: "Transcript persistence failed" }, { status: 503 });
  }
}

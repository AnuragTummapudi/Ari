import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { isInternalRequest } from "@/lib/security";
import { cacheKeys, cached } from "@/lib/cache";

export const runtime = "nodejs";

const CONTEXT_TTL_SECONDS = 300;

// Agent → API: interview context for the agent's system prompt, looked up by LiveKit room name.
export async function GET(req: Request) {
  if (!isInternalRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const room = new URL(req.url).searchParams.get("room");
  if (!room || room.length > 128) return NextResponse.json({ error: "Room is required" }, { status: 400 });
  try {
    // Cache-aside: a reconnecting or re-dispatched agent reads the same context again within minutes.
    // PATCH /api/interviews/:id invalidates this key when the resume or consent changes.
    const context = await cached(cacheKeys.agentContext(room), CONTEXT_TTL_SECONDS, async () => {
      const interview = await prisma.interview.findUnique({ where: { roomName: room }, include: { role: true, candidate: true } });
      if (!interview) return null;
      return {
        interviewId: interview.id,
        role: interview.role.title,
        requirements: interview.role.requirements,
        rubric: interview.role.rubric,
        blueprint: interview.blueprint,
        resumeClaims: interview.candidate.resumeClaims,
        resumeText: interview.candidate.resumeText || "",
      };
    });
    if (!context) return NextResponse.json({ error: "Interview not found" }, { status: 404 });
    return NextResponse.json(context);
  } catch (error) {
    console.error("Agent context lookup failed", error);
    return NextResponse.json({ error: "Context lookup failed" }, { status: 503 });
  }
}

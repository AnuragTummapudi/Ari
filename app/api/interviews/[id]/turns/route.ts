import { NextResponse } from "next/server";
import { rateLimit } from "@/lib/rate-limit";
import { prisma } from "@/lib/prisma";
import { fallbackFollowUp, nextStage, questionForStage, STAGES, type InterviewStage } from "@/lib/interview";
import { verifyInterviewAccessToken } from "@/lib/interview-access";
import { candidateAnswerSchema, parseJsonBody } from "@/lib/validation";
import { UNTRUSTED_DATA_RULE, sanitizeForPrompt, wrapUntrusted } from "@/lib/sanitize";
import { SEARCH_RESUME_TOOL, runToolLoop, searchResumeText, type CallModel, type ChatMessage } from "@/lib/llm-tools";

export const runtime = "nodejs";

// Text fallback for the interview: save the candidate's typed answer and generate Ari's next question.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const limited = await rateLimit(req, "turns", 40, 60);
  if (limited) return limited;
  const { id } = await params;
  // Authenticate before touching the database, so unauthenticated callers learn nothing about which ids exist.
  if (!verifyInterviewAccessToken(req.headers.get("x-interview-access"), id)) return NextResponse.json({ error: "Interview access expired. Reopen your invitation link." }, { status: 401 });
  const parsed = await parseJsonBody(req, candidateAnswerSchema);
  if (!parsed.ok) return parsed.response;
  const text = parsed.data.text;
  try {
    const interview = await prisma.interview.findUnique({ where: { id }, include: { turns: { orderBy: { startedAt: "asc" } }, role: true, candidate: true } });
    if (!interview) return NextResponse.json({ error: "Interview not found" }, { status: 404 });
    if (interview.status === "COMPLETED") return NextResponse.json({ error: "This interview is already complete." }, { status: 410 });
    const current = stageFor(interview.stage);
    const priorAnswers = interview.turns.filter((t) => t.speaker === "CANDIDATE" && t.stage === current).length;
    const followingStage = nextStage(current, priorAnswers + 1);
    const blueprint = interview.blueprint as { coreQuestions?: string[]; personalizedProjectProbes?: string[] | string } | null;
    const coreQuestions = blueprint?.coreQuestions || [];
    const probes = blueprint?.personalizedProjectProbes;
    const projectClaims = Array.isArray(probes) ? probes : typeof probes === "string" ? [probes] : [];
    const nextStageQuestion = followingStage === current ? null : questionForStage(followingStage, coreQuestions, projectClaims);
    const instruction = nextStageQuestion
      ? `Move to the ${followingStage} stage and ask this stage question, keeping its intent: ${nextStageQuestion}`
      : `Ask one concise follow-up in the ${current} stage. Clarify ambiguity or probe the candidate's personal ownership. This is answer ${priorAnswers + 1} of at most 3 for this stage (one core question and no more than two follow-ups).`;
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: [
          "You are Ari, a thoughtful and concise professional interviewer. Ask exactly one question and never score the candidate during the interview.",
          `Role: ${interview.role.title}. Role requirements: ${JSON.stringify(interview.role.requirements)}.`,
          `Current stage: ${current}. ${instruction}`,
          "Before asking about a specific project, skill or claim, call search_resume to read what the candidate actually wrote, and ground the question in it.",
          UNTRUSTED_DATA_RULE,
        ].join("\n"),
      },
      { role: "user", content: `Candidate answer:\n${wrapUntrusted("answer", text)}` },
    ];
    const question = await runToolLoop({
      messages,
      tools: [SEARCH_RESUME_TOOL],
      executors: {
        search_resume: ({ query }) => {
          const passages = searchResumeText(interview.candidate.resumeText, typeof query === "string" ? query : "");
          return passages.length ? wrapUntrusted("resume", passages.map((p) => `- ${p}`).join("\n")) : "No matching resume passages were found.";
        },
      },
      callModel: callSarvam,
      onToolCall: (name, args) => console.info(JSON.stringify({ event: "tool_call", route: "turns", name, query: String(args.query ?? "").slice(0, 80) })),
    }).catch((error) => { console.error("Interview LLM unavailable", error instanceof Error ? error.message : error); return null; })
      || nextStageQuestion || fallbackFollowUp(text, current);
    const coverage = Array.isArray(interview.coverage) ? interview.coverage as string[] : [];
    const [answer, ari] = await prisma.$transaction([
      prisma.turn.create({ data: { interviewId: id, speaker: "CANDIDATE", text, stage: current, skillTags: tagsFor(current) } }),
      prisma.turn.create({ data: { interviewId: id, speaker: "ARI", text: question, stage: followingStage, skillTags: tagsFor(followingStage) } }),
      prisma.interview.update({ where: { id }, data: { status: "IN_PROGRESS", stage: followingStage, coverage: Array.from(new Set([...coverage, current])) } }),
    ]);
    return NextResponse.json({
      answer: { id: answer.id, speaker: answer.speaker, text: answer.text, stage: answer.stage, skillTags: answer.skillTags, startedAt: answer.startedAt },
      turn: { id: ari.id, speaker: ari.speaker, text: ari.text, stage: ari.stage, skillTags: ari.skillTags, startedAt: ari.startedAt },
      stageIndex: STAGES.indexOf(followingStage),
    });
  } catch (error) {
    console.error("Turn persistence failed", error);
    return NextResponse.json({ error: "Could not save this confirmed transcript turn." }, { status: 503 });
  }
}

function stageFor(stage: string): InterviewStage { return STAGES.includes(stage as InterviewStage) ? stage as InterviewStage : "opening"; }

function tagsFor(stage: InterviewStage) {
  const tags: Record<string, string[]> = { product: ["Product thinking"], technical: ["Technical depth"], ownership: ["Ownership", "Communication"], candidate_questions: ["Communication"] };
  return tags[stage] || ["Communication"];
}

// One chat-completions call to Sarvam (OpenAI-compatible). Tools are offered only when the loop allows them.
const callSarvam: CallModel = async (messages, { tools, toolChoice }) => {
  const key = process.env.SARVAM_API_KEY;
  if (!key) throw new Error("SARVAM_API_KEY missing");
  const base = process.env.SARVAM_LLM_BASE_URL || "https://api.sarvam.ai/v1";
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-subscription-key": key },
    signal: AbortSignal.timeout(12_000),
    body: JSON.stringify({
      model: process.env.SARVAM_INTERVIEW_MODEL || "sarvam-105b-conversations",
      messages,
      ...(tools?.length ? { tools, tool_choice: toolChoice } : {}),
      max_tokens: 160,
      temperature: 0.4,
    }),
  });
  if (!res.ok) throw new Error(`Sarvam ${res.status}`);
  const data = await res.json();
  const message = data.choices?.[0]?.message ?? {};
  const content = typeof message.content === "string" ? sanitizeForPrompt(message.content, 600).replace(/^"|"$/g, "") : null;
  return { content, tool_calls: Array.isArray(message.tool_calls) ? message.tool_calls : undefined };
};

import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeText } from "./sanitize";

/**
 * Request-body schemas (zod). Every schema describes the exact shape a route accepts, with types, lengths
 * and allowed values. Free text is passed through sanitizeText as part of parsing, so handlers only ever
 * see clean data. Unknown keys are stripped by z.object, which also blocks mass-assignment of extra fields.
 */

const cleanText = (max: number) => z.string().max(max * 2).transform((value) => sanitizeText(value, max));
const requiredText = (max: number) => cleanText(max).refine((value) => value.length > 0, "Must not be empty");
const optionalText = (max: number) => cleanText(max).optional();

export const INTEGRITY_EVENTS = ["tab_hidden", "camera_unavailable", "face_absent", "multiple_faces"] as const;

export const integrityEventSchema = z.object({
  event: z.enum(INTEGRITY_EVENTS),
  at: z.iso.datetime().optional(),
  durationMs: z.coerce.number().int().min(0).max(24 * 60 * 60 * 1000).optional().default(0),
});

export const internalIntegrityEventSchema = integrityEventSchema.extend({
  interviewId: z.string().min(1).max(64),
});

export const transcriptTurnSchema = z.object({
  room: z.string().min(1).max(128),
  speaker: z.enum(["ARI", "CANDIDATE"]),
  text: requiredText(8_000),
  startedAt: z.iso.datetime({ offset: true }).optional(),
});

export const candidateAnswerSchema = z.object({
  text: requiredText(4_000),
});

export const createRoleSchema = z.object({
  title: requiredText(160),
  department: optionalText(120).default(""),
  level: optionalText(80).default(""),
  description: requiredText(8_000),
  requirements: z.array(requiredText(300)).max(50).optional().default([]),
  rubric: z.array(z.string().max(200)).max(20)
    .transform((items) => items.map((item) => sanitizeText(item, 100)).filter(Boolean))
    .refine((items) => items.length > 0, "Add at least one rubric skill"),
  blueprint: z.object({
    coreQuestions: z.array(requiredText(600)).min(1).max(20),
    personalizedProjectProbes: optionalText(2_000),
    timeBudgetMinutes: z.coerce.number().int().min(1).max(240).optional(),
    followUpLimit: z.coerce.number().int().min(0).max(5).optional(),
  }),
});

export const createInterviewSchema = z.object({
  practice: z.boolean().optional().default(false),
  name: optionalText(120),
  email: z.string().trim().max(254).optional()
    .transform((value) => value || undefined)
    .pipe(z.email("Enter a valid candidate email").optional()),
  roleTitle: requiredText(160),
  passcode: z.string().max(64).optional(),
  profileResumeId: z.string().max(64).optional(),
  resumeText: optionalText(24_000),
  resumeStorageKey: z.string().max(300).optional(),
  consent: z.record(z.string(), z.union([z.boolean(), z.number(), z.string().max(64)])).optional(),
});

export const profileUpdateSchema = z.object({
  targetRole: z.string().max(400).transform((value) => sanitizeText(value, 400)).optional(),
  preferredResumeId: z.string().min(1).max(64).optional(),
});

type ParseResult<T> = { ok: true; data: T } | { ok: false; response: NextResponse };

/** Validate an already-parsed value; on failure build a 400 response listing each invalid field. */
export function validate<T extends z.ZodType>(schema: T, value: unknown): ParseResult<z.infer<T>> {
  const result = schema.safeParse(value);
  if (result.success) return { ok: true, data: result.data };
  const issues = result.error.issues.slice(0, 10).map((issue) => ({ field: issue.path.join(".") || "body", message: issue.message }));
  return { ok: false, response: NextResponse.json({ error: `Invalid request: ${issues[0].field} — ${issues[0].message}`, issues }, { status: 400 }) };
}

/** Read a JSON request body and validate it. Malformed JSON and schema failures both return 400. */
export async function parseJsonBody<T extends z.ZodType>(req: Request, schema: T): Promise<ParseResult<z.infer<T>>> {
  let body: unknown;
  try { body = await req.json(); }
  catch { return { ok: false, response: NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }) }; }
  return validate(schema, body);
}

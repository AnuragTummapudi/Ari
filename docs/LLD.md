# Ari — Low-Level Design

Related: [PRD](./PRD.md) · [High-Level Design](./HLD.md)

## 1. Source layout

```
proxy.ts                       → Next.js 16 Proxy (middleware) for /api/* (section 4.7)
app/
  page.tsx                     → renders <AriWorkspace/>
  auth/sign-in/page.tsx        → Neon Auth sign-in
  reports/[id]/page.tsx        → server-rendered interview report (section 4.12)
  api/                         → REST route handlers (section 3)
  api/cron/cleanup/route.ts    → daily scheduled job (section 4.11)
  api/analytics/roles/[id]     → MongoDB role analytics (section 4.14)
components/
  ari-workspace.tsx            → app shell, view switching, all dashboards and forms
  ari-voice-router.tsx         → LiveKit room, mic/cam, captions, agent state
  ari-avatar.tsx               → TalkingHead 3D avatar + HeadAudio lip-sync
  auth-account.tsx / auth-client.ts
lib/
  prisma.ts                    → PrismaClient singleton
  auth.ts                      → Neon Auth + getAriUser()
  interview.ts                 → stage machine, fallback questions, citation validation
  interview-access.ts          → candidate access JWT (HS256) issue + verify
  passcode.ts                  → scrypt passcode hashing
  security.ts                  → constant-time secret checks (internal + cron)
  validation.ts                → zod request schemas + parseJsonBody/validate
  sanitize.ts                  → control-char stripping, prompt delimiters
  llm-tools.ts                 → tool definitions + chat→tool→chat loop
  cache.ts                     → cache-aside over Redis REST / in-memory LRU
  async.ts                     → sleep, withTimeout, retry with backoff
  realtime.ts                  → validated LiveKit data-channel protocol
  analytics/model.ts|pipelines.ts|store.ts → MongoDB schema, aggregations, CRUD
  rate-limit.ts                → Postgres fixed-window limiter
  rag.ts                       → embedding validation (toVectorLiteral)
  resume-storage.ts            → S3 put/delete for resume files
  speaking.ts                  → SpeakingGate (RMS voice-activity hysteresis)
agent/
  worker.py                    → LiveKit agent entrypoint, AriInterviewer
  sarvam_realtime_stt.py       → streaming STT plugin over WebSocket
prisma/schema.prisma + migrations/
tests/                         → vitest unit tests
```

## 2. Database schema

### 2.1 Tables

| Table | Key columns | Notes |
| --- | --- | --- |
| `Role` | `id` PK (cuid), `title`, `department`, `level`, `description`, `requirements` JSONB, `rubric` JSONB, `blueprint` JSONB, `ownerId` | `ownerId` is null for shared practice roles. Index `(ownerId)` |
| `Candidate` | `id` PK, `name`, `email` UNIQUE, `resumeText`, `resumeClaims` JSONB, `resumeStorageKey` | |
| `Interview` | `id` PK, `roleId` FK→Role, `candidateId` FK→Candidate, `status` enum, `stage`, `coverage`, `blueprint`, `consent`, `integrityEvents` JSONB, `roomName` UNIQUE, `isPractice` | Indexes `(roleId, status)` and `(candidateId)` |
| `Turn` | `id` PK, `interviewId` FK→Interview **CASCADE**, `speaker` enum(ARI, CANDIDATE), `text`, `stage`, `skillTags`, `startedAt`, `endedAt`, `final` | Index `(interviewId, startedAt)` |
| `Report` | `id` PK, `interviewId` FK UNIQUE **CASCADE** (1:1), `findings`, `summary`, `improvementPlan`, `reviewerOverrides` | |
| `UserProfile` | `userId` PK, `targetRole`, `preferredResumeId` | |
| `ResumeChunk` | `id` PK, `interviewId` FK→Interview **CASCADE**, `position`, `content`, `embedding vector(384)` | Index `(interviewId)`; HNSW index on `embedding` with `vector_cosine_ops` |
| `RateLimit` | `key` PK (`bucket:ip`), `count`, `resetAt` | One row per client and bucket |
| `UserResume` | `id` PK, `userId`, `fileName`, `storageKey` UNIQUE, `text`, `claims` | Index `(userId, createdAt)` |

`Interview.passcodeHash` (nullable) holds `scrypt$<salt>$<hash>` for protected invitations.

`InterviewStatus`: `INVITED → READY → IN_PROGRESS → COMPLETED | INCOMPLETE`.

### 2.2 Design decisions

- **Normalized core, JSONB at the edges.** Entities with identity and relations (Role, Candidate, Interview, Turn, Report) are separate tables joined by foreign keys. Rubric, blueprint, findings and integrity events change shape per role or model version, so they are stored as JSONB and not as extra tables.
- **Cascade deletes** keep Turn and Report from being orphaned when an interview is removed.
- **Unique `roomName`** gives the agent a lookup key: room → interview.

### 2.3 Representative queries (Prisma → SQL)

```ts
// Roles with interview counts (LEFT JOIN + COUNT … GROUP BY)
prisma.role.findMany({ where: { ownerId }, orderBy: { createdAt: "desc" },
  include: { _count: { select: { interviews: true } } } });

// Interviews visible to a hiring user (JOIN Role, filter on Role.ownerId)
prisma.interview.findMany({ where: { role: { ownerId } }, orderBy: { createdAt: "desc" },
  include: { role: true, candidate: true } });

// Report input (JOIN Role, Candidate, Turn filtered and ordered)
prisma.interview.findUnique({ where: { id }, include: { role: true, candidate: true,
  turns: { where: { final: true }, orderBy: { startedAt: "asc" } }, report: true } });
```

Writes that must succeed or fail together use `prisma.$transaction([...])`. Examples: saving a candidate answer plus Ari's reply plus the stage update, saving a resume and its profile pointer, and deleting a resume and re-pointing the preferred resume.

## 3. REST API

All handlers use the `nodejs` runtime and return JSON `{ error: string }` on failure.

| Method | Path | Auth | Purpose | Success | Errors |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/roles` | session | List owner's roles with counts (cached 60 s) | 200 | 401 |
| POST | `/api/roles` | session | Create a role (zod `createRoleSchema`) | 201 | 400, 401 |
| GET | `/api/interviews` | session | List interviews for owned roles | 200 | 401 |
| POST | `/api/interviews` | session or practice | Create interview + access token | 201 | 400, 401, 404, 503 |
| GET | `/api/interviews/:id` | access token / owner | Interview with turns | 200 | 401, 404 |
| PATCH | `/api/interviews/:id` | access token / owner | Status, consent, reviewer overrides | 200 | 400, 401, 404, 410 |
| POST | `/api/interviews/:id/turns` | access token | Text fallback turn + next question (LLM tool calling) | 200 | 400, 401, 404, 410, 429 |
| POST | `/api/interviews/:id/integrity` | access token | Append integrity event | 200 | 400, 401, 404 |
| GET | `/api/interviews/:id/report` | access token / owner | Generate or fetch report | 200 | 401, 404, 422, 503 |
| POST | `/api/livekit/token` | access token | LiveKit participant JWT | 200 | 400, 401, 404 |
| POST | `/api/livekit/dispatch` | access token | Dispatch agent to room | 200 | 401, 404, 503 |
| POST | `/api/livekit/end` | access token | Delete room, finalize status | 200 | 401, 404 |
| GET | `/api/agent/context?room=` | internal secret | Context for agent prompt | 200 | 400, 401, 404 |
| POST | `/api/agent/transcript` | internal secret | Persist final turn | 201 | 400, 401, 404 |
| POST | `/api/agent/resume-chunks` | internal secret | Replace the interview's embedded resume chunks | 201 | 400, 401, 404, 422, 503 |
| POST | `/api/agent/resume-search` | internal secret | Top-k resume chunks by cosine similarity | 200 | 400, 401, 503 |
| POST | `/api/integrity` | internal secret | Agent-reported integrity event | 200 | 401, 404 |
| POST | `/api/resume/parse` | optional session | Upload + extract resume (multipart) | 200 | 400, 401, 409, 413, 415, 422, 503 |
| GET / PATCH | `/api/profile` | session | Profile + resumes | 200 | 401 |
| DELETE | `/api/profile/resumes/:id` | session | Remove resume + storage object | 200 | 401, 404 |
| GET | `/api/analytics/roles/:id` | session (owner) | MongoDB aggregations for a role | 200 | 401, 404, 503 |
| GET | `/api/cron/cleanup` | cron secret | Daily maintenance job | 200 | 401, 503 |
| GET | `/reports/:id` (page) | session (owner) | Server-rendered report HTML | 200 | 307 → sign-in, 404 |
| * | `/api/auth/[...path]` | — | Neon Auth handler | — | — |

Every JSON body is validated with a zod schema from `lib/validation.ts` before the handler runs; failures return 400 with `{ error, issues: [{ field, message }] }`. Before any handler, `proxy.ts` may return 401 (service routes) or 413 (body too large).

## 4. Module design

### 4.1 Interview stage machine — `lib/interview.ts`

```
opening ──(any)──▶ product ──(≥3 answers)──▶ technical ──(≥3)──▶ ownership ──(≥3)──▶ candidate_questions ──(≥1)──▶ complete
```

- `nextStage(stage, answerCount)` is a pure function, unit tested.
- `questionForStage(stage, coreQuestions, projectClaims)` picks the blueprint question. The ownership stage quotes the first resume claim back to the candidate.
- `fallbackFollowUp(text, stage)` is a deterministic probe used when the LLM is unavailable: it asks for a concrete example if the answer is short, and asks about personal ownership if the answer says "we" or "team".
- `validateCitations(findings, candidateTurnIds)` removes any `supportingTurnId` not in the set and marks the finding `insufficientEvidence` if no citation is left.

### 4.2 Candidate access token — `lib/interview-access.ts`

The candidate link carries a JWT (RFC 7519), signed with HS256.

```
header  = base64url({"alg":"HS256","typ":"JWT"})
payload = base64url({"iss":"ari","aud":"ari-interview","sub":interviewId,"iat":now,"exp":now+14d})
token   = header + "." + payload + "." + base64url(HMAC_SHA256(secret, header + "." + payload))
verify  : length ≤ 2048 → 3 parts → header.alg === "HS256" (pinned: rejects "none"/HS512)
          → recompute HMAC → timingSafeEqual → iss, aud match → sub is a string → exp > now → iat ≤ now + 60 s
          → sub === interviewId (verifyInterviewAccessToken)
```

- `createInterviewAccessToken` issues it on `POST /api/interviews`; `verifyInterviewAccessToken` guards token, dispatch, end, turns, integrity and report routes.
- Links issued before the JWT format (`payload.signature`, 2 parts) still verify until they expire (`verifyLegacy`), so existing invitations keep working.
- TTL is 14 days. The secret is `INTERVIEW_TOKEN_SECRET`, falling back to `INTERNAL_API_SECRET`, and must be at least 32 characters.
- LiveKit room access is a second JWT, issued by `AccessToken.toJwt()` in `/api/livekit/token` (1 h TTL, room-scoped grants).

### 4.3 Report generation — `GET /api/interviews/:id/report`

1. Load the interview with role, candidate and final turns. Return 404 if missing, or 422 if there are no candidate turns.
2. Call the Sarvam chat completion: `temperature 0.1`, `response_format: {type: "json_object"}`, a 45 s timeout, and a system prompt that requires one finding per rubric skill and allows citing only supplied turn IDs.
3. Parse and coerce: rating must be an integer from 1 to 5, otherwise null; arrays are filtered to strings; any missing rubric skill gets an "insufficient evidence" finding.
4. `validateCitations` against the candidate turn IDs.
5. Upsert the Report, set the interview to `COMPLETED`, return the report with turns and integrity events.
6. On any failure return 503 with a retry message. The transcript is already saved.

### 4.4 Resume parsing — `POST /api/resume/parse`

`multipart/form-data` → size check (10 MB, 413) → resume cap (3, 409) → extract by extension: PDF (`pdf-parse`, with LLM OCR fallback if fewer than 80 characters), DOCX (`mammoth`), TXT, or images (OCR); anything else returns 415 → normalize whitespace and cap at 24k characters → empty text returns 422 → store in S3 → keyword skill extraction + claim sentences (verbs such as led, built or reduced, or numbers) → for signed-in users, `$transaction` creates the UserResume and updates the UserProfile, deleting the S3 object if that fails.

### 4.4a Rate limiting — `lib/rate-limit.ts`

```sql
INSERT INTO "RateLimit" (key, count, resetAt) VALUES ($key, 1, now() + $window)
ON CONFLICT (key) DO UPDATE SET
  count   = CASE WHEN resetAt <= now() THEN 1 ELSE count + 1 END,
  resetAt = CASE WHEN resetAt <= now() THEN now() + $window ELSE resetAt END
RETURNING count, resetAt;
```

| Bucket | Endpoint | Limit |
| --- | --- | --- |
| `livekit-token` | POST /api/livekit/token (passcode check) | 10 / 10 min |
| `report` | POST /api/interviews/:id/report (LLM) | 6 / 10 min |
| `resume-parse` | POST /api/resume/parse (OCR) | 10 / 10 min |
| `turns` | POST /api/interviews/:id/turns (LLM) | 40 / min |
| `interview-create` | POST /api/interviews | 20 / hour |

### 4.4b Invite passcode — `lib/passcode.ts`

`hashPasscode`: 16-byte random salt → `scrypt(passcode, salt, 64, { N: 16384, r: 8, p: 1 })` → `scrypt$16384$8$1$salt$hash`. scrypt is memory-hard, so GPU brute force is expensive; the salt defeats rainbow tables. `verifyPasscode` parses the stored parameters, recomputes and compares with `timingSafeEqual`. Legacy `scrypt$salt$hash` values still verify; `needsRehash` flags them and `/api/livekit/token` re-hashes on the next successful check. `scryptAsync` wraps Node's callback API in a Promise. Set on `POST /api/interviews` (`passcode`, 4–64 chars), checked on `POST /api/livekit/token`; `GET /api/interviews/:token` exposes only `passcodeRequired`.

### 4.4c Resume RAG — `agent/resume_rag.py`, `lib/rag.ts`

- `chunk_text`: sentence split, ≤600 chars per chunk, one sentence of overlap, max 200 chunks.
- `embed`: fastembed `sentence-transformers/all-MiniLM-L6-v2` (384-d), loaded once per process in `prewarm`.
- `toVectorLiteral` rejects anything that is not exactly 384 finite numbers before it reaches SQL; values are bound as parameters and cast with `::vector`.
- The full resume is removed from the agent's prompt context; it is reachable only through retrieval.

### 4.5 Voice agent — `agent/worker.py`

```python
prewarm(proc)          # load VAD once per process
entrypoint(ctx):
    context = GET /api/agent/context?room=…        # httpx, 8 s timeout, internal secret
    session = AgentSession(stt=SarvamRealtimeSTT, llm=openai.LLM(base_url=Sarvam), tts=sarvam.TTS)
    session.on("conversation_item_added", persist_item)   # POST /api/agent/transcript (final only)
    session.on("metrics_collected", log_metrics)          # JSON: ttft, duration, audio_duration
    asyncio.create_task(index_resume())                    # chunk + embed + POST /api/agent/resume-chunks
    data channel → broadcast_agent_state / broadcast_user_speech
    await session.start(AriInterviewer(context), room=ctx.room)
```

`AriInterviewer.instructions` holds the persona, the stage order, a limit of one question at a time and at most two follow-ups per core question, a ban on scoring, and the role, rubric, blueprint and resume claims serialized as JSON.

**Function calling.** `AriInterviewer.search_resume(query)` is a `@function_tool`. Sarvam's chat API (`sarvam-105b-conversations`) receives it as an OpenAI-style `tools` entry; when the model returns a `tool_calls` item, LiveKit runs the method, which embeds the query, calls `/api/agent/resume-search`, and returns the passages as the tool result for the next model step.

`SarvamRealtimeSTT` is a streaming-only LiveKit STT plugin. It keeps a WebSocket to Sarvam's realtime endpoint, sends audio frames, and emits interim and final `SpeechEvent`s.

### 4.6 Frontend — `components/`

- `AriWorkspace` handles view state (`useState`), protected-view redirect to sign-in, data loading in `useEffect` with `fetch` + `async/await`, and loading and error state per view. Forms use controlled inputs.
- `AriVoiceRouter` wraps `LiveKitRoom`. It uses `useRef` for audio analysers, `SpeakingGate` (`lib/speaking.ts`) for the speaking-ring hysteresis, and data-channel listeners for captions and agent state.
- `AriAvatar` lazy-loads TalkingHead and the GLB model in `useEffect` and drives lip-sync from Ari's audio track.

### 4.7 Proxy (middleware) — `proxy.ts`

Next.js 16 renamed middleware to **Proxy**. `export function proxy(request)` runs on the Node.js runtime for `config.matcher = ["/api/:path*"]`, before the route handler:

1. **Request id**: keeps a valid incoming `x-request-id` or creates `crypto.randomUUID()`; forwarded to the handler with `NextResponse.next({ request: { headers } })` and set on the response.
2. **Body-size limit**: `Content-Length` over the route limit → 413 (11 MB for `/api/resume/parse`, 2 MB for `/api/agent/resume-chunks`, 256 KB otherwise).
3. **Service credentials**: `/api/agent/*` and `/api/integrity` need `x-internal-secret`; `/api/cron/*` needs `Authorization: Bearer CRON_SECRET`. Compared with `safeEqual` (SHA-256 then `timingSafeEqual`). Failure → 401 before the handler runs.
4. **Security headers**: `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`.

Session and candidate-token checks stay in the handlers because they need cookies or the database (ownership). The handlers also re-check service credentials, so the proxy is an early filter, not the only gate.

### 4.8 Validation and sanitization — `lib/validation.ts`, `lib/sanitize.ts`

- **Validation (allow-list)**: zod schemas describe each body: `transcriptTurnSchema` (speaker enum, text 1–8000, ISO timestamp), `integrityEventSchema` (event enum, duration 0–24 h), `createInterviewSchema` (email format, passcode ≤ 64, consent record), `createRoleSchema` (rubric ≥ 1 item, 1–20 core questions), `candidateAnswerSchema`, `profileUpdateSchema`. `z.object` strips unknown keys, which blocks mass assignment (e.g. an injected `isAdmin`). `parseJsonBody` returns 400 for malformed JSON or schema failures.
- **Sanitization**: `sanitizeText` removes C0 control characters and bidirectional overrides (Trojan Source) and caps length. It runs on transcript turns, typed answers, resume text (parse and PATCH) and role fields.
- **SQL injection**: all raw SQL uses Prisma tagged templates (`$queryRaw`/`$executeRaw`), so values are bound parameters; embeddings must pass `toVectorLiteral`.
- **Prompt injection**: candidate text goes inside `<untrusted_answer>` / `<untrusted_resume>` tags (`wrapUntrusted`); `sanitizeForPrompt` deletes any delimiter-like tag in the text so it cannot close the block; `UNTRUSTED_DATA_RULE` in the system prompt tells the model that tagged text is data. The report prompt applies the same rule to transcript turns.
- **XSS**: React escapes all rendered text; no `dangerouslySetInnerHTML` is used.

### 4.9 Function calling (TypeScript) — `lib/llm-tools.ts`

- `SEARCH_RESUME_TOOL` is an OpenAI-style function definition with a JSON-schema `parameters` object (`query: string`, required, no extra properties).
- `runToolLoop({ messages, tools, executors, callModel, maxSteps = 2 })`: call the model with `tool_choice: "auto"` → if the reply has `tool_calls`, append the assistant message, run each executor with the parsed JSON arguments, append `{ role: "tool", tool_call_id, content }`, call again. On the last step `tool_choice` is `"none"`, so the loop always ends. Unknown tools and executor errors are returned to the model as tool results.
- `searchResumeText` ranks resume sentences by distinct keyword overlap (stop words removed).
- Used by `POST /api/interviews/:id/turns` through `callSarvam`. The Python agent has the equivalent `@function_tool search_resume` backed by pgvector (section 4.4c).

### 4.10 Caching — `lib/cache.ts`

- **Pattern**: cache-aside. `cached(key, ttl, loader)` → `GET` → hit: `JSON.parse` → miss: run loader, `SET key value EX ttl`. `null` results are not cached.
- **Redis**: `createRedisRestStore` sends commands as JSON arrays (`["SET", key, value, "EX", 300]`) to the Upstash REST endpoint with a Bearer token and a 1.5 s timeout, so serverless functions need no TCP connection pool. Enabled by `UPSTASH_REDIS_REST_URL`/`_TOKEN` (or `KV_REST_API_URL`/`_TOKEN`).
- **Fallback**: `createMemoryStore` is a per-instance LRU (Map insertion order, max 500 entries, TTL checked on read).
- **Keys and invalidation**:

| Key | TTL | Read by | Invalidated by |
| --- | --- | --- | --- |
| `ari:agent-context:<room>` | 300 s | `GET /api/agent/context` | `PATCH /api/interviews/:id` (new resume or consent) |
| `ari:roles:<userId>` | 60 s | `GET /api/roles` | `POST /api/roles`, `POST /api/interviews` (hiring), `POST /api/interviews/:id/report` |

- Cache errors are logged and the loader result is returned (fail open).

### 4.11 Scheduled job — `app/api/cron/cleanup/route.ts`

`vercel.json` → `"crons": [{ "path": "/api/cron/cleanup", "schedule": "17 3 * * *" }]` (daily 03:17 UTC). Vercel sends `Authorization: Bearer $CRON_SECRET`; `isCronRequest` fails closed if the secret is unset. Steps (all idempotent):

1. `prisma.rateLimit.deleteMany({ resetAt < now − 60 s })`: the limiter resets rows in place but never deletes them.
2. `prisma.interview.updateMany({ status: IN_PROGRESS, updatedAt < now − 6 h } → INCOMPLETE)`: tabs closed without "End interview".
3. `pruneSessions(365)` in MongoDB when analytics is enabled.

Returns counts and logs a `cron_cleanup` JSON line.

### 4.12 Server-side rendering and responsive layout — `app/reports/[id]/page.tsx`, `app/globals.css`

- Async React Server Component: `await params` (a Promise in Next 16) → `getAriUser()` reads the session cookie → `redirect("/auth/sign-in?returnTo=…")` if signed out → Prisma query (interview, role, candidate, report, final turns) → `notFound()` if missing or not owned. Reading cookies makes the route dynamic (`ƒ` in the build output), so it renders per request and is never cached across users. `metadata.robots` is `noindex`.
- The HTML includes findings with quoted evidence turns, the practice plan and the integrity timeline. No client JavaScript is needed for the page.
- Linked from the workspace report view ("Full report").
- **Responsive styles** (`.ssr-*`): mobile-first; `clamp()` for fluid padding and type; `grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr))` so findings reflow from 1 to 3 columns without breakpoints; `container-type: inline-size` with `@container (min-width: 420px)` for card internals; `@media (min-width: 760px)` for the two-column summary; `@media print`. The rest of the app has 17 media queries (1100 / 1000 / 900 / 850 / 760 / 720 / 370 px, plus `prefers-reduced-motion`), a bottom tab bar on phones, and `env(safe-area-inset-bottom)`.

### 4.13 Real-time communication — `lib/realtime.ts`

| Channel | Transport | Code |
| --- | --- | --- |
| Browser ↔ agent audio/video | WebRTC via LiveKit SFU; LiveKit signalling runs over a WebSocket | `LiveKitRoom` in `ari-workspace.tsx`, `ari-voice-router.tsx` |
| Agent → browser control messages | LiveKit data channel (`publish_data(..., reliable=True)`) | `worker.py` → `RoomEvent.DataReceived` |
| Browser → agent chat text | LiveKit text stream (`sendText`, topic `lk.chat`) | `ari-voice-router.tsx` |
| Agent ↔ Sarvam STT | Raw WebSocket (`aiohttp.ws_connect`), JSON events, base64 PCM audio | `agent/sarvam_realtime_stt.py` |

`agentMessageSchema` is a zod discriminated union on `type`: `turn_persisted`, `agent_state` (`speaking|listening|thinking`), `agent_interrupted`, `user_transcription`. `parseAgentMessage` rejects packets over 64 KB, non-JSON and unknown shapes, returning `null`; the router's `switch (data.type)` then handles each case with full type narrowing.

### 4.14 MongoDB analytics — `lib/analytics/*`

Optional (`MONGODB_URI`, database `MONGODB_DB`, default `ari_analytics`). Postgres stays the source of truth and handles authorization.

**Schema model**

```
interview_sessions            (one per interview)
{ _id: "<Interview.id>",                   ← natural key shared with Postgres
  roleId: "<Role.id>", candidateId: "<Candidate.id>",   ← REFERENCES (records live in Postgres)
  isPractice, status, createdAt, updatedAt,
  events: [ { type, at, durationMs } ],    ← EMBEDDED, capped at 200 with $slice
  eventCount }

report_snapshots              (one per report generation)
{ interviewId: "<_id of interview_sessions>",           ← REFERENCE
  roleId, generatedAt,
  ratings: [ { skill, rating|null, citations } ],       ← embedded (fixed size = rubric)
  candidateTurns, summaryLength }
```

**Embedding vs referencing**: integrity events are embedded because they are bounded, small, always read with their session and updated atomically with it (`$push` + `$slice: -200`). Snapshots are referenced (own collection) because regenerations make them unbounded, they are queried across interviews per role and skill, and embedding them would grow the session document toward the 16 MB limit.

**Indexes** (created by `createIndexes` on first connect)

| Collection | Index | Serves |
| --- | --- | --- |
| `interview_sessions` | `{ roleId: 1, createdAt: -1 }` | `$match: { roleId }` in the integrity and overview pipelines; newest-first lists |
| `interview_sessions` | `{ "events.type": 1 }` (multikey) | "sessions with a tab_hidden event" |
| `report_snapshots` | `{ roleId: 1, interviewId: 1, generatedAt: -1 }` | `$match` + `$sort` in the skill pipeline (equality → sort) |
| `report_snapshots` | `{ generatedAt: 1 }`, `expireAfterSeconds: 365 d` | TTL auto-deletion |

**Aggregation pipelines** (`lib/analytics/pipelines.ts`)

- `skillAveragesPipeline`: `$match roleId` → `$sort interviewId, generatedAt desc` → `$group` by interview with `$first` (latest report only) → `$unwind ratings` → `$group` by skill (`$avg` ignores null ratings, `$sum` citations) → `$project` with `$round` → `$sort`.
- `integritySummaryPipeline`: `$match` → `$unwind events` → `$group` by type (`occurrences`, `$addToSet` sessions, total duration) → `$project` `$size`.
- `sessionOverviewPipeline`: `$match` → `$facet` with counts by status and by mode in one pass.

**CRUD** (`lib/analytics/store.ts`): create/update `recordSessionEvent` (upsert with `$setOnInsert`, `$set`, `$push`/`$slice`, `$inc`), create `recordReportSnapshot` (`insertOne`), read `getRoleAnalytics` (three `aggregate` calls in `Promise.all`), delete `pruneSessions` (`deleteMany`). One `MongoClient` per instance (`maxPoolSize: 5`), loaded with a dynamic `import("mongodb")`. Writes are best-effort: errors are logged, never returned.

### 4.15 JavaScript runtime patterns

- **Event loop**: `sleep()` (`lib/async.ts`) is a `setTimeout` macrotask, so OCR polling in `/api/resume/parse` and retry backoff yield the thread instead of blocking it. `await` continuations run as microtasks, before timers. `ari-voice-router.tsx` samples audio with a self-rescheduling `setTimeout(inspectAudio, 50)` loop, cleared in the effect cleanup. `tests/js-runtime.test.ts` asserts the order: sync → `Promise.then` / `queueMicrotask` → `setTimeout`.
- **Promises vs callbacks**: Node's `crypto.scrypt` is callback-based; `scryptAsync` in `lib/passcode.ts` wraps it in `new Promise((resolve, reject) => …)` so callers can `await` it and use `try/catch`. Promise combinators: `Promise.all` (cron steps, analytics pipelines, index creation), `Promise.race` (`withTimeout`), `.finally` (timer cleanup). `retry()` adds exponential backoff with jitter and is used for LiveKit `listDispatch` / `createDispatch`.
- **Hoisting**: helper function declarations are placed below the handlers that call them (`extractSkills` in `app/api/interviews/route.ts`, `stageFor` / `tagsFor` in the turns route, `makeReport` in the report route); this works because function declarations are hoisted with their bodies. `const` arrow functions such as `callSarvam` are not hoisted (temporal dead zone), so they are only read when the handler runs, after module evaluation has initialised them. The test file demonstrates all three cases (function, `var`, `let`).

## 5. Error handling conventions

| Status | Meaning in Ari |
| --- | --- |
| 400 | Malformed JSON or a zod schema failure; response lists `issues: [{ field, message }]` |
| 401 | No session, bad internal secret, or expired or invalid access token |
| 404 | Interview, role, room or resume not found or not owned |
| 409 | Resume limit reached |
| 410 | Interview already finished |
| 413 / 415 / 422 | Body over the proxy limit or upload too large, unsupported type, or no readable text / invalid embedding |
| 429 | Rate limit exceeded; `Retry-After` header says when to retry |
| 503 | Upstream (DB, Sarvam, LiveKit) unavailable; the message says what was saved and how to retry |

## 6. Testing

- `tests/interview.test.ts`: stage progression, fallback probes, question selection, citation validation, token sign, verify, tamper and expiry.
- `tests/security.test.ts`: passcode hash format, salt uniqueness, verify right/wrong/malformed, vector validation (length, NaN, injection strings), client IP parsing.
- `agent/resume_rag.py` (`python resume_rag.py`): chunker self-check.
- `tests/speaking.test.ts`: speaking-gate thresholds, hold time, mute reset, independent tracks.
- `tests/auth-tokens.test.ts`: JWT structure and claims, `alg: none` / HS512 / wrong audience / tampered subject rejected, legacy links accepted until expiry, constant-time secret checks, cron secret fails closed.
- `tests/validation.test.ts`: zod schemas (Python ISO timestamps, enums, email format, unknown keys stripped, rubric rules), control-character stripping, prompt-delimiter breakout blocked.
- `tests/platform.test.ts`: cache-aside hit/miss/invalidate, TTL expiry and LRU eviction, Redis REST command format, fail-open; tool loop (tool result fed back, maxSteps, unknown tool); resume keyword search; real-time message validation; MongoDB pipeline stages and index plan.
- `tests/js-runtime.test.ts`: event-loop ordering, callback → Promise, `withTimeout`, `retry` backoff, hoisting and the temporal dead zone.
- `tests/proxy.test.ts`: 401 for agent and cron routes without credentials, pass-through with them, 413 for large bodies, request id and security headers.
- Run with `npm test` (vitest, `@/` alias configured in `vitest.config.ts`).

## 7. Configuration

All configuration comes from environment variables, documented in `.env.example`: database URLs, `APP_URL`, `INTERNAL_API_SECRET`, `INTERVIEW_TOKEN_SECRET`, LiveKit credentials, Sarvam keys and models, Neon Auth cookie secret, S3 credentials, and the avatar GLB path. The server throws at startup if a required secret is missing or shorter than 32 characters.

Optional: `CRON_SECRET` (enables the daily cleanup job; without it the cron route always returns 401), `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (Redis cache; otherwise in-memory), `MONGODB_URI` + `MONGODB_DB` (analytics; otherwise disabled).

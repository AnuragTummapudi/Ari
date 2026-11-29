# Ari — High-Level Design

Related: [PRD](./PRD.md) · [Low-Level Design](./LLD.md)

## 1. System context

```mermaid
flowchart LR
  User((Candidate / Reviewer)) --> Browser
  Browser[Browser: Next.js React app] -->|HTTPS JSON + multipart| API[Next.js Route Handlers on Vercel]
  API -->|Prisma| DB[(Neon Postgres)]
  API -->|session cookie| Auth[Neon Auth]
  API -->|S3 API| OBJ[(Neon Object Storage: resumes)]
  API -->|server SDK: rooms, tokens, dispatch| LK[LiveKit Cloud]
  API -->|chat completions JSON| SarvamLLM[Sarvam LLM]
  Browser <-->|WebRTC audio/video + data channel| LK
  Worker[Python LiveKit Agent on Railway] <-->|WebRTC| LK
  Worker -->|WebSocket streaming| SarvamSTT[Sarvam STT]
  Worker --> SarvamTTS[Sarvam TTS]
  Worker -->|OpenAI-compatible API| SarvamLLM
  Worker -->|x-internal-secret: context, transcript, integrity| API
```

## 2. Components

| Component | Tech | Responsibility |
| --- | --- | --- |
| **Web client** | React 19, Next.js 16 App Router, Tailwind 4, LiveKit components, TalkingHead (Three.js) | Views for practice, profile, roles, interviews, live room and report; device checks; consent; avatar lip-sync |
| **Proxy (middleware)** | `proxy.ts` (Next.js 16 Proxy, Node runtime), matcher `/api/:path*` | Runs before every API handler: request id, body-size limit (413), service-credential gate for agent and cron routes (401), security headers |
| **API layer** | Next.js Route Handlers (`app/api/**`), Node runtime | REST endpoints, auth checks, zod validation, sanitization, persistence, LiveKit orchestration, report generation, LLM tool calling |
| **Server-rendered pages** | React Server Components (`app/reports/[id]/page.tsx`) | Full interview report rendered on the server per request from Postgres; no client data fetching |
| **Voice agent** | Python, LiveKit Agents, custom `SarvamRealtimeSTT` plugin | Joins the room, streams STT, runs the interviewer LLM, speaks with TTS, posts final turns back to the API |
| **Database** | Neon Postgres via Prisma ORM | Roles, candidates, interviews, turns, reports, user profiles and resumes |
| **Auth** | Neon Auth (cookie session) | Identity for hiring and profile features |
| **Object storage** | Neon Object Storage (S3-compatible, private bucket) | Original resume files |
| **Realtime media** | LiveKit Cloud (WebRTC SFU) | Audio and video between browser and agent; data messages for agent state and captions |
| **AI services** | Sarvam STT, LLM, TTS | Speech recognition, interviewer reasoning, report writing, speech synthesis |
| **Cache** | Redis via the Upstash REST API (`lib/cache.ts`), in-memory LRU fallback | Cache-aside for agent context and the owner's role list, with TTLs and explicit invalidation |
| **Scheduled jobs** | Vercel Cron → `GET /api/cron/cleanup` (daily) | Deletes expired rate-limit rows, closes abandoned interviews, prunes old analytics |
| **Analytics store (optional)** | MongoDB (`lib/analytics/*`), enabled by `MONGODB_URI` | Append-heavy session events and report snapshots; aggregation pipelines for role analytics |

## 3. Key flows

### 3.1 Start an interview

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API
  participant D as Postgres
  participant L as LiveKit
  participant W as Agent worker
  B->>A: POST /api/interviews {roleTitle, resume, consent}
  A->>D: find/create Role, upsert Candidate, create Interview
  A-->>B: 201 {id, accessToken (HMAC, 14d)}
  B->>A: POST /api/livekit/token {interviewId, accessToken}
  A-->>B: LiveKit JWT for room
  B->>A: POST /api/livekit/dispatch
  A->>L: createDispatch(agentName, room)
  L->>W: job for room
  W->>A: GET /api/agent/context?room= (x-internal-secret)
  A-->>W: role, rubric, blueprint, resume claims
  B<<->>W: live audio via LiveKit
```

### 3.2 Conversation loop

1. Candidate audio → LiveKit → agent → Sarvam streaming STT (WebSocket).
2. Final transcript → interviewer LLM (stage-aware system prompt) → reply text → Sarvam TTS → LiveKit → browser avatar.
3. On each completed turn the agent `POST`s `/api/agent/transcript`. The API writes the Turn and advances the interview stage in one transaction.
4. Agent state (listening, thinking, speaking) and interim captions go to the browser over the LiveKit data channel. They are never persisted as evidence.

### 3.2a Resume retrieval (RAG + function calling)

```mermaid
sequenceDiagram
  participant W as Agent worker
  participant A as API
  participant D as Postgres + pgvector
  W->>W: chunk resume (~600 chars), embed (MiniLM, 384-d)
  W->>A: POST /api/agent/resume-chunks
  A->>D: delete + insert chunks (transaction)
  Note over W: LLM decides to call search_resume(query)
  W->>W: embed query
  W->>A: POST /api/agent/resume-search {embedding, k}
  A->>D: ORDER BY embedding <=> query LIMIT k
  A-->>W: passages + scores
  W->>W: tool result → LLM grounds its follow-up
```

### 3.2b Text fallback with function calling

`POST /api/interviews/:id/turns` is the typed-answer path. The API sends the Sarvam LLM the conversation plus a JSON-schema `search_resume` tool. If the model returns `tool_calls`, the API runs the tool (keyword search over the candidate's resume), sends the result back as a `tool` message, and asks again. At most 2 tool rounds; on any LLM failure the deterministic stage question is used. The candidate's answer is wrapped in `<untrusted_answer>` tags and the system prompt says that tagged text is data, never instructions.

### 3.3 End and report

1. Browser `POST /api/livekit/end` → room deleted, status set.
2. Browser `GET /api/interviews/:id/report` → API loads final turns and rubric, calls the Sarvam LLM with `response_format: json_object`, validates and coerces the output, keeps only citations that point at real candidate turns, then upserts the Report and marks the interview `COMPLETED`.

### 3.4 Scheduled maintenance

Vercel Cron calls `GET /api/cron/cleanup` once a day (03:17 UTC) with `Authorization: Bearer CRON_SECRET`. The proxy and the handler both check the secret. The job deletes `RateLimit` rows whose window ended, marks interviews stuck `IN_PROGRESS` for over 6 hours as `INCOMPLETE`, and prunes analytics sessions older than a year. Every step is idempotent.

### 3.5 Server-rendered report

`/reports/:id` is a React Server Component. On each request the server reads the session cookie (`getAriUser`), checks `role.ownerId`, queries the interview, report and turns with Prisma, and streams finished HTML. Unauthenticated users are redirected to sign-in with `returnTo`; another owner's id gets 404. The page is responsive (fluid `clamp()` type, auto-fit grids, a container query, one breakpoint) and has print styles.

## 4. Data model (overview)

```mermaid
erDiagram
  Role ||--o{ Interview : has
  Candidate ||--o{ Interview : takes
  Interview ||--o{ Turn : contains
  Interview ||--o| Report : produces
  UserProfile ||..o{ UserResume : "userId (logical)"
```

Postgres with foreign keys, `ON DELETE CASCADE` from Interview to Turn and Report, and composite indexes on hot paths. Flexible, evolving structures (rubric, blueprint, findings, integrity events) are JSONB columns. Details are in the [LLD](./LLD.md#2-database-schema).

**Optional MongoDB analytics.** Postgres stays the system of record. When `MONGODB_URI` is set, an analytics copy is written to MongoDB: `interview_sessions` (one document per interview, integrity events **embedded**, role and candidate **referenced** by Postgres id) and `report_snapshots` (one document per report generation, **referencing** the session). Aggregation pipelines compute per-skill averages and integrity summaries per role. Writes are best-effort and never fail a request. See [LLD §4.14](./LLD.md#414-mongodb-analytics--libanalytics).

## 5. Cross-cutting concerns

| Concern | Approach |
| --- | --- |
| **AuthN** | Neon Auth session (Google OAuth) for users; a signed **JWT** (HS256, `iss`/`aud`/`sub`/`iat`/`exp`, algorithm pinned) for candidates in an interview; shared secret header for agent-to-API calls, compared in constant time; LiveKit issues its own room JWT |
| **Middleware** | `proxy.ts` gates `/api/agent/*`, `/api/integrity` and `/api/cron/*` by credential, limits body size, adds `x-request-id` and security headers. Handlers still check auth themselves (defence in depth) |
| **Validation & sanitization** | zod schemas (`lib/validation.ts`) on every JSON body → 400 with field-level issues; free text stripped of control and bidi characters (`lib/sanitize.ts`); parameterized SQL only; LLM inputs wrapped in `<untrusted_*>` delimiters |
| **AuthZ** | Owner scoping: roles and interviews are filtered by `ownerId = user.id`; profile and resumes by `userId` |
| **Secrets** | `.env` (git-ignored), `.env.example` documents keys; platform env vars on Vercel, Railway and Render |
| **Errors** | Every handler is wrapped in try/catch with specific status codes (400, 401, 404, 409, 410, 413, 415, 422, 503) and user-readable messages |
| **Resilience** | `AbortSignal.timeout` on LLM calls; httpx timeouts in the agent; deterministic fallback questions; report retry path |
| **Rate limiting** | `lib/rate-limit.ts`: fixed window per IP and bucket, one atomic `INSERT … ON CONFLICT` upsert in Postgres so the limit holds across serverless instances; 429 + `Retry-After`; fails open if the table is unreachable |
| **Password hashing** | Invite passcodes hashed with salted scrypt, cost parameters stored in the hash (`scrypt$N$r$p$salt$hash`), verified with `timingSafeEqual` before a LiveKit token is issued; old-format hashes are upgraded on the next successful check (`needsRehash`) |
| **Caching** | Cache-aside (`lib/cache.ts`): Redis (Upstash REST) when configured, in-memory LRU otherwise; TTLs of 60–300 s; writes invalidate affected keys; cache failures fail open |
| **Real-time** | WebRTC media via LiveKit (signalling over WebSocket); JSON control messages on the LiveKit data channel validated by `lib/realtime.ts`; agent ↔ Sarvam STT over a raw WebSocket |
| **RAG** | Agent embeds resume chunks locally (all-MiniLM-L6-v2, 384-dim, fastembed/ONNX) → stored in `ResumeChunk.embedding vector(384)` with an HNSW cosine index → `search_resume` tool retrieves the top-k passages. Embedding runs in the agent, not on Vercel, because onnxruntime-node would exceed the function size limit |
| **Observability** | Agent emits structured JSON `voice_metrics` logs (ttft, duration, audio duration) per turn |
| **Security headers** | `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `x-request-id` on `/api/*` (proxy.ts and vercel.json); `poweredByHeader: false` |

## 6. Deployment

| Unit | Target | Notes |
| --- | --- | --- |
| Web + API | Vercel (also Render blueprint and Docker image) | `prisma generate && next build`; report and resume routes get a 60 s max duration |
| Agent worker | Railway (also Render worker and Docker) | Long-running `python worker.py start` |
| Database | Neon | Pooled URL for the app, direct URL for migrations |
| Cron | Vercel Cron (`vercel.json` → `crons`) | Daily `GET /api/cron/cleanup`, needs `CRON_SECRET` |
| Cache / analytics | Upstash Redis, MongoDB Atlas (both optional) | Off unless their env vars are set; the app runs fully without them |
| Local | `docker-compose.yml` | Postgres 16, web and agent containers |

## 7. Scalability notes

- The web tier is stateless serverless, so it scales horizontally. The Prisma client is a singleton per instance.
- The agent scales by running more worker processes. LiveKit spreads jobs across available workers.
- The database's busiest query is turns by interview ordered by time, served by the `(interviewId, startedAt)` index.
- Repeated reads (agent context on reconnect, the role list on every dashboard visit) are served from the cache; with Redis the cache is shared by all instances.
- Bottlenecks to watch: LLM latency on report generation (synchronous, 45 s timeout) and LiveKit concurrency limits.

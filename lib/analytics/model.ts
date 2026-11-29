/**
 * MongoDB analytics model. Postgres stays the system of record (roles, interviews, turns, reports);
 * MongoDB holds an append-heavy analytics copy that is cheap to aggregate.
 *
 * Collection `interview_sessions` — one document per interview, _id = Interview.id (Postgres).
 *   EMBEDS `events`: integrity events are bounded (capped at 200 with $slice), small, always read together
 *   with their session and never queried on their own, so embedding gives one-read access and atomic updates.
 *   REFERENCES `roleId` / `candidateId`: those records live in Postgres and change independently, so the
 *   document stores only their ids.
 *
 * Collection `report_snapshots` — one document per report generation, REFERENCING the session by interviewId.
 *   A report can be regenerated many times (unbounded growth) and snapshots are queried across interviews
 *   (per role, per skill), so they live in their own collection rather than inside the session document,
 *   which would otherwise grow without limit toward MongoDB's 16 MB document cap.
 */

export type SessionEvent = { type: string; at: Date; durationMs: number };

export type InterviewSessionDoc = {
  _id: string;            // Interview.id
  roleId: string;         // reference → Postgres Role.id
  candidateId: string;    // reference → Postgres Candidate.id
  isPractice: boolean;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  events: SessionEvent[]; // embedded, capped at MAX_EMBEDDED_EVENTS
  eventCount: number;     // total ever recorded, including events trimmed by the cap
};

export type ReportSnapshotDoc = {
  interviewId: string;    // reference → interview_sessions._id
  roleId: string;
  generatedAt: Date;
  ratings: { skill: string; rating: number | null; citations: number }[];
  candidateTurns: number;
  summaryLength: number;
};

export const COLLECTIONS = { sessions: "interview_sessions", snapshots: "report_snapshots" } as const;
export const MAX_EMBEDDED_EVENTS = 200;

/** Index plan. Each index matches a query or aggregation that runs against the collection. */
export const INDEXES = {
  [COLLECTIONS.sessions]: [
    // Role dashboard: sessions for one role, newest first → equality field first, then the sort field.
    { key: { roleId: 1, createdAt: -1 }, name: "role_recent" },
    // Multikey index over the embedded array, for "sessions that had a tab_hidden event".
    { key: { "events.type": 1 }, name: "event_type" },
  ],
  [COLLECTIONS.snapshots]: [
    // $match on roleId then $sort on interviewId + generatedAt in the per-skill pipeline (ESR rule: equality, sort).
    { key: { roleId: 1, interviewId: 1, generatedAt: -1 }, name: "role_interview_latest" },
    // TTL index: MongoDB deletes snapshots automatically 365 days after generation.
    { key: { generatedAt: 1 }, name: "snapshot_ttl", expireAfterSeconds: 365 * 24 * 60 * 60 },
  ],
} as const;

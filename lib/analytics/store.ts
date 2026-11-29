import type { Db, MongoClient } from "mongodb";
import { COLLECTIONS, INDEXES, MAX_EMBEDDED_EVENTS, type InterviewSessionDoc, type ReportSnapshotDoc } from "./model";
import { integritySummaryPipeline, sessionOverviewPipeline, skillAveragesPipeline } from "./pipelines";

/**
 * Optional MongoDB analytics store. Enabled only when MONGODB_URI is set; every function is a no-op
 * otherwise, and every write is best-effort: an analytics failure is logged and never fails the request.
 */

const globalMongo = globalThis as unknown as { __ariMongo?: Promise<{ client: MongoClient; db: Db }> };

export function analyticsEnabled() {
  return Boolean(process.env.MONGODB_URI);
}

async function connect() {
  // Imported lazily so routes that never touch analytics do not load the driver.
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(process.env.MONGODB_URI as string, { maxPoolSize: 5, serverSelectionTimeoutMS: 3_000 });
  await client.connect();
  const db = client.db(process.env.MONGODB_DB || "ari_analytics");
  await Promise.all(Object.entries(INDEXES).map(([collection, indexes]) => db.collection(collection).createIndexes(indexes.map((index) => ({ ...index })))));
  return { client, db };
}

/** One client per server instance (reused across requests, like the Prisma singleton). */
async function getDb() {
  if (!analyticsEnabled()) return null;
  globalMongo.__ariMongo ??= connect().catch((error) => { globalMongo.__ariMongo = undefined; throw error; });
  return (await globalMongo.__ariMongo).db;
}

async function bestEffort(label: string, write: (db: Db) => Promise<unknown>) {
  try {
    const db = await getDb();
    if (db) await write(db);
  } catch (error) {
    console.error(`Analytics ${label} failed`, error instanceof Error ? error.message : error);
  }
}

/** CREATE/UPDATE: upsert the session document and append one embedded event, keeping only the newest 200. */
export function recordSessionEvent(session: { interviewId: string; roleId: string; candidateId: string; isPractice: boolean; status: string }, event: { type: string; at: Date; durationMs: number }) {
  return bestEffort("event", (db) => db.collection<InterviewSessionDoc>(COLLECTIONS.sessions).updateOne(
    { _id: session.interviewId },
    {
      $setOnInsert: { roleId: session.roleId, candidateId: session.candidateId, isPractice: session.isPractice, createdAt: new Date() },
      $set: { status: session.status, updatedAt: new Date() },
      $push: { events: { $each: [event], $slice: -MAX_EMBEDDED_EVENTS } },
      $inc: { eventCount: 1 },
    },
    { upsert: true },
  ));
}

/** CREATE: store a report snapshot (referencing the session) and mark the session completed. */
export function recordReportSnapshot(snapshot: ReportSnapshotDoc, session: { candidateId: string; isPractice: boolean }) {
  return bestEffort("report snapshot", async (db) => {
    await db.collection<ReportSnapshotDoc>(COLLECTIONS.snapshots).insertOne(snapshot);
    await db.collection<InterviewSessionDoc>(COLLECTIONS.sessions).updateOne(
      { _id: snapshot.interviewId },
      {
        $setOnInsert: { roleId: snapshot.roleId, candidateId: session.candidateId, isPractice: session.isPractice, createdAt: new Date(), events: [], eventCount: 0 },
        $set: { status: "COMPLETED", updatedAt: new Date() },
      },
      { upsert: true },
    );
  });
}

/** READ: run the three role aggregations in parallel. Returns null when analytics is not configured. */
export async function getRoleAnalytics(roleId: string) {
  const db = await getDb();
  if (!db) return null;
  const [skills, integrity, [overview]] = await Promise.all([
    db.collection(COLLECTIONS.snapshots).aggregate(skillAveragesPipeline(roleId)).toArray(),
    db.collection(COLLECTIONS.sessions).aggregate(integritySummaryPipeline(roleId)).toArray(),
    db.collection(COLLECTIONS.sessions).aggregate(sessionOverviewPipeline(roleId)).toArray(),
  ]);
  return { skills, integrity, overview: overview ?? { byStatus: [], byMode: [] } };
}

/** DELETE: remove session documents untouched for `days` days (called by the daily cron job). */
export async function pruneSessions(days: number) {
  const db = await getDb();
  if (!db) return 0;
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const result = await db.collection<InterviewSessionDoc>(COLLECTIONS.sessions).deleteMany({ updatedAt: { $lt: cutoff } });
  return result.deletedCount;
}

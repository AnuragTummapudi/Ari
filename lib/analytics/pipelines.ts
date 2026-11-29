/**
 * Aggregation pipelines for the role analytics endpoint (GET /api/analytics/roles/:id).
 * They are plain arrays of stages, so they are unit-tested without a database.
 */

/**
 * Average rating per rubric skill for a role, using only the LATEST report of each interview
 * (a report can be regenerated; older snapshots must not be double-counted).
 */
export function skillAveragesPipeline(roleId: string) {
  return [
    { $match: { roleId } },                                   // uses index role_interview_latest
    { $sort: { interviewId: 1, generatedAt: -1 } },
    { $group: { _id: "$interviewId", latest: { $first: "$$ROOT" } } },  // newest snapshot per interview
    { $unwind: "$latest.ratings" },                           // one document per (interview, skill)
    { $group: {
      _id: "$latest.ratings.skill",
      interviews: { $sum: 1 },
      rated: { $sum: { $cond: [{ $ne: ["$latest.ratings.rating", null] }, 1, 0] } },
      averageRating: { $avg: "$latest.ratings.rating" },     // $avg ignores nulls (insufficient evidence)
      totalCitations: { $sum: "$latest.ratings.citations" },
    } },
    { $project: { _id: 0, skill: "$_id", interviews: 1, rated: 1, totalCitations: 1, averageRating: { $round: ["$averageRating", 2] } } },
    { $sort: { skill: 1 } },
  ];
}

/** Integrity events for a role grouped by type: how many sessions had each, how often, and total time. */
export function integritySummaryPipeline(roleId: string) {
  return [
    { $match: { roleId } },                                   // uses index role_recent
    { $unwind: "$events" },
    { $group: {
      _id: "$events.type",
      occurrences: { $sum: 1 },
      sessions: { $addToSet: "$_id" },
      totalDurationMs: { $sum: "$events.durationMs" },
    } },
    { $project: { _id: 0, type: "$_id", occurrences: 1, totalDurationMs: 1, sessions: { $size: "$sessions" } } },
    { $sort: { occurrences: -1 } },
  ];
}

/** Session counts per status for a role, using $facet to compute two breakdowns in one pass. */
export function sessionOverviewPipeline(roleId: string) {
  return [
    { $match: { roleId } },
    { $facet: {
      byStatus: [{ $group: { _id: "$status", count: { $sum: 1 } } }, { $project: { _id: 0, status: "$_id", count: 1 } }, { $sort: { status: 1 } }],
      byMode: [{ $group: { _id: "$isPractice", count: { $sum: 1 } } }, { $project: { _id: 0, practice: "$_id", count: 1 } }],
    } },
  ];
}

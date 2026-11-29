import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { getAriUser } from "@/lib/auth";

/**
 * Server-rendered interview report (React Server Component).
 * Rendered on the server per request: it reads the session cookie and queries Postgres directly through
 * Prisma, so the browser receives finished HTML with no client-side data fetching and no JavaScript bundle
 * for this page. Reading cookies makes the route dynamic, so it is never served from a shared cache.
 */

export const metadata: Metadata = {
  title: "Interview report | Ari",
  robots: { index: false, follow: false }, // private candidate data: never index
};

type Finding = { skill: string; rating: number | null; supportingTurnIds: string[]; strengths: string[]; gaps: string[]; insufficientEvidence?: boolean };
type IntegrityEvent = { event: string; at: string; durationMs?: number };

const EVENT_LABELS: Record<string, string> = {
  tab_hidden: "Left the interview tab",
  camera_unavailable: "Camera unavailable",
  face_absent: "Face not visible",
  multiple_faces: "More than one face visible",
};

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : [];
}

export default async function ReportPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAriUser();
  if (!user) redirect(`/auth/sign-in?returnTo=${encodeURIComponent(`/reports/${id}`)}`);

  const interview = await prisma.interview.findUnique({
    where: { id },
    include: {
      role: true,
      candidate: { select: { name: true } },
      report: true,
      turns: { where: { final: true }, orderBy: { startedAt: "asc" }, select: { id: true, speaker: true, text: true, stage: true } },
    },
  });
  // Same response for "missing" and "not yours", so ids of other workspaces cannot be probed.
  if (!interview || interview.role.ownerId !== user.id) notFound();

  const findings = asArray<Finding>(interview.report?.findings);
  const plan = asArray<string>(interview.report?.improvementPlan);
  const events = asArray<IntegrityEvent>(interview.integrityEvents);
  const turnsById = new Map(interview.turns.map((turn) => [turn.id, turn]));
  const rated = findings.filter((finding) => typeof finding.rating === "number");
  const average = rated.length ? (rated.reduce((sum, finding) => sum + (finding.rating ?? 0), 0) / rated.length).toFixed(1) : null;

  return (
    <main className="ssr-report">
      <header className="ssr-report-head">
        <Link className="ssr-back" href="/?view=candidates">← Back to candidates</Link>
        <p className="eyebrow">Interview report · {interview.status.toLowerCase().replace("_", " ")}</p>
        <h1>{interview.candidate.name}</h1>
        <p className="ssr-sub">{interview.role.title} · {interview.createdAt.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}</p>
      </header>

      {!interview.report ? (
        <section className="ssr-card"><p className="muted">No report has been generated for this interview yet.</p></section>
      ) : (
        <>
          <section className="ssr-summary">
            <div className="ssr-card ssr-summary-text">
              <h2>Summary</h2>
              <p>{interview.report.summary}</p>
            </div>
            <div className="ssr-card ssr-stat">
              <span>Average rated skill</span>
              <strong>{average ?? "—"}</strong>
              <small>{rated.length} of {findings.length} skills had enough evidence. AI findings support human review; they are not a decision.</small>
            </div>
          </section>

          <h2 className="ssr-section-title">Rubric findings</h2>
          <section className="ssr-findings">
            {findings.map((finding) => (
              <article className="ssr-card ssr-finding" key={finding.skill}>
                <div className="ssr-finding-head">
                  <h3>{finding.skill}</h3>
                  <span className={finding.rating === null ? "ssr-rating none" : "ssr-rating"}>{finding.rating === null ? "Insufficient evidence" : `${finding.rating}/5`}</span>
                </div>
                {finding.strengths.length > 0 && <ul className="ssr-list good">{finding.strengths.map((item) => <li key={item}>{item}</li>)}</ul>}
                {finding.gaps.length > 0 && <ul className="ssr-list gap">{finding.gaps.map((item) => <li key={item}>{item}</li>)}</ul>}
                {finding.supportingTurnIds.map((turnId) => {
                  const turn = turnsById.get(turnId);
                  return turn ? <blockquote className="ssr-quote" key={turnId}>“{turn.text.length > 280 ? `${turn.text.slice(0, 280)}…` : turn.text}”</blockquote> : null;
                })}
              </article>
            ))}
          </section>

          <section className="ssr-columns">
            <div className="ssr-card">
              <h2>Practice plan</h2>
              {plan.length ? <ol className="ssr-plan">{plan.map((step) => <li key={step}>{step}</li>)}</ol> : <p className="muted">No next steps were generated.</p>}
            </div>
            <div className="ssr-card">
              <h2>Session events</h2>
              <p className="ssr-note">Context only. These events are never used to score the candidate.</p>
              {events.length ? (
                <ul className="ssr-events">
                  {events.map((event, index) => (
                    <li key={`${event.at}-${index}`}>
                      <span>{EVENT_LABELS[event.event] ?? event.event}</span>
                      <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}{event.durationMs ? ` · ${Math.round(event.durationMs / 1000)}s` : ""}</time>
                    </li>
                  ))}
                </ul>
              ) : <p className="muted">No session events were recorded.</p>}
            </div>
          </section>
        </>
      )}
    </main>
  );
}

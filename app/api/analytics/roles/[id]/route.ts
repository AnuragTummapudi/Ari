import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAriUser } from "@/lib/auth";
import { analyticsEnabled, getRoleAnalytics } from "@/lib/analytics/store";

export const runtime = "nodejs";

// Role analytics from MongoDB aggregation pipelines: per-skill averages, integrity summary and session counts.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getAriUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const { id } = await params;
  try {
    // Authorization happens in Postgres, the system of record: only the role's owner may read its analytics.
    const role = await prisma.role.findUnique({ where: { id }, select: { id: true, title: true, ownerId: true } });
    if (!role || role.ownerId !== user.id) return NextResponse.json({ error: "Role not found" }, { status: 404 });
    if (!analyticsEnabled()) return NextResponse.json({ error: "Analytics is not configured", configured: false }, { status: 503 });
    const analytics = await getRoleAnalytics(role.id);
    return NextResponse.json({ roleId: role.id, title: role.title, ...analytics }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("Role analytics failed", error);
    return NextResponse.json({ error: "Analytics is unavailable" }, { status: 503 });
  }
}

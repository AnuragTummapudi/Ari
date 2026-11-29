import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAriUser } from "@/lib/auth";
import { createRoleSchema, parseJsonBody } from "@/lib/validation";
import { cacheKeys, cached, invalidate } from "@/lib/cache";

export const runtime = "nodejs";

const ROLES_TTL_SECONDS = 60;

export async function GET() {
  const user = await getAriUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  try {
    // Cache-aside per owner. Invalidated when a role or interview is created and when a report completes.
    const roles = await cached(cacheKeys.ownerRoles(user.id), ROLES_TTL_SECONDS, async () => {
      const rows = await prisma.role.findMany({
        where: { ownerId: user.id },
        orderBy: { createdAt: "desc" },
        include: {
          _count: { select: { interviews: true } },
          interviews: { where: { status: "COMPLETED" }, select: { id: true } },
        },
      });
      return rows.map((r) => ({
        id: r.id,
        title: r.title,
        team: `${r.department} · ${r.level}`,
        n: r._count.interviews,
        complete: r.interviews.length,
        status: "Active",
      }));
    });
    return NextResponse.json(roles, { headers: { "Cache-Control": "private, no-store" } });
  } catch { return NextResponse.json({ roles: [], unavailable: true }); }
}

export async function POST(req: Request) {
  const user = await getAriUser();
  if (!user) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  const parsed = await parseJsonBody(req, createRoleSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  try {
    const role = await prisma.role.create({ data: { ownerId: user.id, title: body.title, department: body.department, level: body.level, description: body.description, requirements: body.requirements, rubric: body.rubric, blueprint: body.blueprint } });
    await invalidate([cacheKeys.ownerRoles(user.id)]);
    return NextResponse.json(role, { status: 201 });
  } catch (error) {
    console.error("Role creation failed", error);
    return NextResponse.json({ error: "Database unavailable. Set DATABASE_URL and run the migrations." }, { status: 503 });
  }
}

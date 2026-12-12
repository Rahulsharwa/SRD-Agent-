import type { NextRequest } from "next/server";
import { actorName, baserowRoute } from "@/lib/baserow/http";
import { fixHistory, fixWorkspaceStructure } from "@/lib/baserow/structure.server";

// POST /api/baserow/structure/:purpose/fix — Fix automatically: adds missing tables, fields and options (never deletes); recorded in baserow_schema_migrations.
export async function POST(request: NextRequest, { params }: { params: Promise<{ purpose: string }> }) {
  return baserowRoute(request, async (ctx) => fixWorkspaceStructure((await params).purpose, actorName(ctx)));
}

// GET /api/baserow/structure/:purpose/fix — past runs, newest first.
export async function GET(request: NextRequest, { params }: { params: Promise<{ purpose: string }> }) {
  return baserowRoute(request, async () => ({ runs: await fixHistory((await params).purpose) }));
}

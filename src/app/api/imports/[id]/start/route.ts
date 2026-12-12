import type { NextRequest } from "next/server";
import { actor, idParam, jsonOf, leadDataRoute } from "@/lib/imports/http";
import { startImportRun } from "@/lib/imports/runs.server";

type Params = { params: Promise<{ id: string }> };

// POST — { target: "leads" | "companies" | "suppressions", mapping: { field: columnIndex }, list?: { id } | { name } }.
export async function POST(request: NextRequest, { params }: Params) {
  return leadDataRoute(request, async (ctx) => {
    const id = idParam((await params).id);
    const body = await jsonOf(request);
    return startImportRun(id, { target: body.target, mapping: body.mapping, list: body.list as { id?: unknown; name?: unknown } | null }, actor(ctx));
  });
}

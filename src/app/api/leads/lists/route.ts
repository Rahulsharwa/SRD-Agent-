import type { NextRequest } from "next/server";
import { actor, jsonOf, leadDataRoute } from "@/lib/imports/http";
import { createLeadList, listLeadLists } from "@/lib/leads/lists.server";

export const dynamic = "force-dynamic";

// GET — every list with its member count.
export async function GET(request: NextRequest) {
  return leadDataRoute(request, async () => ({ lists: await listLeadLists() }));
}

// POST — { name, description? }.
export async function POST(request: NextRequest) {
  return leadDataRoute(request, async (ctx) => {
    const body = await jsonOf(request);
    const list = await createLeadList({ name: body.name, description: body.description, source: "manual", createdBy: actor(ctx) });
    return { id: list.id, name: list.name };
  });
}

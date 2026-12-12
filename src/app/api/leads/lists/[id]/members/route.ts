import type { NextRequest } from "next/server";
import { actor, idParam, jsonOf, leadDataRoute, personIdsOf } from "@/lib/imports/http";
import { addToLeadList, removeFromLeadList } from "@/lib/leads/lists.server";

type Params = { params: Promise<{ id: string }> };

// POST — { personIds }: adds them (once each).
export async function POST(request: NextRequest, { params }: Params) {
  return leadDataRoute(request, async (ctx) => {
    const id = idParam((await params).id);
    const added = await addToLeadList(id, personIdsOf(await jsonOf(request)), { type: "person", ref: actor(ctx) });
    return { added };
  });
}

// DELETE — { personIds }: takes them out of the list.
export async function DELETE(request: NextRequest, { params }: Params) {
  return leadDataRoute(request, async () => {
    const id = idParam((await params).id);
    const removed = await removeFromLeadList(id, personIdsOf(await jsonOf(request)));
    return { removed };
  });
}

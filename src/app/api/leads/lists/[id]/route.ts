import type { NextRequest } from "next/server";
import { idParam, jsonOf, leadDataRoute } from "@/lib/imports/http";
import { deleteLeadList, updateLeadList } from "@/lib/leads/lists.server";

type Params = { params: Promise<{ id: string }> };

// PATCH — { name?, description? }.
export async function PATCH(request: NextRequest, { params }: Params) {
  return leadDataRoute(request, async () => {
    const id = idParam((await params).id);
    const body = await jsonOf(request);
    const list = await updateLeadList(id, { name: body.name, description: body.description });
    return { id: list.id, name: list.name, description: list.description };
  });
}

// DELETE — removes the list and its memberships; the leads stay.
export async function DELETE(request: NextRequest, { params }: Params) {
  return leadDataRoute(request, async () => {
    await deleteLeadList(idParam((await params).id));
    return { ok: true };
  });
}

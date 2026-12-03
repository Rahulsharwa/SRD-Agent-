import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { deleteLeadRecord } from "@/lib/leads/delete";

const target = z.object({ entity: z.enum(["people", "companies"]), id: z.uuid() });
type Context = { params: Promise<{ entity: string; id: string }> };

function linked() {
  return Response.json({ error: "This record is linked to a contact, campaign, or CRM history." }, { status: 409 });
}

export async function DELETE(request: Request, { params }: Context) {
  try {
    return await withOrgContext(request, async (context) => {
      requirePermission(context, { integrations: ["manage"] });
      const parsed = target.safeParse(await params);
      if (!parsed.success) return Response.json({ error: "Invalid lead record." }, { status: 400 });
      const { entity, id } = parsed.data;
      if (await deleteLeadRecord(entity, id) === "linked") return linked();
      return new Response(null, { status: 204 });
    });
  } catch (error) {
    const auth = authContextErrorResponse(error);
    if (auth) return auth;
    return Response.json({ error: "Could not delete this lead record." }, { status: 500 });
  }
}

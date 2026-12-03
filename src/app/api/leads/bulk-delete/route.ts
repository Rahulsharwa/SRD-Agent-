import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { deleteLeadRecord } from "@/lib/leads/delete";

const batch = z.object({ entity: z.enum(["people", "companies"]), ids: z.array(z.uuid()).min(1).max(25) });

export async function DELETE(request: Request) {
  try {
    return await withOrgContext(request, async (context) => {
      requirePermission(context, { integrations: ["manage"] });
      const parsed = batch.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return Response.json({ error: "Select up to 25 valid lead records per request." }, { status: 400 });

      const { entity, ids } = parsed.data;
      const counts = { deleted: 0, missing: 0, linked: 0, failed: 0 };
      for (const id of new Set(ids)) {
        const result = await deleteLeadRecord(entity, id).catch(() => "failed" as const);
        counts[result] += 1;
      }
      return Response.json(counts);
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json({ error: "Could not delete the selected records." }, { status: 500 });
  }
}

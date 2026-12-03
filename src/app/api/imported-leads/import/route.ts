import { outreachHistoryField } from "@/lib/initial-outreach/content";
import { requirePermission, withOrgContext } from "@/lib/auth/context";
import { leadErrorResponse } from "@/lib/imported-leads/api";
import { baserowConnection } from "@/lib/imported-leads/baserow";
import { crmFields } from "@/lib/imported-leads/config";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { importLeads } from "@/lib/imported-leads/import";

export async function GET(request: Request) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { integrations: ["manage"] });
      if (new URL(request.url).searchParams.get("template") === "1") {
        return new Response([...crmFields, outreachHistoryField].join(",") + "\r\n", {
          headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="agentsdr-baserow-crm.csv"' },
        });
      }
      const connection = await baserowConnection();
      return Response.json((await connection.tables()).filter(({ id }) => id !== connection.target));
    });
  } catch (error) { return leadErrorResponse(error); }
}

export async function POST(request: Request) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { integrations: ["manage"] });
      const form = await request.formData().catch(() => null);
      if (!form) throw new ImportedLeadError("Upload a file or choose a Baserow source table.", 400);
      return Response.json(await importLeads(form));
    });
  } catch (error) { return leadErrorResponse(error); }
}

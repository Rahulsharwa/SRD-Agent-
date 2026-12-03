import { z } from "zod";
import { requirePermission, withOrgContext } from "@/lib/auth/context";
import { leadErrorResponse } from "@/lib/imported-leads/api";
import { listCrmLeads } from "@/lib/imported-leads/baserow";
import { initialView, viewConfig } from "@/lib/imported-leads/config";
import { deleteImportedLeads } from "@/lib/imported-leads/operations";
import { ImportedLeadError } from "@/lib/imported-leads/errors";

export async function GET(request: Request) {
  try {
    return await withOrgContext(request, async () => {
      const query = new URL(request.url).searchParams;
      const rawView = query.get("view");
      let decoded: unknown = initialView;
      try { if (rawView) decoded = JSON.parse(rawView); }
      catch { throw new ImportedLeadError("Invalid CRM filters.", 400); }
      const view = viewConfig.safeParse(decoded);
      const page = z.coerce.number().int().min(1).max(100_000).safeParse(query.get("page") ?? 1);
      if (!view.success || !page.success) throw new ImportedLeadError("Invalid CRM filters or page.", 400);
      return Response.json(await listCrmLeads(view.data, page.data, query.get("queue") === "research"));
    });
  } catch (error) { return leadErrorResponse(error); }
}

const deletion = z.object({
  ids: z.array(z.number().int().min(1).max(999_999_999_999)).min(1).max(50),
  tableRef: z.string().regex(/^[a-f0-9]{64}$/),
});

export async function DELETE(request: Request) {
  try {
    return await withOrgContext(request, async (context) => {
      requirePermission(context, { integrations: ["manage"] });
      const parsed = deletion.safeParse(await request.json().catch(() => null));
      if (!parsed.success) throw new ImportedLeadError("Select up to 50 imported leads from the current CRM table.", 400);
      return Response.json(await deleteImportedLeads([...new Set(parsed.data.ids)], parsed.data.tableRef));
    });
  } catch (error) { return leadErrorResponse(error); }
}

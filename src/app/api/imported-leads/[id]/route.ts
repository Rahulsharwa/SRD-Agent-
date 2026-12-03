import { z } from "zod";
import { requirePermission, withOrgContext } from "@/lib/auth/context";
import { leadErrorResponse } from "@/lib/imported-leads/api";
import { baserowConnection, crmTable } from "@/lib/imported-leads/baserow";
import { contactFields, tableId } from "@/lib/imported-leads/config";
import { generateInitialEmail, researchDigest } from "@/lib/initial-outreach/drafts";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { correctContact, leadDetails, previewMessage, researchLead, verifyContact } from "@/lib/imported-leads/operations";

const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("edit"), fields: z.partialRecord(z.enum(contactFields), z.string().max(500)) }),
  z.object({ action: z.enum(["research", "verify", "email", "sequence"]) }),
]);
type Context = { params: Promise<{ id: string }> };

async function rowId(ctx: Context) {
  const parsed = tableId.safeParse((await ctx.params).id);
  if (!parsed.success) throw new ImportedLeadError("Invalid lead ID.", 400);
  return parsed.data;
}

export async function GET(request: Request, ctx: Context) {
  try {
    return await withOrgContext(request, async () => Response.json(await leadDetails(await rowId(ctx))));
  } catch (error) { return leadErrorResponse(error); }
}

export async function POST(request: Request, ctx: Context) {
  try {
    return await withOrgContext(request, async (org) => {
      const parsed = action.safeParse(await request.json().catch(() => null));
      if (!parsed.success) throw new ImportedLeadError("Choose a supported lead operation.", 400);
      const data = parsed.data;
      requirePermission(org, data.action === "verify" || data.action === "edit" ? { integrations: ["manage"] } : { aiSettings: ["manage"] });
      const connection = await baserowConnection();
      await crmTable(connection);
      const lead = await connection.row(await rowId(ctx));
      if (data.action === "edit") return Response.json(await correctContact(connection, lead, data.fields));
      if (data.action === "verify") return Response.json(await verifyContact(connection, lead));
      if (data.action === "research") return Response.json(await researchLead(connection, lead, org.organizationName, request.signal));
      if (data.action === "email") return Response.json({
        content: await generateInitialEmail({ connection, lead, key: `${connection.tableRef}:${lead.id}`, digest: researchDigest(lead) },
          org.organizationName, request.signal),
      });
      return Response.json(await previewMessage(connection, lead, org.organizationName, request.signal, true));
    });
  } catch (error) { return leadErrorResponse(error); }
}

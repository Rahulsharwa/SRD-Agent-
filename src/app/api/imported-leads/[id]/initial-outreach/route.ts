import { z } from "zod";
import { requirePermission, withOrgContext } from "@/lib/auth/context";
import { leadErrorResponse } from "@/lib/imported-leads/api";
import { tableId } from "@/lib/imported-leads/config";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { emailContent, providerChoice } from "@/lib/initial-outreach/content";
import {
  approveResearch, composerState, generateInitialEmail, initialOutreachContext, publicDraft, saveInitialDraft, updateDraftReview,
} from "@/lib/initial-outreach/drafts";
import { initialReplies, refreshInitialDelivery, sendInitialEmail } from "@/lib/initial-outreach/send";
import { getInitialCampaign, initialSendingMode } from "@/lib/initial-outreach/settings";

const selection = {
  baseVersion: z.number().int().min(0).max(2_000_000_000), choice: providerChoice, campaignId: z.uuid().nullable(),
};
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approveResearch"), digest: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.object({ action: z.literal("generate") }),
  z.object({ action: z.literal("save"), content: emailContent, ...selection }),
  z.object({ action: z.literal("automatic"), ...selection, campaignId: z.uuid() }),
  z.object({ action: z.enum(["approve", "reject", "send", "refresh", "replies"]), draftId: z.uuid() }),
]);
const reference = z.string().regex(/^[0-9a-f]{64}$/);
type Context = { params: Promise<{ id: string }> };

async function getId(context: Context) {
  const id = tableId.safeParse((await context.params).id);
  if (!id.success) throw new ImportedLeadError("Invalid lead ID.", 400);
  return id.data;
}

export async function GET(request: Request, context: Context) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { aiSettings: ["manage"] });
      return Response.json(await composerState(await initialOutreachContext(await getId(context))));
    });
  } catch (error) { return leadErrorResponse(error); }
}

export async function POST(request: Request, context: Context) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { aiSettings: ["manage"] });
      const body = await request.json().catch(() => null);
      const input = command.safeParse(body);
      const ref = reference.safeParse(body?.tableRef);
      if (!input.success || !ref.success) throw new ImportedLeadError("Check the draft fields and selected provider.", 400);
      const data = input.data;
      if (["send", "automatic", "refresh", "replies"].includes(data.action)) requirePermission(org, { integrations: ["manage"] });
      const scope = await initialOutreachContext(await getId(context), ref.data);

      if (data.action === "approveResearch") {
        await approveResearch(scope, data.digest, org.userId);
      } else if (data.action === "generate") {
        return Response.json({ content: await generateInitialEmail(scope, org.organizationName, request.signal) });
      } else if (data.action === "save") {
        return Response.json({ version: publicDraft(await saveInitialDraft(scope, data, org.userId)) });
      } else if (data.action === "automatic") {
        const campaign = await getInitialCampaign(data.campaignId);
        if (campaign.status !== "active" || await initialSendingMode(data.campaignId) !== "automatic") {
          throw new ImportedLeadError("Automatic sending requires an active campaign with automatic mode.", 409);
        }
        const content = await generateInitialEmail(scope, org.organizationName, request.signal);
        const version = await saveInitialDraft(scope, { ...data, content }, org.userId);
        return Response.json({ version: publicDraft(await sendInitialEmail(scope, version.id, true)) });
      } else if (data.action === "approve" || data.action === "reject") {
        const version = await updateDraftReview(scope, data.draftId, data.action === "approve" ? "approved" : "rejected", org.userId);
        return Response.json({ version: publicDraft(version) });
      } else if (data.action === "send" || data.action === "refresh") {
        const version = data.action === "send" ? await sendInitialEmail(scope, data.draftId, false) : await refreshInitialDelivery(scope, data.draftId);
        return Response.json({ version: publicDraft(version) });
      } else if (data.action === "replies") {
        return Response.json({ replies: await initialReplies(scope, data.draftId) });
      }
      return Response.json(await composerState(scope));
    });
  } catch (error) { return leadErrorResponse(error); }
}

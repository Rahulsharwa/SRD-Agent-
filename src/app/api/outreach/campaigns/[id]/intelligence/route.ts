import { syncCampaignLeadToBaserow } from "@/lib/outreach/intelligence/crmSync";
import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { getCampaign, getCampaignLeadsPage } from "@/lib/outreach/campaigns";
import { IntelligenceError } from "@/lib/outreach/intelligence/errors";
import { campaignBrief, campaignSequence, campaignStep, draftText } from "@/lib/outreach/intelligence/types";
import { approveCampaignIntelligence, refineStep, saveCampaignIntelligence, suggestCampaign } from "@/lib/outreach/intelligence/strategy";
import { draftListQuery, listDrafts } from "@/lib/outreach/intelligence/drafts";
import { approveSequence, listSequenceLeads, sequenceListQuery, sequencePreviewPayload } from "@/lib/outreach/intelligence/sequencePreview";
import { approvePersonalized, generatePersonalized, personalizationContext, savePersonalized } from "@/lib/outreach/intelligence/personalization";
import { reviewCampaign } from "@/lib/outreach/intelligence/review";
import { leadPreviewPayload } from "@/lib/outreach/intelligence/preview";
import { renderEmailHtml } from "@/lib/initial-outreach/content";
import { requestSameDayQueueRefresh } from "@/lib/outreach/queueRefresh";

type Params = { params: Promise<{ id: string }> };
const leadFields = { leadId: z.uuid(), step: z.number().int().min(1).max(8) };
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("sync"), leadId: z.uuid() }),
  z.object({ action: z.literal("suggest"), instructions: z.string().max(3000), brief: campaignBrief.optional() }),
  z.object({ action: z.literal("save"), revision: z.number().int().min(0), mode: z.enum(["manual", "automatic"]), brief: campaignBrief, steps: campaignSequence, autosave: z.boolean().optional() }),
  z.object({ action: z.literal("approve"), revision: z.number().int().positive() }),
  z.object({ action: z.literal("refineStep"), index: z.number().int().min(0).max(7), request: z.string().trim().min(1).max(1500),
    brief: campaignBrief, steps: z.array(campaignStep).min(1).max(8) }),
  z.object({ action: z.literal("generate"), ...leadFields, part: z.enum(["all", "subject", "body"]), regenerate: z.boolean().optional(),
    // Rewrite with an instruction (V2 sequence writer): the other emails stay as they are.
    instruction: z.string().trim().max(1000).optional() }),
  z.object({ action: z.literal("edit"), ...leadFields, id: z.uuid(), content: draftText }),
  z.object({ action: z.literal("approveDraft"), ...leadFields, id: z.uuid() }),
  // A V2 lead's emails approved together (Preview, one lead at a time).
  z.object({ action: z.literal("approveSequence"), leadId: z.uuid() }),
]);
function failure(error: unknown) {
  const known = error instanceof IntelligenceError || error instanceof ImportedLeadError;
  return authContextErrorResponse(error) ?? Response.json({
    error: known ? error.message : error instanceof z.ZodError ? "Check the campaign, step and draft fields." : "Could not complete this campaign intelligence action.",
  }, { status: known ? error.status : error instanceof z.ZodError ? 400 : 500 });
}

export async function GET(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async () => {
      const id = z.uuid().parse((await params).id);
      const query = new URL(request.url).searchParams;
      if (query.has("review")) return Response.json(await reviewCampaign(id));
      if (query.has("sequences")) return Response.json(await listSequenceLeads(id, sequenceListQuery.parse(Object.fromEntries(query))));
      const sequence = query.get("sequence");
      if (sequence) return Response.json(await sequencePreviewPayload(id, z.uuid().parse(sequence)));
      if (query.has("drafts")) return Response.json(await listDrafts(id, draftListQuery.parse(Object.fromEntries(query))));
      const lead = query.get("lead");
      if (lead) {
        const step = z.coerce.number().int().min(1).max(8).parse(query.get("step") ?? "1");
        return Response.json(await leadPreviewPayload(id, z.uuid().parse(lead), step));
      }
      const campaign = await getCampaign(id);
      if (!campaign) throw new IntelligenceError("Campaign unavailable.", 404);
      const page = z.coerce.number().int().min(1).max(10000).parse(query.get("page") ?? "1");
      const audience = await getCampaignLeadsPage(id, { page });
      return Response.json({ intelligence: campaign.intelligence, audience, status: campaign.status });
    });
  } catch (error) { return failure(error); }
}

export async function POST(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const id = z.uuid().parse((await params).id);
      const input = actionSchema.parse(await request.json());
      if (input.action === "sync") return Response.json(await syncCampaignLeadToBaserow(id, input.leadId));
      if (input.action === "suggest") return Response.json(await suggestCampaign(id, input.instructions, org.organizationName, request.signal, input.brief));
      if (input.action === "save") {
        const { revision, mode, brief, steps } = input;
        return Response.json({ intelligence: await saveCampaignIntelligence(id, revision, { mode, brief, steps }, { autosave: input.autosave }) });
      }
      if (input.action === "approve") return Response.json({ intelligence: await approveCampaignIntelligence(id, input.revision, org.userId) });
      if (input.action === "refineStep") {
        return Response.json({ step: await refineStep(id, { brief: input.brief, steps: input.steps, index: input.index, request: input.request }, org.organizationName, request.signal) });
      }
      if (input.action === "approveSequence") {
        const result = await approveSequence(id, input.leadId, org.userId);
        if ((await getCampaign(id))?.status === "active") await requestSameDayQueueRefresh([id]);
        return Response.json(result);
      }
      const context = await personalizationContext(id, input.leadId, input.step);
      if (context.lead.currentStep >= input.step) throw new IntelligenceError("This step has already been sent.");
      if (input.action === "generate") {
        const draft = await generatePersonalized(context, input.part, org.organizationName, request.signal, input.regenerate, input.instruction || null);
        return Response.json({ draft, html: renderEmailHtml(draft.body) });
      }
      if (input.action === "approveDraft") {
        const draft = await approvePersonalized(context, input.id, org.userId);
        if (context.campaign.status === "active") await requestSameDayQueueRefresh([id]);
        return Response.json({ draft, html: renderEmailHtml(draft.body) });
      }
      if (context.draft?.id !== input.id) throw new IntelligenceError("A newer draft exists. Reload before editing.");
      const draft = await savePersonalized(context, input.content, context.draft?.evidence ?? [], true, org.userId);
      return Response.json({ draft, html: renderEmailHtml(draft.body) });
    });
  } catch (error) { return failure(error); }
}

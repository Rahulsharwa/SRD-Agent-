import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { getCampaign } from "@/lib/outreach/campaigns";
import { EmailitError } from "@/lib/outreach/emailit/api";
import { approveEmailitSequence, recordCampaignConsent, sequenceApproval, updateEmailitConsent } from "@/lib/outreach/emailit/campaign";
import { listEmailitConnections, setCampaignEmailitConnection } from "@/lib/outreach/emailit/connections";
import { emailitCampaignAnalytics } from "@/lib/outreach/emailit/analytics";

type Context = { params: Promise<{ id: string }> };
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("provider"), mailboxId: z.uuid().nullable() }),
  z.object({ action: z.literal("approve"), fingerprint: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.object({ action: z.literal("consent"), leadId: z.uuid(), evidence: z.string().trim().max(1500) }),
  z.object({ action: z.literal("consent-all"), evidence: z.string().trim().min(10).max(1500) }),
]);
function failure(error: unknown) {
  const expected = error instanceof EmailitError || error instanceof ImportedLeadError;
  return authContextErrorResponse(error) ?? Response.json({
    error: expected ? error.message : "Could not complete this Emailit campaign action.",
  }, { status: expected ? error.status : 500 });
}

export async function GET(request: Request, context: Context) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const campaign = await getCampaign((await context.params).id);
      if (!campaign) throw new EmailitError(404, "Campaign unavailable.");
      const fingerprint = sequenceApproval(campaign);
      return Response.json({ mailboxId: campaign.emailitMailboxId, approved: campaign.emailitApproval === fingerprint,
        fingerprint, connections: await listEmailitConnections(), analytics: await emailitCampaignAnalytics(campaign.id) });
    });
  } catch (error) { return failure(error); }
}
export async function PUT(request: Request, context: Context) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const id = (await context.params).id;
      const parsed = input.safeParse(await request.json().catch(() => null));
      if (!parsed.success) throw new EmailitError(400, "Invalid campaign configuration.");
      const data = parsed.data;
      const campaign = await getCampaign(id);
      if (!campaign) throw new EmailitError(404, "Campaign unavailable.");
      if (data.action === "consent-all") return Response.json({ ok: true, recorded: await recordCampaignConsent(id, data.evidence, org.userId) });
      if (data.action === "provider") await setCampaignEmailitConnection(id, data.mailboxId);
      if (data.action === "approve") await approveEmailitSequence(id, data.fingerprint);
      if (data.action === "consent") await updateEmailitConsent(id, data.leadId, data.evidence, org.userId);
      return Response.json({ ok: true });
    });
  } catch (error) { return failure(error); }
}

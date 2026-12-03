import { saveCampaignScheduling } from "@/lib/scheduling/campaign";
import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { calendly, calendlyProfile, calendlyTypes, SchedulingError } from "@/lib/scheduling/adapters";
import { cancelMeeting, confirmMeeting, getProposal, listMeetings, proposeMeeting, prospectConfirmationUrl, reconcileMeeting } from "@/lib/scheduling/gateway";
import { recordCalendlyWebhook, saveSchedulingSettings, schedulingSettings, settingsInput } from "@/lib/scheduling/settings";

const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("campaign"), campaignId: z.uuid(), eventType: z.string().max(300),
    bookingMode: z.enum(["manual", "automatic", "link"]).optional(),
    conferencing: z.enum(["provider", "zoom", "meet", "teams"]).optional() }),
  z.object({ action: z.literal("propose"), recordId: z.uuid(), enrollmentId: z.uuid().optional(), start: z.iso.datetime(),
    end: z.iso.datetime(), timezone: z.string().max(100), link: z.boolean().optional() }),
  z.object({ action: z.literal("confirm"), id: z.uuid(), start: z.iso.datetime(), prospectConfirmed: z.literal(true) }),
  z.object({ action: z.enum(["cancel", "reconcile"]), id: z.uuid() }),
  z.object({ action: z.literal("registerWebhook") }),
]);

function failure(error: unknown) {
  return authContextErrorResponse(error) ?? Response.json({
    error: error instanceof SchedulingError ? error.message : "Scheduling request failed. Check the provider connection and booking status.",
  }, { status: error instanceof SchedulingError ? (error.status === 401 || error.status === 403 ? 409 : error.status) : 502 });
}

export async function GET(request: Request) {
  try {
    return await withOrgContext(request, async (org) => {
      const params = new URL(request.url).searchParams;
      const { config, provider, credentials } = await schedulingSettings();
      if (params.has("eventTypes")) {
        requirePermission(org, { integrations: ["manage"] });
        return Response.json({ eventTypes: config.calendlyConnected ? await calendlyTypes(credentials.token) : [] });
      }
      if (params.has("record")) {
        requirePermission(org, { integrations: ["manage"] });
        const record = z.uuid().safeParse(params.get("record"));
        if (!record.success) return Response.json({ error: "Invalid CRM record." }, { status: 400 });
        const proposal = await getProposal(record.data);
        return Response.json({ proposal, provider, confirmationUrl: proposal && await prospectConfirmationUrl(proposal) });
      }
      return Response.json({ config, provider, ...(params.has("meetings") ? { meetings: await listMeetings() } : {}) });
    });
  } catch (error) { return failure(error); }
}

export async function PUT(request: Request) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const input = settingsInput.safeParse(await request.json().catch(() => null));
      if (!input.success) return Response.json({ error: "Check the scheduling settings." }, { status: 400 });
      return Response.json(await saveSchedulingSettings(input.data));
    });
  } catch (error) { return failure(error); }
}

export async function POST(request: Request) {
  try {
    return await withOrgContext(request, async (org) => {
      const parsed = action.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return Response.json({ error: "Check the scheduling action and confirmation." }, { status: 400 });
      const input = parsed.data;
      if (input.action === "registerWebhook") {
        requirePermission(org, { integrations: ["manage"] });
        const origin = publicAppUrl();
        if (!origin?.startsWith("https://")) throw new SchedulingError("Configure a public HTTPS AgentSDR URL before registering the webhook.");
        const { config, credentials } = await schedulingSettings();
        if (!config.calendlyConnected || !credentials.signingKey) throw new SchedulingError("Connect Calendly first.");
        const endpoint = new URL("/api/webhooks/calendly", origin);
        endpoint.searchParams.set("org", org.organizationId);
        if (config.webhookUri) return Response.json({ webhook: config.webhookUri, endpoint: endpoint.href });
        const profile = await calendlyProfile(credentials.token);
        const { resource } = await calendly(credentials.token, "webhook_subscriptions", z.object({ resource: z.object({ uri: z.string() }) }), {
          url: endpoint.href, events: ["invitee.created", "invitee.canceled"], organization: profile.current_organization,
          user: profile.uri, scope: "user", signing_key: credentials.signingKey,
        });
        await recordCalendlyWebhook(resource.uri);
        return Response.json({ webhook: resource.uri, endpoint: endpoint.href });
      }
      // Booking and cancellation can send invitations. Use the existing
      // integrations permission until a separate scheduling role exists.
      requirePermission(org, { integrations: ["manage"] });
      if (input.action === "campaign") return Response.json({ scheduling: await saveCampaignScheduling(input.campaignId, input) });
      if (input.action === "propose") return Response.json(await proposeMeeting(input));
      if (input.action === "confirm") return Response.json(await confirmMeeting(input.id, input.start, org.userId));
      if (input.action === "cancel") return Response.json((await cancelMeeting(input.id)) ?? { ok: true });
      return Response.json((await reconcileMeeting(input.id)) ?? { ok: true });
    });
  } catch (error) { return failure(error); }
}

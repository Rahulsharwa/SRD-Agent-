import { z } from "zod";
import { EmailitError } from "@/lib/outreach/emailit/api";
import { emailitConnection } from "@/lib/outreach/emailit/connections";
import { NextRequest, NextResponse } from "next/server";
import { listCampaigns, createCampaign } from "@/lib/outreach/campaigns";
import { withOrgContext, authContextErrorResponse, requirePermission } from "@/lib/auth/context";
import { parseCampaignPriority, type CampaignPriority } from "@/lib/campaigns/priority";
import { campaignContext } from "@/lib/outreach/v2/context";

// GET /api/outreach/campaigns — list campaigns with lead counts.
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async () => {
      const rows = await listCampaigns();
      return NextResponse.json({ campaigns: rows });
    });
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// POST /api/outreach/campaigns — { name, priority?, emailitMailboxId?, mode?, context? }: every new campaign is AI-personalized (ADR-005, D2)
export async function POST(req: NextRequest) {
  try {
    return await withOrgContext(req, async (org) => {
      let body: { name?: string; priority?: unknown; emailitMailboxId?: unknown; mode?: unknown; context?: unknown } | null;
      try {
        body = await req.json();
      } catch {
        return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
      }
      if (typeof body?.name !== "string" || !body.name.trim()) {
        return NextResponse.json({ error: "name is required" }, { status: 400 });
      }
      let priority: CampaignPriority | undefined;
      if (body.priority !== undefined) {
        const parsed = parseCampaignPriority(body.priority);
        if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
        priority = parsed.priority;
      }
      let emailitMailboxId: string | undefined;
      if (body.emailitMailboxId !== undefined) {
        requirePermission(org, { integrations: ["manage"] });
        const parsed = z.uuid().safeParse(body.emailitMailboxId);
        if (!parsed.success) return NextResponse.json({ error: "Choose a valid Emailit connection." }, { status: 400 });
        const connection = await emailitConnection(parsed.data);
        if (connection.mailbox.status === "disabled") {
          return NextResponse.json({ error: "Reconnect this Emailit connection first." }, { status: 409 });
        }
        emailitMailboxId = parsed.data;
      }
      const mode = z.enum(["manual", "automatic"]).safeParse(body.mode ?? "manual");
      if (!mode.success) return NextResponse.json({ error: "Choose manual or automatic approval." }, { status: 400 });
      // Every new AI campaign is V2 (Corporate, Event or Occasion), for good: the Sequence writer writes its
      // emails. Campaigns created before keep their own path; no new legacy campaign is made.
      if (body.context === undefined) return NextResponse.json({ error: "Choose a campaign type: Corporate, Event or Occasion." }, { status: 400 });
      const parsed = campaignContext.safeParse(body.context);
      if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Check the campaign context." }, { status: 400 });
      const context = parsed.data;
      const campaign = await createCampaign({ name: body.name, priority, emailitMailboxId, ai: { mode: mode.data }, context });
      return NextResponse.json({ campaign }, { status: 201 });
    });
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    if (error instanceof EmailitError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
}

import { reviewCampaign } from "@/lib/outreach/intelligence/review";
import { IntelligenceError } from "@/lib/outreach/intelligence/errors";
import { assertEmailitCampaignReady } from "@/lib/outreach/emailit/campaign";
import { EmailitError } from "@/lib/outreach/emailit/api";
import { after, NextRequest, NextResponse } from "next/server";
import { kickGenerationJob, startGenerationJob } from "@/lib/outreach/intelligence/jobs";
import { isV2Campaign } from "@/lib/outreach/v2/version";
import {
  getCampaign,
  updateCampaignName,
  updateCampaignSequence,
  setCampaignStatus,
  updateCampaignMailboxes,
  updateCampaignPriority,
  deleteCampaign,
  getCampaignStats,
} from "@/lib/outreach/campaigns";
import type { SequenceStep, CampaignStatus } from "@/lib/outreach/schema";
import { parseCampaignMailboxIds } from "@/lib/outreach/campaignMailboxes";
import { withOrgContext, authContextErrorResponse, requirePermission } from "@/lib/auth/context";
import { parseCampaignPriority, type CampaignPriority } from "@/lib/campaigns/priority";
import { listMailboxes } from "@/lib/outreach/mailboxes";
import { isPlatformConnected } from "@/lib/platform/credentials";
import { requestSameDayQueueRefresh } from "@/lib/outreach/queueRefresh";

// GET /api/outreach/campaigns/[id]
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await withOrgContext(_req, async () => {
      const { id } = await params;
      const campaign = await getCampaign(id);
      if (!campaign) return NextResponse.json({ error: "not found" }, { status: 404 });
      const stats = await getCampaignStats(id);
      return NextResponse.json({ campaign, stats });
    });
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    if (error instanceof EmailitError || error instanceof IntelligenceError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
}

// PATCH /api/outreach/campaigns/[id]: { name?, sequence?, status?, mailboxIds?, priority? }
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await withOrgContext(req, async (org) => {
      const { id } = await params;
      const campaign = await getCampaign(id);
      if (!campaign) return NextResponse.json({ error: "not found" }, { status: 404 });

      let body: { name?: string; sequence?: SequenceStep[]; status?: CampaignStatus; mailboxIds?: unknown; priority?: unknown };
      try {
        body = await req.json();
      } catch {
        return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
      }

      if (!body || typeof body !== "object" || (body.status && !["active", "paused", "draft", "completed"].includes(body.status))) {
        return NextResponse.json({ error: "Invalid campaign changes." }, { status: 400 });
      }
      if (body.sequence && campaign.intelligence) {
        return NextResponse.json({ error: "Edit the AI sequence in Campaign Intelligence." }, { status: 409 });
      }
      if (body.status === "active" && campaign.intelligence) {
        requirePermission(org, { integrations: ["manage"] });
        if (body.mailboxIds !== undefined || body.name !== undefined) {
          return NextResponse.json({ error: "Save configuration before launching the reviewed campaign." }, { status: 409 });
        }
        const review = await reviewCampaign(id);
        if (review.blockers.length) return NextResponse.json({ error: review.blockers.join(" "), review }, { status: 409 });
      }

      // Checked before anything is written, so a bad list changes nothing.
      let mailboxIds: string[] | null | undefined;
      if (body.mailboxIds !== undefined) {
        const parsed = parseCampaignMailboxIds(body.mailboxIds);
        if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
        mailboxIds = parsed.mailboxIds;
      }
      let priority: CampaignPriority | undefined;
      if (body.priority !== undefined) {
        const parsed = parseCampaignPriority(body.priority);
        if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
        priority = parsed.priority;
      }

      if (body.name !== undefined) {
        if (!body.name.trim()) return NextResponse.json({ error: "name is required" }, { status: 400 });
        await updateCampaignName(id, body.name);
      }
      if (body.sequence) await updateCampaignSequence(id, body.sequence);
      if (mailboxIds !== undefined && !(await updateCampaignMailboxes(id, mailboxIds))) {
        return NextResponse.json({ error: "One of those mailboxes is not connected to this organization" }, { status: 400 });
      }
      // A campaign whose chosen mailboxes were all removed would sit active
      // and send nothing; say so instead of launching it.
      const finalMailboxIds = mailboxIds !== undefined ? mailboxIds : campaign.mailboxIds;
      if (body.status === "active" && !campaign.emailitMailboxId) {
        const [googleConnected, available] = await Promise.all([isPlatformConnected("google"), listMailboxes()]);
        if (!googleConnected || !available.some((mailbox) => mailbox.provider === "gmail" && mailbox.status === "connected"
          && (!finalMailboxIds || finalMailboxIds.includes(mailbox.id)))) {
          return NextResponse.json({ error: "Connect a Google Workspace mailbox or select Emailit before launching." }, { status: 409 });
        }
      }
      if (body.status === "active" && campaign.emailitMailboxId) {
        await assertEmailitCampaignReady({ ...campaign, sequence: body.sequence ?? campaign.sequence });
      }
      if (body.status && !await setCampaignStatus(id, body.status, body.status === "active" ? campaign : undefined)) {
        return NextResponse.json({ error: "Campaign settings changed. Reload the campaign before continuing." }, { status: 409 });
      }
      if (priority !== undefined) await updateCampaignPriority(id, priority);
      // Starting an Urgent/High campaign, or raising a running one to that,
      // starts its leads today instead of at the next morning's queue build.
      const started = body.status === "active" && campaign.status !== "active";
      if (started || (priority !== undefined && priority !== campaign.priority)) await requestSameDayQueueRefresh([id]);
      // An automatic V2 campaign writes every lead's five emails now, in the background (the Sequence writer,
      // research first where it is missing); each email then sends on its date. A lead the writer holds
      // (thin research) waits for a person; the others carry on.
      if (started && isV2Campaign(campaign) && campaign.intelligence?.mode === "automatic") {
        try {
          const job = await startGenerationJob(id, { kind: "generate", steps: [1], createdBy: org.userId, organizationName: org.organizationName });
          if (job.status === "queued") after(() => { void kickGenerationJob(org.organizationId, job.id); });
        } catch (error) {
          // A writing job already running covers it; the scheduler writes anything still missing when it is due.
          if (!(error instanceof IntelligenceError)) throw error;
        }
      }

      const updated = await getCampaign(id);
      return NextResponse.json({ campaign: updated });
    });
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    if (error instanceof EmailitError || error instanceof IntelligenceError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
}

// DELETE /api/outreach/campaigns/[id]
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await withOrgContext(_req, async () => {
      const { id } = await params;
      await deleteCampaign(id);
      return NextResponse.json({ ok: true });
    });
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    if (error instanceof EmailitError || error instanceof IntelligenceError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
}

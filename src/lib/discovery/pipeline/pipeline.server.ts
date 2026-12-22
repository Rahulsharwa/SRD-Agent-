import "server-only";

import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { withApiUsage } from "@/lib/api-usage/track";
import { organizations } from "@/lib/auth/schema";
import { baserowWorkspaces } from "@/lib/baserow/schema";
import { addDiscoveryProspectToCrm } from "@/lib/crm/records";
import { db } from "@/lib/db";
import { baserowConnection, crmTable, withCrmWrite } from "@/lib/imported-leads/baserow";
import { contactFields, linkedinUrl as profileUrl, normalizedEmail, website, type Lead } from "@/lib/imported-leads/config";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { researchReportFields } from "@/lib/imported-leads/operations";
import { BUDGET_PAUSED, verifyEmailStatus } from "@/lib/imported-leads/research-providers";
import { upsertCompany } from "@/lib/leads/records";
import { people } from "@/lib/leads/schema";
import { researchPerson } from "@/lib/research/run";
import { personResearch } from "@/lib/research/store";
import { currentOrganizationId, inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { loadProviderConnection } from "@/lib/v2/provider-config";
import { discoveryCampaigns } from "../schema";
import { discoveredCompany } from "./company";
import { nextEmailToCheck, selectOutreachEmail } from "./email";
import { discoveryLeads } from "./schema";
import { structureCandidate } from "./signalhire";
import { lookUpProfile } from "./signalhire.server";
import { pipelineSwitches, type EmailCheck, type PipelinePhase, type StopReason } from "./types";

/**
 * Phases 2-5 of AI Keyword Discovery, one lead at a time, each lead through
 * every phase before the next starts (the n8n "Loop Over Items"):
 *
 *   2 Enrich   LinkedIn URL → SignalHire (instant) → identity, role, contacts
 *   3 Verify   email_1 → EmailVerify; email_2 only if email_1 is not sendable;
 *              selectOutreachEmail picks one. Invalid → the lead stops here.
 *   4 Research the shared research agent, fed SignalHire's profile so it is
 *              not bought twice. A failed run does not stop the lead.
 *   5 Sync     CRM record (default pipeline) + the Baserow CRM table row.
 *
 * Everything is in discovery_leads, so a driver lost to a restart resumes from
 * the lead's current phase. A phase switched off holds its leads; SignalHire
 * running out of credits pauses the campaign's pipeline with a note.
 */

const LEAD_GAP_MS = 1_000;
const LEASE_MS = 10 * 60_000;
const MAX_ATTEMPTS = 3;
const RESEARCH_TIMEOUT_MS = 5 * 60_000;
const driving = new Set<string>();
const STOP_ON_ERROR: Record<PipelinePhase, StopReason> = { enrich: "enrich_failed", verify: "verify_failed", research: "sync_failed", sync: "sync_failed" };

type LeadRow = typeof discoveryLeads.$inferSelect;
type StepResult = "advanced" | "waiting" | "paused";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const backoff = (attempts: number) => new Date(Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** Math.max(0, attempts - 1)));

async function update(lead: LeadRow, patch: Partial<typeof discoveryLeads.$inferInsert>) {
  await db.update(discoveryLeads).set({ ...patch, updatedAt: new Date() })
    .where(and(inOrg(discoveryLeads), eq(discoveryLeads.id, lead.id)));
}

async function stop(lead: LeadRow, reason: StopReason, patch: Partial<typeof discoveryLeads.$inferInsert> = {}) {
  await update(lead, { ...patch, stage: "stopped", stopReason: reason, leaseUntil: null });
}

/** A failure that may pass: retried with backoff, then the lead stops. */
async function failed(lead: LeadRow, phase: PipelinePhase, message: string, reason: StopReason): Promise<StepResult> {
  const attempts = lead.attempts + 1;
  const status = { [`${phase}Status`]: "failed" } as Partial<typeof discoveryLeads.$inferInsert>;
  if (attempts >= MAX_ATTEMPTS) await stop(lead, reason, { ...status, attempts, lastError: message });
  else await update(lead, { attempts, lastError: message, nextAttemptAt: backoff(attempts), leaseUntil: null });
  return "advanced";
}

async function pausePipeline(campaignId: string, note: string) {
  await db.update(discoveryCampaigns).set({ pipelinePaused: true, pipelineNote: note, updatedAt: new Date() })
    .where(and(inOrg(discoveryCampaigns), eq(discoveryCampaigns.id, campaignId)));
}

// ── Phase 2 ──────────────────────────────────────────────────────────────────
async function enrich(lead: LeadRow): Promise<StepResult> {
  await update(lead, { enrichStatus: "running" });
  const answer = await lookUpProfile(lead.linkedinUrl);
  switch (answer.kind) {
    case "not_connected":
      await update(lead, { enrichStatus: "pending", leaseUntil: null });
      await pausePipeline(lead.campaignId, "Connect SignalHire in Settings to enrich leads.");
      return "paused";
    case "rejected":
      await update(lead, { enrichStatus: "pending", leaseUntil: null });
      await pausePipeline(lead.campaignId, answer.status === 402
        ? "SignalHire credits ran out. Add credits, then resume." : "SignalHire rejected the API key. Check it in Settings, then resume.");
      return "paused";
    case "rate_limited":
      await update(lead, { enrichStatus: "pending", nextAttemptAt: new Date(Date.now() + 60_000), leaseUntil: null });
      return "waiting";
    case "budget":
      await update(lead, { enrichStatus: "pending", leaseUntil: null });
      await pausePipeline(lead.campaignId, BUDGET_PAUSED("SignalHire"));
      return "paused";
    case "error":
      return failed(lead, "enrich", answer.message, "enrich_failed");
    case "missing_row":
      return failed(lead, "enrich", "SignalHire did not answer for this profile.", "enrich_failed");
  }
  const { row, creditsLeft } = answer;
  const status = row.status.toLowerCase();
  if (status === "credits_are_over") {
    await update(lead, { enrichStatus: "pending", creditsLeft, leaseUntil: null });
    await pausePipeline(lead.campaignId, "SignalHire credits ran out. Add credits, then resume.");
    return "paused";
  }
  if (status === "duplicate_query") {
    // SignalHire is still answering an earlier request for this profile.
    return failed(lead, "enrich", "SignalHire is still processing an earlier request for this profile.", "enrich_failed");
  }
  if (status !== "success" || !row.candidate) {
    await stop(lead, "no_match", { enrichStatus: "skipped", creditsLeft, enrichedAt: new Date(), lastError: null });
    return "advanced";
  }
  const enrichment = structureCandidate(row, { creditsLeft });
  const base = { enrichment, enrichStatus: "done" as const, enrichedAt: new Date(enrichment.enriched_at), creditsLeft, attempts: 0, lastError: null };
  await linkCompany(lead.personId, enrichment);
  if (!enrichment.email_1) {
    await stop(lead, "no_email", { ...base, verifyStatus: "skipped" });
    return "advanced";
  }
  await update(lead, { ...base, stage: "verify" });
  return "advanced";
}

// ── Phase 3 ──────────────────────────────────────────────────────────────────
async function verify(lead: LeadRow): Promise<StepResult> {
  const candidates = [lead.enrichment?.email_1 ?? "", lead.enrichment?.email_2 ?? ""].filter(Boolean);
  const checks: EmailCheck[] = [...lead.emailChecks];
  await update(lead, { verifyStatus: "running" });
  for (let next = nextEmailToCheck(candidates, checks); next; next = nextEmailToCheck(candidates, checks)) {
    try {
      const answer = await verifyEmailStatus(next);
      checks.push({ email: next, status: answer.status.toLowerCase(), subStatus: answer.subStatus, checkedAt: new Date().toISOString() });
      await update(lead, { emailChecks: checks });
    } catch (error) {
      const message = error instanceof ImportedLeadError ? error.message : "Email verification failed.";
      if (error instanceof ImportedLeadError && error.code === "budget_limit") {
        await update(lead, { verifyStatus: "pending", leaseUntil: null });
        await pausePipeline(lead.campaignId, message);
        return "paused";
      }
      if (/Connect EmailVerify/.test(message)) {
        await update(lead, { verifyStatus: "pending", leaseUntil: null });
        await pausePipeline(lead.campaignId, "Connect EmailVerify in Settings to verify emails.");
        return "paused";
      }
      return failed({ ...lead, emailChecks: checks }, "verify", message, "verify_failed");
    }
  }
  const choice = selectOutreachEmail(checks);
  const verifiedAt = new Date();
  if (choice.status !== "valid" || !choice.email) {
    await stop(lead, "invalid_email", { verifyStatus: "invalid", verifiedAt, attempts: 0, lastError: null });
    return "advanced";
  }
  await claimEmail(lead.personId, choice.email);
  await update(lead, { verifyStatus: "done", outreachEmail: choice.email, verifiedAt, stage: "research", attempts: 0, lastError: null });
  return "advanced";
}

/**
 * Gives the person the company SignalHire names, when they have none: a
 * campaign only writes to a person whose company is known.
 */
export async function linkCompany(personId: string, enrichment: Parameters<typeof discoveredCompany>[0]) {
  const company = discoveredCompany(enrichment);
  if (!company) return;
  await db.transaction(async (tx) => {
    const row = await upsertCompany(tx, { ...company, source: "lead_discovery" });
    if (!row) return;
    await tx.update(people).set({ companyId: row.id, updatedAt: new Date() })
      .where(and(inOrg(people), eq(people.id, personId), isNull(people.companyId)));
  });
}

/** Gives the person their verified address when they have none and nobody else holds it. */
async function claimEmail(personId: string, email: string) {
  await db.execute(sql`UPDATE people SET email = ${email}, updated_at = now()
    WHERE organization_id = ${currentOrganizationId()} AND id = ${personId} AND email IS NULL
      AND NOT EXISTS (SELECT 1 FROM people other WHERE other.organization_id = ${currentOrganizationId()} AND lower(other.email) = lower(${email}))`);
}

// ── Phase 4 ──────────────────────────────────────────────────────────────────
async function research(lead: LeadRow): Promise<StepResult> {
  await update(lead, { researchStatus: "running" });
  const [org] = await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, currentOrganizationId()));
  const profile = lead.enrichment;
  const evidence = profile ? {
    label: "SignalHire professional profile", url: lead.linkedinUrl,
    text: [profile.person_name, profile.headline, profile.job_title && `${profile.job_title} at ${profile.company_name}`,
      profile.company_size && `Company size ${profile.company_size}`, profile.company_industry, profile.location,
      profile.professional_summary, profile.key_expertise && `Skills: ${profile.key_expertise}`,
      profile.last_experience && `Previously ${profile.last_experience}`, profile.education_history]
      .filter(Boolean).join(" · ").slice(0, 2500),
  } : null;
  try {
    await withApiUsage({ campaignId: lead.campaignId, agent: "research" }, () => researchPerson(lead.personId, org?.name ?? "", AbortSignal.timeout(RESEARCH_TIMEOUT_MS), {
      signalHire: { evidence, note: "" },
      verifiedEmail: lead.outreachEmail ? { email: lead.outreachEmail, status: "Verified", checkedAt: lead.verifiedAt ?? new Date() } : undefined,
    }));
    await update(lead, { researchStatus: "done", researchedAt: new Date(), stage: "sync", attempts: 0, lastError: null });
  } catch (error) {
    // Research is context, not a gate: the lead still reaches the CRM.
    console.warn("[lead-discovery] research failed", lead.id, error instanceof Error ? error.message : error);
    const message = error instanceof Error && error.message ? error.message.slice(0, 300) : "Research could not be completed.";
    await update(lead, { researchStatus: "failed", researchedAt: new Date(), stage: "sync", attempts: 0, lastError: message });
  }
  return "advanced";
}

// ── Phase 5 ──────────────────────────────────────────────────────────────────
async function sync(lead: LeadRow): Promise<StepResult> {
  await update(lead, { syncStatus: "running" });
  let crmRecordId = lead.crmRecordId;
  try {
    if (!crmRecordId) {
      const result = await db.transaction((tx) => addDiscoveryProspectToCrm(tx, {
        personId: lead.personId, campaignId: lead.campaignId, executionId: lead.executionId ?? "",
      }));
      crmRecordId = result.record.id;
      await update(lead, { crmRecordId });
    }
  } catch {
    return failed(lead, "sync", "The CRM record could not be created.", "sync_failed");
  }
  let baserowRowId = lead.baserowRowId;
  let note: string | null = null;
  const baserow = await loadProviderConnection("baserow");
  if (baserow?.values.tableId) {
    try {
      baserowRowId = await syncBaserow(lead);
    } catch (error) {
      const message = error instanceof ImportedLeadError ? error.message : "Baserow could not be updated.";
      if (error instanceof ImportedLeadError && error.status === 409 && /in progress/.test(message)) {
        await update(lead, { syncStatus: "pending", nextAttemptAt: new Date(Date.now() + 15_000), leaseUntil: null });
        return "waiting";
      }
      return failed({ ...lead, crmRecordId }, "sync", message, "sync_failed");
    }
  } else if (!await baserowSyncOn()) note = "Baserow is not connected: added to the CRM only.";
  // A failed research run's reason stays visible on the lead.
  const lastError = [lead.researchStatus === "failed" ? lead.lastError : null, note].filter(Boolean).join(" ") || null;
  await update(lead, { syncStatus: "done", baserowRowId, syncedAt: new Date(), stage: "done", leaseUntil: null, attempts: 0, lastError });
  return "advanced";
}

/** The Baserow sync carries every discovered lead to the Leads CRM workspace (Leads, Discovered Leads) when it is on. */
async function baserowSyncOn(): Promise<boolean> {
  const [row] = await db.select({ on: baserowWorkspaces.syncEnabled }).from(baserowWorkspaces)
    .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.purpose, "leads_crm")));
  return row?.on === true;
}

async function syncBaserow(lead: LeadRow) {
  const connection = await baserowConnection();
  await crmTable(connection);
  const [person] = await db.select().from(people).where(and(inOrg(people), eq(people.id, lead.personId)));
  const profile = lead.enrichment;
  const fields: Lead["fields"] = {
    Name: profile?.person_name || person?.fullName || "",
    Company: profile?.company_name || "",
    Email: lead.outreachEmail ?? "",
    "LinkedIn URL": profileUrl(lead.linkedinUrl),
    Industry: profile?.company_industry ?? "",
    Position: profile?.job_title || person?.title || "",
    Location: profile?.location ?? "",
    // SignalHire gives a bare domain ("acme.com").
    "Company Website": website(withScheme(profile?.company_website ?? "")),
    "Email Verification": "Verified",
    "Verified Email": lead.outreachEmail ?? "",
    "Verified At": (lead.verifiedAt ?? new Date()).toISOString(),
    "Verification Notes": "EmailVerify: " + (lead.emailChecks.map((check) => `${check.email} ${check.status}`).join(", ") || "not checked"),
  };
  const research = await personResearch(lead.personId);
  if (research?.report) {
    const sources = research.sources.map(({ id, label, url, excerpt }) => ({ id, label, url, text: excerpt }));
    Object.assign(fields, researchReportFields(research.report, sources, research.verificationNotes, research.researchedAt));
  }
  for (const key of contactFields) fields[key] = (fields[key] ?? "").slice(0, 500);

  return withCrmWrite(connection, async () => {
    const existing = lead.baserowRowId ?? await findRow(connection, fields);
    if (existing) return (await connection.update(existing, fields)).id;
    const created = await connection.create([fields]);
    const id = created.items[0]?.id;
    if (!id) throw new ImportedLeadError("Baserow did not return the new row.", 502);
    return id;
  });
}

const withScheme = (value: string) => value && !/^https?:\/\//i.test(value) ? `https://${value}` : value;

/** The CRM table row for this contact: same email, else same LinkedIn profile. */
async function findRow(connection: Awaited<ReturnType<typeof baserowConnection>>, fields: Lead["fields"]) {
  for (const [field, value] of [["Email", normalizedEmail(fields.Email ?? "")], ["LinkedIn URL", fields["LinkedIn URL"] ?? ""]] as const) {
    if (!value) continue;
    const batch = await connection.rows(connection.target, { size: 5, [`filter__${field}__equal`]: value, include: "Name,Email,LinkedIn URL" });
    if (batch.results[0]) return batch.results[0].id;
  }
  return null;
}

// ── Driver ───────────────────────────────────────────────────────────────────
type CampaignState = { paused: boolean; switches: ReturnType<typeof pipelineSwitches> };

async function campaignState(campaignId: string): Promise<CampaignState | null> {
  const [row] = await db.select({ paused: discoveryCampaigns.pipelinePaused, phases: discoveryCampaigns.pipelinePhases })
    .from(discoveryCampaigns).where(and(inOrg(discoveryCampaigns), eq(discoveryCampaigns.id, campaignId)));
  return row ? { paused: row.paused, switches: pipelineSwitches(row.phases) } : null;
}

/** Leases the campaign's next due lead whose phase is switched on; oldest first. */
async function claimLead(campaignId: string, switches: CampaignState["switches"]) {
  const open = (Object.keys(switches) as PipelinePhase[]).filter((phase) => switches[phase]);
  if (!open.length) return null;
  const now = new Date();
  const [candidate] = await db.select({ id: discoveryLeads.id }).from(discoveryLeads).where(and(
    inOrg(discoveryLeads), eq(discoveryLeads.campaignId, campaignId), inArray(discoveryLeads.stage, open),
    lte(discoveryLeads.nextAttemptAt, now), or(isNull(discoveryLeads.leaseUntil), lte(discoveryLeads.leaseUntil, now)),
  )).orderBy(asc(discoveryLeads.createdAt)).limit(1);
  if (!candidate) return null;
  const [lead] = await db.update(discoveryLeads).set({ leaseUntil: new Date(Date.now() + LEASE_MS) }).where(and(
    inOrg(discoveryLeads), eq(discoveryLeads.id, candidate.id), or(isNull(discoveryLeads.leaseUntil), lte(discoveryLeads.leaseUntil, now)),
  )).returning();
  return lead ?? null;
}

async function step(lead: LeadRow): Promise<StepResult> {
  switch (lead.stage) {
    case "enrich": return enrich(lead);
    case "verify": return verify(lead);
    case "research": return research(lead);
    case "sync": return sync(lead);
    default: return "advanced";
  }
}

/** Works the campaign's leads, one at a time, until none is due or the pipeline is paused. */
export async function drivePipeline(campaignId: string, options: { gapMs?: number; maxLeads?: number; onStep?: (lead: LeadRow, result: StepResult) => void } = {}) {
  let worked = 0;
  for (;;) {
    const state = await campaignState(campaignId);
    if (!state) return "missing" as const;
    if (state.paused) return "paused" as const;
    let lead = await claimLead(campaignId, state.switches);
    if (!lead) return "idle" as const;
    // Take this lead through every open phase before the next one starts.
    for (;;) {
      const current = lead;
      const result = await step(current).catch((error: unknown) => {
        console.error("[lead-discovery] pipeline step failed", current.id, current.stage, error);
        return failed(current, current.stage as PipelinePhase, "Unexpected error.", STOP_ON_ERROR[current.stage as PipelinePhase]);
      });
      options.onStep?.(lead, result);
      if (result === "paused") return "paused" as const;
      const [next] = await db.select().from(discoveryLeads).where(and(inOrg(discoveryLeads), eq(discoveryLeads.id, lead.id)));
      if (!next || result === "waiting" || ["done", "stopped"].includes(next.stage) || next.nextAttemptAt > new Date()) break;
      const now = await campaignState(campaignId);
      if (!now || now.paused || !now.switches[next.stage as PipelinePhase]) break;
      lead = next;
    }
    await db.update(discoveryLeads).set({ leaseUntil: null }).where(and(inOrg(discoveryLeads), eq(discoveryLeads.id, lead.id)));
    worked += 1;
    if (options.maxLeads && worked >= options.maxLeads) return "limit" as const;
    await wait(options.gapMs ?? LEAD_GAP_MS);
  }
}

/** Starts working a campaign's pipeline in the background; a second kick while one runs is a no-op. */
export function kickPipeline(campaignId: string) {
  if (driving.has(campaignId)) return false;
  const organizationId = currentOrganizationId();
  driving.add(campaignId);
  void runInOrganization(organizationId, () => drivePipeline(campaignId))
    .catch((error) => console.error("[lead-discovery] pipeline stopped", campaignId, error))
    .finally(() => driving.delete(campaignId));
  return true;
}

/** Kicks every campaign, in every organization, with a lead due (the scheduler's discovery-live job). */
export async function resumePipelines() {
  const rows = await db.execute<{ campaign_id: string; organization_id: string }>(sql`
    SELECT DISTINCT l.campaign_id, l.organization_id FROM discovery_leads l
    JOIN discovery_campaigns c ON c.id = l.campaign_id AND c.organization_id = l.organization_id
    WHERE l.stage NOT IN ('done','stopped') AND l.next_attempt_at <= now()
      AND (l.lease_until IS NULL OR l.lease_until <= now()) AND NOT c.pipeline_paused
    LIMIT 50`);
  let kicked = 0;
  for (const row of rows) {
    if (await runInOrganization(row.organization_id, async () => kickPipeline(row.campaign_id))) kicked += 1;
  }
  return kicked;
}

// ── Controls ─────────────────────────────────────────────────────────────────
export async function setPipelinePaused(campaignId: string, paused: boolean) {
  await db.update(discoveryCampaigns).set({ pipelinePaused: paused, pipelineNote: paused ? "Paused by a person. Resume to continue." : null, updatedAt: new Date() })
    .where(and(inOrg(discoveryCampaigns), eq(discoveryCampaigns.id, campaignId)));
  if (!paused) kickPipeline(campaignId);
}

export async function setPhaseSwitch(campaignId: string, phase: PipelinePhase, on: boolean) {
  await db.update(discoveryCampaigns)
    .set({ pipelinePhases: sql`${discoveryCampaigns.pipelinePhases} || ${JSON.stringify({ [phase]: on })}::jsonb`, updatedAt: new Date() })
    .where(and(inOrg(discoveryCampaigns), eq(discoveryCampaigns.id, campaignId)));
  if (on) kickPipeline(campaignId);
}

/** Puts stopped leads back at the phase that stopped them (not "no match": SignalHire would charge again for the same answer). */
export async function retryStopped(campaignId: string) {
  const retryable: StopReason[] = ["enrich_failed", "verify_failed", "sync_failed"];
  const result = await db.update(discoveryLeads).set({
    stage: sql`CASE stop_reason WHEN 'enrich_failed' THEN 'enrich' WHEN 'verify_failed' THEN 'verify' ELSE 'sync' END`,
    stopReason: null, attempts: 0, lastError: null, nextAttemptAt: new Date(), leaseUntil: null, updatedAt: new Date(),
  }).where(and(inOrg(discoveryLeads), eq(discoveryLeads.campaignId, campaignId), eq(discoveryLeads.stage, "stopped"),
    inArray(discoveryLeads.stopReason, retryable))).returning({ id: discoveryLeads.id });
  if (result.length) kickPipeline(campaignId);
  return result.length;
}

/** Queues people an earlier live run of this campaign saved before the pipeline existed. */
export async function enqueueExisting(campaignId: string) {
  const rows = await db.execute<{ id: string }>(sql`
    INSERT INTO discovery_leads (organization_id, campaign_id, execution_id, person_id, linkedin_url)
    SELECT DISTINCT ON (p.id) p.organization_id, ${campaignId}::uuid, (p.raw->>'discoveryExecutionId')::uuid, p.id,
      'https://www.linkedin.com/in/' || p.linkedin_url
    FROM people p
    WHERE p.organization_id = ${currentOrganizationId()} AND p.raw->>'discoveryCampaignId' = ${campaignId} AND p.linkedin_url IS NOT NULL
    ON CONFLICT (organization_id, campaign_id, person_id) DO NOTHING
    RETURNING id`);
  if (rows.length) kickPipeline(campaignId);
  return rows.length;
}


import "server-only";
import { and, asc, eq, inArray, lt, or, isNull, sql } from "drizzle-orm";
import { recordAudit } from "@/lib/audit/events";
import { operatorOrganizationId } from "@/lib/auth/context";
import { organizations } from "@/lib/auth/schema";
import { db, sqlClient } from "@/lib/db";
import { forgetOrganizationDeletion, isOrganizationBeingDeleted } from "@/lib/outbound/guard.server";
import { runInOrganization } from "@/lib/tenancy/scope";
import { appendLedger } from "./ledger";
import { inventoryExternal, processExternal, verifyExternal, type ExternalDeps } from "./external.server";
import { countWhere, deletionPlan, orphanedUsers, runAction } from "./postgres.server";
import { tenantDeletionJobs, tenantDeletionResources, type TenantDeletionJobRow } from "./schema";
import { DELETION_STEPS, type DeletionStepKey } from "./steps";

/**
 * An organization's deletion, step by step in the order of
 * docs/baserow-cloud/plan.md §3.9 (steps.ts). Requested by an owner (the
 * organization is closed to everyone at once: auth/context.ts, API keys, MCP
 * and the outbound guard all refuse it); run by the platform job
 * `tenant-deletion` or `scripts/run-tenant-deletion.ts`.
 *
 * Each step is idempotent and the job remembers the next one, so a crash or a
 * deploy resumes where it stopped. A step may ask to wait (in-flight work);
 * the job is then picked up again later. Five failures in a row stop it as
 * `failed` for a person (the error is kept; nothing is undone).
 *
 * The job row is a platform row with no foreign key to the organization: it
 * outlives it, and its `evidence` keeps what was removed, when and by whom —
 * counts, ids and table names, no personal data.
 */

const LEASE_MS = 10 * 60_000;
const FENCE_WAIT_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;

export class DeletionRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** The organization this instance is run by (the platform operator's); it can never be deleted here. */
async function isOperatorOrganization(organizationId: string): Promise<boolean> {
  return (await operatorOrganizationId()) === organizationId;
}

export async function requestOrganizationDeletion(input: { organizationId: string; requestedBy: string; deleteBaserowWorkspaces: boolean; confirmName: string }): Promise<TenantDeletionJobRow> {
  const [org] = await db.select({ id: organizations.id, name: organizations.name }).from(organizations).where(eq(organizations.id, input.organizationId));
  if (!org) throw new DeletionRequestError("Organization not found.", 404);
  if (input.confirmName.trim() !== org.name) throw new DeletionRequestError("Type the organization's name exactly to confirm.", 400);
  if (await isOperatorOrganization(org.id)) throw new DeletionRequestError("The organization that runs this AgentSDR instance cannot be deleted here.", 409);
  const [job] = await db.insert(tenantDeletionJobs).values({
    organizationId: org.id, organizationName: org.name, requestedBy: input.requestedBy, deleteBaserowWorkspaces: input.deleteBaserowWorkspaces,
    evidence: { requestedAt: new Date().toISOString(), requestedBy: input.requestedBy, deleteBaserowWorkspaces: input.deleteBaserowWorkspaces },
  }).onConflictDoNothing().returning();
  forgetOrganizationDeletion(org.id);
  if (!job) throw new DeletionRequestError("Deletion has already been requested for this organization.", 409);
  await runInOrganization(org.id, () => recordAudit(db, {
    actor: input.requestedBy, action: "organization.deletion_requested", targetType: "organization", targetId: org.id,
    details: { jobId: job.id, deleteBaserowWorkspaces: input.deleteBaserowWorkspaces },
  }));
  return job;
}

/** Cancel a job that has not deleted anything yet (before the external step). */
export async function cancelOrganizationDeletion(jobId: string, by: string): Promise<boolean> {
  const external = DELETION_STEPS.findIndex((s) => s.key === "external");
  const [job] = await db.update(tenantDeletionJobs).set({ status: "cancelled", finishedAt: new Date(), error: `Cancelled by ${by}`, updatedAt: new Date() })
    .where(and(eq(tenantDeletionJobs.id, jobId), inArray(tenantDeletionJobs.status, ["requested", "running"]), lt(tenantDeletionJobs.step, external),
      or(isNull(tenantDeletionJobs.leaseUntil), lt(tenantDeletionJobs.leaseUntil, new Date())))).returning();
  if (job) forgetOrganizationDeletion(job.organizationId);
  return Boolean(job);
}

type StepResult = { done: true; evidence?: Record<string, unknown> } | { done: false; wait: string };
type StepContext = { job: TenantDeletionJobRow; deps: ExternalDeps };

const exec = async (statement: string, params: unknown[]) => {
  const result = await sqlClient().unsafe(statement, params as never[]);
  return (result as unknown as { count: number }).count ?? 0;
};

const STEP_HANDLERS: Record<DeletionStepKey, (ctx: StepContext) => Promise<StepResult>> = {
  // 1. Nothing starts: campaigns, numbers and sync paused; automatic CRM sends taken back.
  async disable_execution({ job }) {
    const o = job.organizationId;
    return { done: true, evidence: {
      emailCampaignsPaused: await exec(`update outreach_campaigns set status = 'paused', updated_at = now() where organization_id = $1 and status = 'active'`, [o]),
      whatsappCampaignsPaused: await exec(`update whatsapp_campaigns set status = 'paused', updated_at = now() where organization_id = $1 and status = 'active'`, [o]),
      linkedinCampaignsPaused: await exec(`update "Campaign" set status = 'PAUSED' where "organizationId" = $1 and status = 'ACTIVE'`, [o]),
      callCampaignsPaused: await exec(`update call_campaigns set status = 'paused', updated_at = now() where organization_id = $1 and status = 'active'`, [o]),
      callingNumbersPaused: await exec(`update calling_stations set status = 'paused', updated_at = now() where organization_id = $1 and status = 'active'`, [o]),
      baserowSyncStopped: await exec(`update baserow_workspaces set sync_enabled = false, updated_at = now() where organization_id = $1 and sync_enabled`, [o]),
      autoSendsTakenBack: await exec(`update crm_drafts d set auto_send_at = null from crm_records r where r.id = d.crm_record_id and r.organization_id = $1 and d.auto_send_at is not null`, [o]),
    } };
  },
  // 2. Queued work is cancelled.
  async cancel_pending({ job }) {
    const o = job.organizationId;
    const note = "Organization deleted";
    return { done: true, evidence: {
      importsCancelled: await exec(`update import_runs set status = 'cancelled' where organization_id = $1 and status in ('uploaded', 'queued', 'running')`, [o]),
      importChunksFailed: await exec(`update import_chunks set status = 'failed', error = $2, updated_at = now() where organization_id = $1 and status = 'pending'`, [o, note]),
      generationJobsCancelled: await exec(`update outreach_generation_jobs set status = 'cancelled', updated_at = now() where organization_id = $1 and status in ('queued', 'running', 'cancelling')`, [o]),
      stationMessagesFailed: await exec(`update station_message_jobs set status = 'failed', error = $2 where organization_id = $1 and status = 'queued'`, [o, note]),
      callsCancelled: await exec(`update call_sessions set status = 'failed', error = $2, updated_at = now() where organization_id = $1 and status = 'pending'`, [o, note]),
      socialDispatchesCancelled: await exec(`update social_dispatches set status = 'cancelled', updated_at = now() where organization_id = $1 and status in ('waiting_approval', 'scheduled')`, [o]),
      crmJobsFailed: await exec(`update crm_jobs set status = 'failed', failed_at = now(), completed_at = now(), last_error = $2, updated_at = now() where organization_id = $1 and status = 'queued'`, [o, note]),
      inboundEventsClosed: await exec(`update crm_webhook_events set processed = true, status = 'ok', error = $2 where organization_id = $1 and not processed`, [o, note]),
    } };
  },
  // 3. Work already claimed is fenced (its leases bumped, so a late finish writes nothing) and waited for.
  async fence_workers({ job }) {
    const o = job.organizationId;
    await exec(`update baserow_sync_outbox set lease_version = lease_version + 1 where organization_id = $1`, [o]);
    await exec(`update outreach_emails e set lease_version = e.lease_version + 1 from outreach_leads l, outreach_campaigns c
      where l.id = e.lead_id and c.id = l.campaign_id and c.organization_id = $1 and e.status = 'scheduled'`, [o]);
    const rows = await sqlClient().unsafe(`select
      (select count(*) from crm_jobs where organization_id = $1 and status = 'running')
      + (select count(*) from station_message_jobs where organization_id = $1 and status = 'claimed')
      + (select count(*) from call_sessions where organization_id = $1 and status = 'in_progress' and updated_at > now() - interval '2 hours')
      + (select count(*) from import_chunks where organization_id = $1 and status = 'running' and lease_until > now())
      + (select count(*) from baserow_sync_outbox where organization_id = $1 and lease_until > now())
      + (select count(*) from outreach_emails e join outreach_leads l on l.id = e.lead_id join outreach_campaigns c on c.id = l.campaign_id
           where c.organization_id = $1 and e.status = 'scheduled' and e.created_at > now() - interval '5 minutes') as n`, [o]);
    const inFlight = Number((rows[0] as unknown as { n: number }).n);
    const since = typeof job.evidence.fenceStartedAt === "string" ? Date.parse(job.evidence.fenceStartedAt) : Date.now();
    if (inFlight > 0 && Date.now() - since < FENCE_WAIT_MS) {
      await db.update(tenantDeletionJobs).set({ evidence: { ...job.evidence, fenceStartedAt: new Date(since).toISOString() } }).where(eq(tenantDeletionJobs.id, job.id));
      return { done: false, wait: `${inFlight} item(s) still in flight` };
    }
    return { done: true, evidence: { inFlightAtFence: inFlight, fencedAt: new Date().toISOString() } };
  },
  // 4. Normal synchronization stops: nothing more is pushed to Baserow or taken from it.
  async stop_sync({ job }) {
    const o = job.organizationId;
    return { done: true, evidence: {
      syncPushesDropped: await exec(`delete from baserow_sync_outbox where organization_id = $1`, [o]),
      syncEventsDropped: await exec(`update crm_webhook_events set processed = true where organization_id = $1 and not processed`, [o]),
    } };
  },
  // 5. What exists outside PostgreSQL.
  async inventory({ job }) {
    const specs = await runInOrganization(job.organizationId, () => inventoryExternal(job.deleteBaserowWorkspaces));
    if (specs.length) {
      await db.insert(tenantDeletionResources).values(specs.map((s) => ({ jobId: job.id, ...s }))).onConflictDoNothing();
    }
    return { done: true, evidence: { externalResources: specs.length } };
  },
  // 6. Delete (or disconnect) each, with the access still held.
  async external({ job, deps }) {
    const pending = await db.select().from(tenantDeletionResources)
      .where(and(eq(tenantDeletionResources.jobId, job.id), inArray(tenantDeletionResources.status, ["pending", "failed"])));
    let failed = 0;
    for (const resource of pending) {
      const outcome = await runInOrganization(job.organizationId, () => processExternal(resource, deps));
      if (outcome.status === "failed") failed += 1;
      await db.update(tenantDeletionResources).set({ status: outcome.status, detail: outcome.detail, updatedAt: new Date() }).where(eq(tenantDeletionResources.id, resource.id));
    }
    if (failed) throw new Error(`${failed} external resource(s) could not be removed; retrying.`);
    return { done: true };
  },
  // 7. Verify each.
  async verify_external({ job, deps }) {
    const done = await db.select().from(tenantDeletionResources).where(and(eq(tenantDeletionResources.jobId, job.id), eq(tenantDeletionResources.status, "done")));
    let bad = 0;
    for (const resource of done) {
      const check = await runInOrganization(job.organizationId, () => verifyExternal(resource, deps));
      if (check.ok) await db.update(tenantDeletionResources).set({ verifiedAt: new Date(), updatedAt: new Date() }).where(eq(tenantDeletionResources.id, resource.id));
      else {
        bad += 1;
        await db.update(tenantDeletionResources).set({ status: "failed", detail: check.detail, updatedAt: new Date() }).where(eq(tenantDeletionResources.id, resource.id));
      }
    }
    if (bad) throw new Error(`${bad} external resource(s) are still there; retrying.`);
    const all = await db.select({ kind: tenantDeletionResources.kind, status: tenantDeletionResources.status, action: tenantDeletionResources.action }).from(tenantDeletionResources).where(eq(tenantDeletionResources.jobId, job.id));
    const summary: Record<string, number> = {};
    for (const r of all) summary[`${r.kind}:${r.action}:${r.status}`] = (summary[`${r.kind}:${r.action}:${r.status}`] ?? 0) + 1;
    return { done: true, evidence: { external: summary } };
  },
  // 8. Every remaining credential: stored provider secrets, Emailit keys, API keys, AI-assistant tokens.
  async revoke_credentials({ job }) {
    const o = job.organizationId;
    const evidence = {
      providerSecretsDeleted: await exec(`delete from grid_provider_credentials c using grid_providers p where p.id = c.provider_id and p.organization_id = $1`, [o]),
      emailitConnectionsDeleted: await exec(`delete from outreach_emailit_connections e using outreach_mailboxes m where m.id = e.mailbox_id and m.organization_id = $1`, [o]),
      apiKeysRevoked: await exec(`update api_keys set revoked_at = now() where organization_id = $1 and revoked_at is null`, [o]),
      assistantTokensDeleted: await exec(`delete from oauth_access_tokens where reference_id = $1`, [o]) + await exec(`delete from oauth_refresh_tokens where reference_id = $1`, [o]),
      assistantConsentsDeleted: await exec(`delete from oauth_consents where reference_id = $1`, [o]),
    };
    const left = await sqlClient().unsafe(`select count(*)::int as n from grid_provider_credentials c join grid_providers p on p.id = c.provider_id where p.organization_id = $1`, [o]);
    if (Number((left[0] as unknown as { n: number }).n) !== 0) throw new Error("Stored credentials remain after revoking.");
    return { done: true, evidence };
  },
  // 9. PostgreSQL rows, children first, each table verified empty.
  async delete_postgres({ job }) {
    const { counts, users } = await deleteOrganizationRows(job.organizationId);
    return { done: true, evidence: { tablesEmptied: Object.keys(counts).length, rowsDeleted: Object.values(counts).reduce((a, b) => a + b, 0), perTable: counts, usersRemoved: users } };
  },
  // 10. Files and caches.
  async remove_files_caches({ job }) {
    forgetOrganizationDeletion(job.organizationId);
    return { done: true, evidence: { files: "Imports are stored in PostgreSQL (removed); stored files were in R2 (removed above); in-process caches expire within 60 s." } };
  },
  // 11. The permitted evidence, and a line in the deletion ledger kept outside the database (a restore replays it).
  async record_evidence({ job }) {
    const ledger = await appendLedger({ jobId: job.id, organizationId: job.organizationId, requestedBy: job.requestedBy, completedAt: new Date().toISOString() });
    return { done: true, evidence: { ledger, completedAt: new Date().toISOString(), backups: "Backups taken before this age out under the retention policy (30 days); a restore replays the ledger before anything runs." } };
  },
};

/**
 * Delete one organization's PostgreSQL rows (step 9; also what a restore
 * replays from the ledger). Users in no other organization go with it.
 * Throws if any table still holds a row afterwards.
 */
export async function deleteOrganizationRows(organizationId: string): Promise<{ counts: Record<string, number>; users: number }> {
  const plan = await deletionPlan();
  const users = await orphanedUsers(organizationId);
  const params: [string, string[]] = [organizationId, users];
  const counts: Record<string, number> = {};
  for (const action of plan.actions) {
    const changed = await runAction(action, plan, params);
    if (action.kind === "delete") for (const [table, n] of Object.entries(changed)) if (n) counts[table] = (counts[table] ?? 0) + n;
  }
  const remaining: string[] = [];
  for (const [table, predicate] of Object.entries(plan.direct)) {
    if (await countWhere(table, predicate, params)) remaining.push(table);
  }
  if (remaining.length) throw new Error(`Rows remain in ${remaining.join(", ")} after the delete.`);
  return { counts, users: users.length };
}

/** Claim and advance one job as far as it goes now. */
export async function runDeletionJob(jobId: string, deps: ExternalDeps = {}): Promise<TenantDeletionJobRow | null> {
  const now = new Date();
  const [claimed] = await db.update(tenantDeletionJobs).set({
    status: "running", leaseUntil: new Date(now.getTime() + LEASE_MS), startedAt: sql`coalesce(${tenantDeletionJobs.startedAt}, now())`, updatedAt: now,
  }).where(and(eq(tenantDeletionJobs.id, jobId), inArray(tenantDeletionJobs.status, ["requested", "running"]),
    or(isNull(tenantDeletionJobs.leaseUntil), lt(tenantDeletionJobs.leaseUntil, now)))).returning();
  if (!claimed) return null;
  let job = claimed;
  try {
    while (job.step < DELETION_STEPS.length) {
      const step = DELETION_STEPS[job.step];
      const result = await STEP_HANDLERS[step.key]({ job, deps });
      if (!result.done) {
        [job] = await db.update(tenantDeletionJobs).set({ leaseUntil: null, stepKey: step.key, error: `Waiting: ${result.wait}`, updatedAt: new Date() })
          .where(eq(tenantDeletionJobs.id, job.id)).returning();
        return job;
      }
      const [fresh] = await db.select({ evidence: tenantDeletionJobs.evidence }).from(tenantDeletionJobs).where(eq(tenantDeletionJobs.id, job.id));
      const evidence = { ...fresh.evidence, ...(result.evidence ? { [step.key]: result.evidence } : {}), [`${step.key}At`]: new Date().toISOString() };
      [job] = await db.update(tenantDeletionJobs).set({ step: job.step + 1, stepKey: step.key, attempts: 0, error: null, evidence, updatedAt: new Date(),
        leaseUntil: new Date(Date.now() + LEASE_MS) }).where(eq(tenantDeletionJobs.id, job.id)).returning();
    }
    [job] = await db.update(tenantDeletionJobs).set({ status: "completed", finishedAt: new Date(), leaseUntil: null, updatedAt: new Date() })
      .where(eq(tenantDeletionJobs.id, job.id)).returning();
    forgetOrganizationDeletion(job.organizationId);
    return job;
  } catch (error) {
    const attempts = job.attempts + 1;
    const text = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    [job] = await db.update(tenantDeletionJobs).set({ attempts, error: text, leaseUntil: null, status: attempts >= MAX_ATTEMPTS ? "failed" : "running", updatedAt: new Date() })
      .where(eq(tenantDeletionJobs.id, job.id)).returning();
    console.error(`[offboarding] deletion ${job.id} step ${DELETION_STEPS[job.step]?.key}: ${text}`);
    return job;
  }
}

/** The platform job: every open deletion, oldest first. */
export async function runTenantDeletions(deps: ExternalDeps = {}): Promise<{ advanced: number; completed: number }> {
  if (process.env.PAUSE_TENANT_DELETION === "true") return { advanced: 0, completed: 0 };
  const open = await db.select({ id: tenantDeletionJobs.id }).from(tenantDeletionJobs)
    .where(inArray(tenantDeletionJobs.status, ["requested", "running"])).orderBy(asc(tenantDeletionJobs.requestedAt)).limit(5);
  let advanced = 0;
  let completed = 0;
  for (const { id } of open) {
    const job = await runDeletionJob(id, deps);
    if (job) advanced += 1;
    if (job?.status === "completed") completed += 1;
  }
  return { advanced, completed };
}

export async function deletionJobFor(organizationId: string): Promise<TenantDeletionJobRow | null> {
  const [job] = await db.select().from(tenantDeletionJobs).where(eq(tenantDeletionJobs.organizationId, organizationId))
    .orderBy(sql`${tenantDeletionJobs.requestedAt} desc`).limit(1);
  return job ?? null;
}

export { isOrganizationBeingDeleted };

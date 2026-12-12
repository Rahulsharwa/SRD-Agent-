import "server-only";

import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizationPhoneCountry } from "@/lib/calls/phone.server";
import { normalizeEmail } from "@/lib/leads/identity";
import { addToLeadList } from "@/lib/leads/lists.server";
import { normalizeManualPersonInput } from "@/lib/leads/manualImport";
import { findPeopleByIdentity, upsertCompany, upsertPerson } from "@/lib/leads/records";
import { companies, importChunks, importRuns, leadDuplicateReviews, people, type ImportChunkResult } from "@/lib/leads/schema";
import { normalizeCompanyDomain } from "@/lib/leads/identity";
import { suppressionList } from "@/lib/outreach/schema";
import { safeMessage } from "@/lib/social/redact";
import { suppressInTransaction } from "@/lib/suppression/service";
import { inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { coerceCustomValue, MAX_REPORTED_SKIPS, mapRow, type CustomField, type ImportMapping } from "./mapping";
import { customFieldsFor } from "./runs.server";

/**
 * The import worker (plan §3.6, §12 scenarios 12 and 28). Claims one chunk
 * at a time across organizations (SKIP LOCKED, leased), and commits the
 * chunk's people, companies or suppressions, its list memberships, the
 * chunk's result and its share of the run's counts in ONE transaction, fenced
 * by the lease. A chunk that failed or lost its lease is replayed whole;
 * since records are matched by identity and memberships are unique, a replay
 * adds nothing twice. Two imports of the same lead meet on the identity lock
 * (findPeopleByIdentity): the second links to the first.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 2_000;
const STALE_UPLOAD_HOURS = 24;

type Claimed = { organizationId: string; id: string; runId: string; chunkNumber: number; startRow: number; attempts: number };

export type ImportTickResult = { chunks: number; failed: number; finished: number; expired: number };

class LeaseLost extends Error {}
class RunStopped extends Error {}

const isUniqueViolation = (error: unknown) => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === "23505" || e?.cause?.code === "23505";
};

async function claim(holder: string): Promise<Claimed | null> {
  const rows = await db.execute<Claimed>(sql`
    update import_chunks c set status = 'running', attempts = c.attempts + 1, lease_holder = ${holder},
      lease_until = now() + ${`${LEASE_MS} milliseconds`}::interval, updated_at = now()
    where c.id = (
      select x.id from import_chunks x join import_runs r on r.id = x.run_id
      where r.status in ('queued', 'running') and x.rows is not null
        and ((x.status = 'pending' and (x.lease_until is null or x.lease_until < now()))
          or (x.status = 'running' and x.lease_until < now()))
      order by r.created_at, x.chunk_number
      limit 1
      for update of x skip locked
    )
    returning c.organization_id as "organizationId", c.id, c.run_id as "runId", c.chunk_number as "chunkNumber", c.start_row as "startRow", c.attempts`);
  return rows[0] ?? null;
}

/** Up to `maxChunks` chunks, then housekeeping. */
export async function runImportTick(options: { maxChunks?: number } = {}): Promise<ImportTickResult> {
  const result: ImportTickResult = { chunks: 0, failed: 0, finished: 0, expired: 0 };
  const holder = randomUUID();
  for (let i = 0; i < (options.maxChunks ?? 8); i++) {
    const chunk = await claim(holder);
    if (!chunk) break;
    result.chunks += 1;
    const outcome = await runInOrganization(chunk.organizationId, () => processChunk(chunk, holder));
    if (outcome === "failed") result.failed += 1;
    if (outcome === "finished") result.finished += 1;
  }
  result.expired = await expireStaleUploads();
  return result;
}

async function processChunk(chunk: Claimed, holder: string): Promise<"done" | "finished" | "retry" | "failed" | "stopped"> {
  try {
    const finished = await db.transaction(async (tx) => {
      const [own] = await tx.select({ rows: importChunks.rows }).from(importChunks)
        .where(and(inOrg(importChunks), eq(importChunks.id, chunk.id), eq(importChunks.leaseHolder, holder), eq(importChunks.status, "running"))).for("update");
      if (!own?.rows) throw new LeaseLost();
      // The run row is locked for the whole chunk: its counts and final status change one chunk at a time.
      const [run] = await tx.select().from(importRuns).where(and(inOrg(importRuns), eq(importRuns.id, chunk.runId))).for("update");
      if (!run || (run.status !== "queued" && run.status !== "running")) throw new RunStopped();
      if (run.status === "queued") await tx.update(importRuns).set({ status: "running", startedAt: new Date(), updatedAt: new Date() }).where(eq(importRuns.id, run.id));
      const custom = await customFieldsFor(run.targetKey);
      const outcome = await writeRows(tx, run, own.rows, chunk.startRow, custom);
      await tx.update(importChunks).set({ status: "done", rows: null, result: outcome, error: null, leaseHolder: null, leaseUntil: null, updatedAt: new Date() })
        .where(eq(importChunks.id, chunk.id));
      const skipped = [...(run.report?.skipped ?? []), ...outcome.skipped].slice(0, MAX_REPORTED_SKIPS);
      await tx.update(importRuns).set({
        processed: sql`${importRuns.processed} + ${own.rows.length}`,
        inserted: sql`${importRuns.inserted} + ${outcome.inserted}`,
        duplicates: sql`${importRuns.duplicates} + ${outcome.duplicates}`,
        invalid: sql`${importRuns.invalid} + ${outcome.invalid}`,
        review: sql`${importRuns.review} + ${outcome.review}`,
        report: { skipped, skippedTotal: (run.report?.skippedTotal ?? 0) + outcome.skipped.length },
        updatedAt: new Date(),
      }).where(eq(importRuns.id, run.id));
      return finishIfDone(tx, run.id);
    });
    return finished ? "finished" : "done";
  } catch (error) {
    if (error instanceof LeaseLost) return "stopped";
    if (error instanceof RunStopped) {
      // Cancelled while this chunk was claimed: nothing of it was written, and its rows are dropped.
      await db.update(importChunks).set({ status: "pending", rows: null, leaseHolder: null, leaseUntil: null, updatedAt: new Date() })
        .where(and(eq(importChunks.id, chunk.id), eq(importChunks.leaseHolder, holder)));
      return "stopped";
    }
    const permanent = chunk.attempts >= MAX_ATTEMPTS;
    const message = isUniqueViolation(error) ? "Another import was writing the same lead; retried" : safeMessage(error instanceof Error ? error.message : "Import chunk failed").slice(0, 500);
    await db.update(importChunks).set({
      status: permanent ? "failed" : "pending", error: message, leaseHolder: null,
      leaseUntil: permanent ? null : sql`now() + ${`${RETRY_BASE_MS * chunk.attempts} milliseconds`}::interval`, updatedAt: new Date(),
    }).where(and(eq(importChunks.id, chunk.id), eq(importChunks.leaseHolder, holder)));
    if (!permanent) return "retry";
    console.error(`[imports] chunk ${chunk.chunkNumber} of run ${chunk.runId} failed: ${message}`);
    await db.transaction(async (tx) => {
      await tx.select({ id: importRuns.id }).from(importRuns).where(eq(importRuns.id, chunk.runId)).for("update");
      await finishIfDone(tx, chunk.runId);
    });
    return "failed";
  }
}

/** Once no chunk is waiting or running: the run's final status; the stored rows are dropped. */
async function finishIfDone(tx: Tx, runId: string): Promise<boolean> {
  const [open] = await tx.select({ n: sql<number>`count(*)::int` }).from(importChunks)
    .where(and(eq(importChunks.runId, runId), inArray(importChunks.status, ["pending", "running"])));
  if (open.n > 0) return false;
  const [counts] = await tx.select({
    failed: sql<number>`count(*) filter (where ${importChunks.status} = 'failed')::int`, total: sql<number>`count(*)::int`,
  }).from(importChunks).where(eq(importChunks.runId, runId));
  const [run] = await tx.select({ invalid: importRuns.invalid, review: importRuns.review }).from(importRuns).where(eq(importRuns.id, runId));
  const status = counts.failed === counts.total ? "failed" : counts.failed || run.invalid || run.review ? "completed_with_issues" : "completed";
  await tx.update(importRuns).set({
    status, finishedAt: new Date(), updatedAt: new Date(),
    error: counts.failed ? `${counts.failed} of ${counts.total} parts could not be imported` : null,
  }).where(and(eq(importRuns.id, runId), inArray(importRuns.status, ["queued", "running"])));
  await tx.update(importChunks).set({ rows: null }).where(eq(importChunks.runId, runId));
  return true;
}

type RunRow = typeof importRuns.$inferSelect;

async function writeRows(tx: Tx, run: RunRow, rows: string[][], startRow: number, custom: CustomField[]): Promise<ImportChunkResult> {
  const result: ImportChunkResult = { inserted: 0, duplicates: 0, invalid: 0, review: 0, skipped: [] };
  const mapping = run.mapping as ImportMapping;
  const customByKey = new Map(custom.map((field) => [`custom:${field.key}`, field]));
  const created: string[] = [];
  const members: string[] = [];
  const phoneCountry = run.targetKey === "leads" ? await organizationPhoneCountry() : undefined;
  const actor = { type: "human" as const, ref: run.createdBy ?? "import" };

  for (let i = 0; i < rows.length; i++) {
    const rowNumber = startRow + i + 2; // the sheet's own row number (header is row 1)
    const fields = mapRow(rows[i], mapping);
    const skip = (reason: string) => { result.invalid += 1; result.skipped.push({ row: rowNumber, reason }); };
    const values: Record<string, unknown> = {};
    for (const [key, text] of Object.entries(fields)) {
      const field = customByKey.get(key);
      if (!field) continue;
      const coerced = coerceCustomValue(field.type, text);
      if ("invalid" in coerced) result.skipped.push({ row: rowNumber, reason: `${field.label}: ${coerced.invalid}; left empty` });
      else if (coerced.value !== null) values[field.key] = coerced.value;
    }
    try {
      // A savepoint per row: one bad row is skipped without undoing the chunk.
      await tx.transaction(async (sp) => {
        if (run.targetKey === "leads") {
          let input;
          try {
            input = normalizeManualPersonInput({
              email: fields.email, linkedinUrl: fields.linkedinUrl, firstName: fields.firstName, lastName: fields.lastName, fullName: fields.fullName,
              title: fields.title, companyName: fields.companyName, companyDomain: fields.companyDomain, notes: fields.notes, phone: fields.phone,
            }, phoneCountry);
          } catch (error) { return skip(error instanceof Error ? error.message : "Invalid row"); }
          const existing = await findPeopleByIdentity(sp, { email: input.email, linkedinUrl: input.linkedinUrl });
          const person = await upsertPerson(sp, {
            email: input.email, linkedinUrl: input.linkedinUrl, firstName: input.firstName, lastName: input.lastName, fullName: input.fullName,
            title: input.title, phone: input.phone,
            company: input.companyName || input.companyDomain ? { name: input.companyName, domain: input.companyDomain } : null,
            raw: input.notes ? { notes: input.notes } : undefined, source: "import",
          });
          if (Object.keys(values).length) {
            await sp.update(people).set({ custom: sql`coalesce(${people.custom}, '{}'::jsonb) || ${JSON.stringify(values)}::jsonb` }).where(eq(people.id, person.id));
          }
          if (existing.length) result.duplicates += 1; else { result.inserted += 1; created.push(person.id); }
          members.push(person.id);
        } else if (run.targetKey === "companies") {
          const domain = normalizeCompanyDomain(fields.domain);
          // A file's "domain" column often holds names; a domain has at least one dot.
          if (!domain || !domain.includes(".")) return skip(fields.domain ? `Not a domain: ${fields.domain}` : "A company needs a domain");
          const [existing] = await sp.select({ id: companies.id }).from(companies).where(and(inOrg(companies), eq(companies.domain, domain)));
          const company = await upsertCompany(sp, { domain, name: fields.name, linkedinUrl: fields.linkedinUrl, source: "import" });
          if (!company) return skip(`Not a domain: ${fields.domain}`);
          if (Object.keys(values).length) {
            await sp.update(companies).set({ custom: sql`coalesce(${companies.custom}, '{}'::jsonb) || ${JSON.stringify(values)}::jsonb` }).where(eq(companies.id, company.id));
          }
          if (existing) result.duplicates += 1; else result.inserted += 1;
        } else {
          const email = normalizeEmail(fields.email);
          if (!email) return skip(fields.email ? `Not an email address: ${fields.email}` : "A suppression needs an email address");
          const [existing] = await sp.select({ id: suppressionList.id }).from(suppressionList).where(and(inOrg(suppressionList), eq(suppressionList.email, email)));
          await suppressInTransaction(sp, {
            event: "manual_address", scope: "address", email, note: fields.note ?? `Imported from ${run.filename ?? "a file"}`, source: "import", actor,
          });
          if (existing) result.duplicates += 1; else result.inserted += 1;
        }
      });
    } catch (error) {
      // Another transaction holds the same identity: retry the whole chunk rather than skip a real lead.
      if (isUniqueViolation(error)) throw error;
      skip(safeMessage(error instanceof Error ? error.message : "Row could not be imported").slice(0, 300));
    }
  }

  if (run.targetListId && members.length) {
    await addToLeadList(run.targetListId, members, { type: "import", ref: run.createdBy, importRunId: run.id }, tx);
  }
  if (created.length) {
    const [reviews] = await tx.select({ n: sql<number>`count(distinct ${leadDuplicateReviews.personId})::int` }).from(leadDuplicateReviews)
      .where(and(inOrg(leadDuplicateReviews), inArray(leadDuplicateReviews.personId, created), eq(leadDuplicateReviews.status, "open")));
    result.review = reviews?.n ?? 0;
  }
  return result;
}

/** Uploads never mapped within a day are dropped (their rows), so stored files do not pile up. */
async function expireStaleUploads(): Promise<number> {
  const runs = await db.update(importRuns).set({ status: "cancelled", error: "Not started within a day", finishedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(importRuns.status, "uploaded"), sql`${importRuns.createdAt} < now() - ${`${STALE_UPLOAD_HOURS} hours`}::interval`))
    .returning({ id: importRuns.id });
  if (runs.length) await db.update(importChunks).set({ rows: null }).where(inArray(importChunks.runId, runs.map((r) => r.id)));
  return runs.length;
}

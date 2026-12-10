import "server-only";

import { and, asc, eq, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { BaserowError, type SocialBaserow } from "./baserow";
import { dispatchRowPatch, publishRollup, reviewRowPatch, type BaserowField } from "./mapping";
import { safeMessage } from "./redact";
import { socialAccounts, socialDispatches, socialOutbox, socialReviews } from "./schema";
import { loadSocialSettings } from "./settings.server";

/**
 * The Baserow outbox. Every change AgentSDR makes that Baserow should see
 * (a review, a dispatch's status) enqueues "push the current state of X" in
 * the same transaction as the change. flushOutbox() pushes it later.
 *
 * - One pending row per target (social_outbox_pending_uq): a burst of
 *   changes collapses into one write, made from the state at send time.
 * - Each row is leased before it is sent, so two flushes never push the same
 *   row twice (the dispatch table would otherwise get two rows).
 * - A failure backs off (30 s doubling, capped at 1 h) and stays pending
 *   for good: an outage delays Baserow, it never loses an update.
 * - Nothing is sent while the mapping has not been validated as writable
 *   (social_settings.writes_enabled); rows wait, attempts untouched.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

const LEASE_MS = 2 * 60_000;
const BATCH = 50;

export function outboxDelayMs(attempts: number): number {
  return Math.min(60 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));
}

async function enqueue(executor: Executor, kind: "review" | "dispatch", target: string) {
  await executor.insert(socialOutbox).values({ organizationId: currentOrganizationId(), kind, target })
    .onConflictDoUpdate({
      target: [socialOutbox.organizationId, socialOutbox.kind, socialOutbox.target],
      targetWhere: sql`${socialOutbox.status} = 'pending'`,
      set: { nextAttemptAt: sql`LEAST(${socialOutbox.nextAttemptAt}, now())` },
    });
}

export function enqueueReview(executor: Executor, tableId: number, recordId: number) {
  return enqueue(executor, "review", `${tableId}:${recordId}`);
}

/** A dispatch changed: push it, and its content row's publish-status roll-up. */
export async function enqueueSync(executor: Executor, dispatch: { id: string; tableId: number; recordId: number }) {
  await enqueue(executor, "dispatch", dispatch.id);
  await enqueueReview(executor, dispatch.tableId, dispatch.recordId);
}

export type FlushSummary = { sent: number; failed: number; waiting: number; skipped?: string };

export async function flushOutbox(baserow: SocialBaserow, now = new Date()): Promise<FlushSummary> {
  const settings = await loadSocialSettings();
  const [{ waiting } = { waiting: 0 }] = await db.select({ waiting: sql<number>`count(*)::int` }).from(socialOutbox)
    .where(and(inOrg(socialOutbox), eq(socialOutbox.status, "pending")));
  if (!settings.writesEnabled || !settings.tableId) return { sent: 0, failed: 0, waiting, skipped: "Baserow writes are not enabled: validate the field mapping in Settings → Social Media." };

  const due = await db.select().from(socialOutbox)
    .where(and(inOrg(socialOutbox), eq(socialOutbox.status, "pending"), lte(socialOutbox.nextAttemptAt, now)))
    .orderBy(asc(socialOutbox.createdAt)).limit(BATCH);
  if (!due.length) return { sent: 0, failed: 0, waiting };

  let contentFields: BaserowField[] | null = null;
  let dispatchFields: BaserowField[] | null = null;
  let sent = 0;
  let failed = 0;
  for (const item of due) {
    // Lease: whoever moves next_attempt_at forward owns this attempt.
    const [leased] = await db.update(socialOutbox).set({ nextAttemptAt: new Date(now.getTime() + LEASE_MS) })
      .where(and(inOrg(socialOutbox), eq(socialOutbox.id, item.id), eq(socialOutbox.status, "pending"), lte(socialOutbox.nextAttemptAt, now)))
      .returning({ id: socialOutbox.id });
    if (!leased) continue;
    try {
      if (item.kind === "review") {
        contentFields ??= await baserow.fields(settings.tableId);
        await pushReview(baserow, settings.tableId, item.target, contentFields, settings.mapping);
      } else if (settings.mapping.dispatchTable) {
        dispatchFields ??= await baserow.fields(settings.mapping.dispatchTable.tableId);
        await pushDispatch(baserow, item.target, dispatchFields, settings.mapping.dispatchTable);
      }
      await db.update(socialOutbox).set({ status: "done", doneAt: new Date(), lastError: null })
        .where(and(inOrg(socialOutbox), eq(socialOutbox.id, item.id)));
      sent++;
    } catch (error) {
      failed++;
      const attempts = item.attempts + 1;
      await db.update(socialOutbox).set({
        attempts, nextAttemptAt: new Date(now.getTime() + outboxDelayMs(attempts)),
        lastError: error instanceof BaserowError ? error.message : safeMessage(error),
      }).where(and(inOrg(socialOutbox), eq(socialOutbox.id, item.id)));
    }
  }
  return { sent, failed, waiting: Math.max(0, waiting - sent) };
}

async function pushReview(baserow: SocialBaserow, contentTableId: number, target: string, fields: BaserowField[], mapping: Awaited<ReturnType<typeof loadSocialSettings>>["mapping"]) {
  const [tableId, recordId] = target.split(":").map(Number);
  if (tableId !== contentTableId) return; // the table was switched since; this row belongs to the old one
  const [review] = await db.select().from(socialReviews)
    .where(and(inOrg(socialReviews), eq(socialReviews.tableId, tableId), eq(socialReviews.recordId, recordId))).limit(1);
  const dispatches = await db.select({ status: socialDispatches.status }).from(socialDispatches)
    .where(and(inOrg(socialDispatches), eq(socialDispatches.tableId, tableId), eq(socialDispatches.recordId, recordId)));
  const patch = reviewRowPatch(mapping, fields, {
    ...(review ? {
      status: review.status,
      feedback: review.feedback,
      reviewer: review.reviewerName,
      reviewedAt: review.reviewedAt?.toISOString() ?? null,
      contentUpdatedAt: review.contentUpdatedAt?.toISOString() ?? null,
    } : {}),
    publishStatus: publishRollup(dispatches.map((d) => d.status)),
  });
  if (Object.keys(patch).length) await baserow.patchRow(tableId, recordId, patch);
}

async function pushDispatch(baserow: SocialBaserow, dispatchId: string, fields: BaserowField[], table: NonNullable<Awaited<ReturnType<typeof loadSocialSettings>>["mapping"]["dispatchTable"]>) {
  const [row] = await db.select({ dispatch: socialDispatches, zernioAccountId: socialAccounts.zernioAccountId })
    .from(socialDispatches).innerJoin(socialAccounts, eq(socialAccounts.id, socialDispatches.socialAccountId))
    .where(and(inOrg(socialDispatches), eq(socialDispatches.id, dispatchId))).limit(1);
  if (!row) return;
  const d = row.dispatch;
  const patch = dispatchRowPatch(table, fields, {
    dispatchId: d.id, assetId: d.assetId, recordId: d.recordId, platform: d.platform, accountId: row.zernioAccountId,
    approvedAt: d.approvedAt?.toISOString() ?? null, scheduledFor: d.scheduledFor?.toISOString() ?? null, status: d.status,
    zernioPostId: d.zernioPostId, platformPostId: d.platformPostId, publishedAt: d.publishedAt?.toISOString() ?? null,
    postUrl: d.postUrl, lastError: d.lastError, retryCount: d.retryCount, lastAttemptAt: d.lastAttemptAt?.toISOString() ?? null,
  });
  let rowId = d.baserowRowId;
  if (!rowId) {
    // Find before create: a create whose response was lost must not become a second row.
    const [existing] = await baserow.findRows(table.tableId, table.fields.dispatchId, d.id);
    rowId = existing?.id ?? (await baserow.createRow(table.tableId, patch)).id;
    await db.update(socialDispatches).set({ baserowRowId: rowId }).where(and(inOrg(socialDispatches), eq(socialDispatches.id, d.id)));
    if (!existing) return;
  }
  await baserow.patchRow(table.tableId, rowId, patch);
}

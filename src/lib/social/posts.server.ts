import "server-only";

import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, ne, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { BaserowError, type SocialBaserow } from "./baserow";
import {
  PLATFORMS, type DispatchView, type PostView, type ReviewAction, type ReviewView, type SocialContentItem, type SocialPlatform,
} from "./contract";
import { mapRow } from "./mapping";
import { enqueueReview, enqueueSync } from "./outbox.server";
import { publishProblems, retryEligibility, type DispatchSnapshot } from "./publishing";
import { nextFreeSlot } from "./schedule";
import { socialAccounts, socialDispatches, socialReviews, type SocialDispatchRow, type SocialReviewRow } from "./schema";
import { loadSocialSettings, SocialSettingsError, type LoadedSettings } from "./settings.server";

/**
 * Posts: Baserow content joined with AgentSDR's reviews and dispatches.
 *
 * Approval is bound to the content revision the reviewer saw
 * (mapping.ts contentRevision). Whenever a row is read — the Posts page, a
 * review, the publisher's pre-flight — a revision that no longer matches an
 * approval withdraws it: the review goes back to Waiting Approval with the
 * content-updated time, and every dispatch that has not started publishing
 * returns to Waiting Approval and gives up its slot.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type Actor = { userId: string; name: string };

const LIVE: SocialDispatchRow["status"][] = ["scheduled", "publishing"];
const SETTLED: SocialDispatchRow["status"][] = ["publishing", "published"];

function snapshotFor(item: SocialContentItem, platform: SocialPlatform): DispatchSnapshot | null {
  const variant = item.variants.find((candidate) => candidate.platform === platform);
  return variant ? { platform, title: item.title, caption: variant.caption, hashtags: variant.hashtags, cta: variant.cta, media: variant.media } : null;
}

function reviewView(row: SocialReviewRow | undefined): ReviewView {
  return row
    ? { status: row.status, feedback: row.feedback, reviewerName: row.reviewerName, reviewedAt: row.reviewedAt?.toISOString() ?? null, invalidated: row.invalidated, contentUpdatedAt: row.contentUpdatedAt?.toISOString() ?? null }
    : { status: "waiting_approval", feedback: null, reviewerName: null, reviewedAt: null, invalidated: false, contentUpdatedAt: null };
}

export function dispatchView(row: SocialDispatchRow, account: { zernioAccountId: string; username: string | null; displayName: string | null }, now = new Date()): DispatchView {
  const eligibility = retryEligibility({
    status: row.status, zernioPostId: row.zernioPostId, firstAttemptAt: row.firstAttemptAt, lastFailureDefinitive: row.lastFailureDefinitive, retryCount: row.retryCount,
  }, now);
  return {
    id: row.id, recordId: row.recordId, assetId: row.assetId, platform: row.platform, accountId: row.socialAccountId,
    accountLabel: account.displayName ?? account.username ?? account.zernioAccountId, zernioAccountId: account.zernioAccountId,
    status: row.status, scheduledFor: row.scheduledFor?.toISOString() ?? null, approvedAt: row.approvedAt?.toISOString() ?? null,
    zernioPostId: row.zernioPostId, platformPostId: row.platformPostId, postUrl: row.postUrl, publishedAt: row.publishedAt?.toISOString() ?? null,
    lastError: row.lastError, retryCount: row.retryCount, lastAttemptAt: row.lastAttemptAt?.toISOString() ?? null,
    canRetry: eligibility.ok, retryBlockedReason: eligibility.ok ? null : row.status === "failed" ? eligibility.reason : null,
  };
}

async function requireTable(): Promise<LoadedSettings & { tableId: number }> {
  const settings = await loadSocialSettings();
  if (!settings.tableId) throw new SocialSettingsError("Choose the Baserow content table in Settings → Social Media.", 409);
  if (!settings.mappingCheck?.ok) throw new SocialSettingsError("The field mapping has problems. Fix it in Settings → Social Media.", 409);
  return settings as LoadedSettings & { tableId: number };
}

/**
 * Withdraws an approval whose content changed. Returns true when it did.
 * Runs inside the caller's transaction with the review row locked.
 */
async function invalidateIfChanged(tx: Tx, review: SocialReviewRow | undefined, item: SocialContentItem, now: Date): Promise<boolean> {
  if (!review || review.revision === item.revision) return false;
  if (review.status !== "approved" && review.status !== "changes_requested") {
    // Waiting or rejected: just remember the content moved on.
    await tx.update(socialReviews).set({ revision: item.revision, contentUpdatedAt: now, updatedAt: now }).where(eq(socialReviews.id, review.id));
    await enqueueReview(tx, review.tableId, review.recordId);
    return false;
  }
  await tx.update(socialReviews).set({
    status: "waiting_approval", invalidated: review.status === "approved", revision: item.revision, contentUpdatedAt: now, updatedAt: now,
  }).where(eq(socialReviews.id, review.id));
  const held = await tx.update(socialDispatches).set({
    status: "waiting_approval", scheduledFor: null, nextAttemptAt: null, updatedAt: now,
    lastError: review.status === "approved" ? "Content changed after approval; it needs review again." : null,
  }).where(and(
    inOrg(socialDispatches), eq(socialDispatches.tableId, review.tableId), eq(socialDispatches.recordId, review.recordId),
    inArray(socialDispatches.status, ["scheduled", "failed", "waiting_approval"]),
  )).returning({ id: socialDispatches.id, tableId: socialDispatches.tableId, recordId: socialDispatches.recordId });
  for (const dispatch of held) await enqueueSync(tx, dispatch);
  await enqueueReview(tx, review.tableId, review.recordId);
  return true;
}

async function lockReview(tx: Tx, tableId: number, recordId: number): Promise<SocialReviewRow | undefined> {
  const [row] = await tx.select().from(socialReviews)
    .where(and(inOrg(socialReviews), eq(socialReviews.tableId, tableId), eq(socialReviews.recordId, recordId)))
    .for("update").limit(1);
  return row;
}

/** Re-reads one row from Baserow and withdraws a stale approval. Used by the publisher's pre-flight. */
export async function refreshRecord(baserow: SocialBaserow, tableId: number, recordId: number, now = new Date()): Promise<{ item: SocialContentItem; invalidated: boolean }> {
  const settings = await loadSocialSettings();
  const item = mapRow(await baserow.row(tableId, recordId), settings.mapping);
  const invalidated = await db.transaction(async (tx) => invalidateIfChanged(tx, await lockReview(tx, tableId, recordId), item, now));
  return { item, invalidated };
}

export type PostsPage = { posts: PostView[]; tableId: number; writesEnabled: boolean; truncated: boolean };

export async function listPosts(baserow: SocialBaserow, now = new Date()): Promise<PostsPage> {
  const settings = await requireTable();
  // The saved row filter (Settings → Social Media) decides which rows are posts; its limit caps them.
  const LIMIT = Math.min(settings.rowFilter.limit ?? 500, 500);
  const rows = await baserow.allRows(settings.tableId, LIMIT + 1, settings.rowFilter);
  const items = rows.slice(0, LIMIT).map((row) => mapRow(row, settings.mapping));
  const recordIds = items.map((item) => item.recordId);

  let reviews = recordIds.length ? await db.select().from(socialReviews)
    .where(and(inOrg(socialReviews), eq(socialReviews.tableId, settings.tableId), inArray(socialReviews.recordId, recordIds))) : [];
  const stale = items.filter((item) => {
    const review = reviews.find((r) => r.recordId === item.recordId);
    return review && review.revision !== item.revision;
  });
  if (stale.length) {
    for (const item of stale) {
      await db.transaction(async (tx) => invalidateIfChanged(tx, await lockReview(tx, settings.tableId, item.recordId), item, now));
    }
    reviews = await db.select().from(socialReviews)
      .where(and(inOrg(socialReviews), eq(socialReviews.tableId, settings.tableId), inArray(socialReviews.recordId, recordIds)));
  }

  const dispatches = recordIds.length ? await db.select({ dispatch: socialDispatches, account: socialAccounts })
    .from(socialDispatches).innerJoin(socialAccounts, eq(socialAccounts.id, socialDispatches.socialAccountId))
    .where(and(inOrg(socialDispatches), eq(socialDispatches.tableId, settings.tableId), inArray(socialDispatches.recordId, recordIds))) : [];

  return {
    tableId: settings.tableId,
    writesEnabled: settings.writesEnabled,
    truncated: rows.length > LIMIT && !settings.rowFilter.limit,
    posts: items.map((item) => ({
      ...item,
      review: reviewView(reviews.find((r) => r.recordId === item.recordId)),
      dispatches: dispatches.filter((d) => d.dispatch.recordId === item.recordId).map((d) => dispatchView(d.dispatch, d.account, now)),
    })),
  };
}

export type ReviewInput = { action: ReviewAction; feedback?: string; accountIds?: string[] };

/**
 * Approve / Request changes / Reject one content row, from a fresh read of
 * it. Approval creates or refreshes one dispatch per selected account and
 * reserves its next free slot.
 */
export async function reviewPost(baserow: SocialBaserow, actor: Actor, recordId: number, input: ReviewInput, now = new Date()): Promise<PostView> {
  const settings = await requireTable();
  if (!settings.writesEnabled) throw new SocialSettingsError("Baserow writes are not enabled: add the review fields and validate the mapping in Settings → Social Media.", 409);
  const feedback = (input.feedback ?? "").trim().slice(0, 5000) || null;
  if (input.action !== "approve" && !feedback) throw new SocialSettingsError("Say what needs to change.", 400);

  let row;
  try {
    row = await baserow.row(settings.tableId, recordId);
  } catch (error) {
    throw new SocialSettingsError(error instanceof BaserowError && error.status === 404 ? "That content row no longer exists in Baserow." : "Baserow is unreachable; the review was not saved. Try again.", error instanceof BaserowError && error.status === 404 ? 404 : 503);
  }
  const item = mapRow(row, settings.mapping);

  let plan: { account: typeof socialAccounts.$inferSelect; snapshot: DispatchSnapshot }[] = [];
  if (input.action === "approve") {
    if (!item.targets.length) throw new SocialSettingsError("This row has no content for any mapped platform.", 400);
    if (!settings.schedule.slots.length) throw new SocialSettingsError("Add posting slots in Social Media → Schedule & Auto Post first.", 409);
    const accounts = await db.select().from(socialAccounts).where(and(inOrg(socialAccounts), sql`${socialAccounts.disconnectedAt} IS NULL`));
    const chosen = input.accountIds?.length
      ? input.accountIds.map((id) => {
        const account = accounts.find((candidate) => candidate.id === id);
        if (!account) throw new SocialSettingsError("One of the selected accounts is not connected to this organization.", 400);
        return account;
      })
      : accounts.filter((account) => account.isDefault && item.targets.includes(account.platform));
    if (!chosen.length) throw new SocialSettingsError("Choose at least one connected account to publish to.", 400);
    const problems: string[] = [];
    plan = chosen.map((account) => {
      const snapshot = item.targets.includes(account.platform) ? snapshotFor(item, account.platform) : null;
      if (!snapshot) {
        problems.push(`${PLATFORMS[account.platform].label}: this row has no ${PLATFORMS[account.platform].label} content.`);
        return { account, snapshot: null as unknown as DispatchSnapshot };
      }
      for (const problem of publishProblems(snapshot)) problems.push(`${PLATFORMS[account.platform].label}: ${problem}`);
      return { account, snapshot };
    });
    if (problems.length) throw new SocialSettingsError(problems.join(" "), 400);
  }

  for (let attempt = 0; ; attempt++) {
    try {
      await db.transaction(async (tx) => applyReview(tx, settings, actor, item, input.action, feedback, plan, now));
      break;
    } catch (error) {
      // Two approvals raced for the same slot: recompute against the winner's reservation.
      if (attempt < 3 && isUniqueViolation(error, "social_dispatches_account_slot_uq")) continue;
      throw error;
    }
  }
  return (await listPostsFor(settings.tableId, item, now));
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  const cause = (error as { cause?: { code?: string; constraint_name?: string; constraint?: string } })?.cause ?? (error as { code?: string; constraint_name?: string });
  return cause?.code === "23505" && [(cause as { constraint_name?: string }).constraint_name, (cause as { constraint?: string }).constraint].includes(constraint);
}

async function applyReview(
  tx: Tx, settings: LoadedSettings & { tableId: number }, actor: Actor, item: SocialContentItem, action: ReviewAction,
  feedback: string | null, plan: { account: typeof socialAccounts.$inferSelect; snapshot: DispatchSnapshot }[], now: Date,
) {
  const tableId = settings.tableId;
  const existing = await lockReview(tx, tableId, item.recordId);
  const status = action === "approve" ? "approved" : action === "reject" ? "rejected" : "changes_requested";
  const contentUpdatedAt = existing && existing.revision !== item.revision ? now : existing?.contentUpdatedAt ?? null;
  await tx.insert(socialReviews).values({
    organizationId: currentOrganizationId(), tableId, recordId: item.recordId, status, revision: item.revision, feedback,
    reviewerUserId: actor.userId, reviewerName: actor.name, reviewedAt: now, contentUpdatedAt, invalidated: false, updatedAt: now,
  }).onConflictDoUpdate({
    target: [socialReviews.organizationId, socialReviews.tableId, socialReviews.recordId],
    set: { status, revision: item.revision, feedback, reviewerUserId: actor.userId, reviewerName: actor.name, reviewedAt: now, contentUpdatedAt, invalidated: false, updatedAt: now },
  });
  await enqueueReview(tx, tableId, item.recordId);

  const current = await tx.select().from(socialDispatches)
    .where(and(inOrg(socialDispatches), eq(socialDispatches.tableId, tableId), eq(socialDispatches.recordId, item.recordId)));

  if (action !== "approve") {
    const next = action === "reject" ? "cancelled" : "waiting_approval";
    for (const dispatch of current.filter((d) => !SETTLED.includes(d.status) && d.status !== next)) {
      await tx.update(socialDispatches).set({ status: next, scheduledFor: null, nextAttemptAt: null, updatedAt: now })
        .where(eq(socialDispatches.id, dispatch.id));
      await enqueueSync(tx, dispatch);
    }
    return;
  }

  const chosenIds = new Set(plan.map((p) => p.account.id));
  for (const { account, snapshot } of plan) {
    const before = current.find((d) => d.socialAccountId === account.id);
    if (before && SETTLED.includes(before.status)) continue; // already out (or going out): never twice
    const reserved = await tx.select({ at: socialDispatches.scheduledFor }).from(socialDispatches).where(and(
      inOrg(socialDispatches), eq(socialDispatches.socialAccountId, account.id), inArray(socialDispatches.status, LIVE),
      isNotNull(socialDispatches.scheduledFor), gt(socialDispatches.scheduledFor, now),
      ...(before ? [ne(socialDispatches.id, before.id)] : []),
    ));
    const slot = nextFreeSlot(settings.schedule, now, reserved.map((r) => r.at!));
    if (!slot) throw new SocialSettingsError(`No free posting slot in the next 120 days for ${account.displayName ?? account.username ?? PLATFORMS[account.platform].label}.`, 409);
    // A new revision gets a new Idempotency-Key, unless Zernio already holds a post for this dispatch.
    const renewKey = !before || (before.revision !== item.revision && !before.zernioPostId);
    const values = {
      status: "scheduled" as const, revision: item.revision, snapshot, approvedAt: now, scheduledFor: slot, assetId: item.assetId,
      lastError: null, lastErrorCategory: null, lastFailureDefinitive: false, nextAttemptAt: null, lockedUntil: null, updatedAt: now,
      ...(renewKey ? { idempotencyKey: randomUUID(), firstAttemptAt: null, retryCount: 0 } : {}),
    };
    const [saved] = before
      ? await tx.update(socialDispatches).set(values).where(eq(socialDispatches.id, before.id)).returning()
      : await tx.insert(socialDispatches).values({
        organizationId: currentOrganizationId(), tableId, recordId: item.recordId, platform: account.platform, socialAccountId: account.id, ...values,
        idempotencyKey: randomUUID(),
      }).returning();
    await enqueueSync(tx, saved);
  }
  // Accounts deselected on this approval stop.
  const dropped = await tx.update(socialDispatches).set({ status: "cancelled", scheduledFor: null, nextAttemptAt: null, updatedAt: now })
    .where(and(
      inOrg(socialDispatches), eq(socialDispatches.tableId, tableId), eq(socialDispatches.recordId, item.recordId),
      notInArray(socialDispatches.status, [...SETTLED, "cancelled"]),
      ...(chosenIds.size ? [notInArray(socialDispatches.socialAccountId, [...chosenIds])] : []),
    )).returning({ id: socialDispatches.id, tableId: socialDispatches.tableId, recordId: socialDispatches.recordId });
  for (const dispatch of dropped) await enqueueSync(tx, dispatch);
}

async function listPostsFor(tableId: number, item: SocialContentItem, now: Date): Promise<PostView> {
  const [review] = await db.select().from(socialReviews)
    .where(and(inOrg(socialReviews), eq(socialReviews.tableId, tableId), eq(socialReviews.recordId, item.recordId))).limit(1);
  const dispatches = await db.select({ dispatch: socialDispatches, account: socialAccounts })
    .from(socialDispatches).innerJoin(socialAccounts, eq(socialAccounts.id, socialDispatches.socialAccountId))
    .where(and(inOrg(socialDispatches), eq(socialDispatches.tableId, tableId), eq(socialDispatches.recordId, item.recordId)));
  return { ...item, review: reviewView(review), dispatches: dispatches.map((d) => dispatchView(d.dispatch, d.account, now)) };
}

/* -------------------------------------------------------- dispatch actions */

export async function getDispatch(id: string): Promise<SocialDispatchRow> {
  const [row] = await db.select().from(socialDispatches).where(and(inOrg(socialDispatches), eq(socialDispatches.id, id))).limit(1);
  if (!row) throw new SocialSettingsError("Dispatch not found.", 404);
  return row;
}

export async function cancelDispatch(id: string, now = new Date()): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.update(socialDispatches).set({ status: "cancelled", scheduledFor: null, nextAttemptAt: null, updatedAt: now })
      .where(and(inOrg(socialDispatches), eq(socialDispatches.id, id), inArray(socialDispatches.status, ["waiting_approval", "scheduled", "failed"])))
      .returning();
    if (!row) throw new SocialSettingsError("Only dispatches that are waiting, scheduled or failed can be cancelled.", 409);
    await enqueueSync(tx, row);
  });
}

/** Moves a not-yet-published dispatch to another account of the same platform, with that account's next free slot. */
export async function changeDispatchAccount(id: string, accountId: string, now = new Date()): Promise<void> {
  const settings = await loadSocialSettings();
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(socialDispatches).where(and(inOrg(socialDispatches), eq(socialDispatches.id, id))).for("update").limit(1);
    if (!row) throw new SocialSettingsError("Dispatch not found.", 404);
    if (!["waiting_approval", "scheduled"].includes(row.status)) throw new SocialSettingsError("Only waiting or scheduled dispatches can change account.", 409);
    const [account] = await tx.select().from(socialAccounts).where(and(inOrg(socialAccounts), eq(socialAccounts.id, accountId), sql`${socialAccounts.disconnectedAt} IS NULL`)).limit(1);
    if (!account || account.platform !== row.platform) throw new SocialSettingsError(`Choose a connected ${PLATFORMS[row.platform].label} account.`, 400);
    let scheduledFor = row.scheduledFor;
    if (row.status === "scheduled") {
      const reserved = await tx.select({ at: socialDispatches.scheduledFor }).from(socialDispatches).where(and(
        inOrg(socialDispatches), eq(socialDispatches.socialAccountId, account.id), inArray(socialDispatches.status, LIVE), gt(socialDispatches.scheduledFor, now),
      ));
      scheduledFor = nextFreeSlot(settings.schedule, now, reserved.map((r) => r.at!));
      if (!scheduledFor) throw new SocialSettingsError("That account has no free slot in the next 120 days.", 409);
    }
    const [saved] = await tx.update(socialDispatches).set({ socialAccountId: account.id, scheduledFor, idempotencyKey: randomUUID(), firstAttemptAt: null, updatedAt: now })
      .where(eq(socialDispatches.id, id)).returning();
    await enqueueSync(tx, saved);
  });
}

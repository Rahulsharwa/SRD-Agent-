import "server-only";

import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { BaserowError, type SocialBaserow } from "./baserow";
import { normalizeAnalytics } from "./analytics";
import { flushOutbox, enqueueSync } from "./outbox.server";
import { refreshRecord } from "./posts.server";
import {
  autoRetryable, buildCreatePost, outcomeFromPost, PUBLISH_LEASE_MS, publishProblems, retryDelayMs, retryEligibility, type PublishOutcome,
} from "./publishing";
import { safeMessage } from "./redact";
import { socialAccounts, socialAnalyticsSnapshots, socialDispatches, socialReviews, socialWebhookEvents, type SocialDispatchRow } from "./schema";
import { markAccountByZernioId } from "./accounts.server";
import { baserowClient, loadSocialSettings, socialOrganizationIds, SocialSettingsError, zernioFor } from "./settings.server";
import { eventPostId, parseEvent } from "./webhook";
import { ZernioError, type FetchLike, type ZernioClient } from "./zernio";
import { OutboundHeldError, outboundHoldReason } from "@/lib/outbound/guard.server";
import { recoveryHeld } from "@/lib/recovery/hold.server";

/**
 * The publishing engine. Durable state is the social_dispatches row; the
 * rules are publishing.ts.
 *
 * publishDispatch:
 *   1. pre-flight: re-read the content row from Baserow and withdraw the
 *      approval if it changed (Baserow down → the dispatch waits, no attempt
 *      is counted, nothing is lost);
 *   2. claim: scheduled|failed → publishing in one conditional UPDATE, with
 *      a lease (locked_until) — only the claimer calls Zernio;
 *   3. call: POST /v1/posts with the dispatch's Idempotency-Key, or, once
 *      Zernio has a post id, POST /v1/posts/{id}/retry — never a second create;
 *   4. settle the outcome, enqueue the Baserow sync.
 * The reconciler settles leases that expired mid-call; webhooks and the poll
 * finish posts Zernio reported as still in progress.
 */

export type Deps = { baserow: SocialBaserow; zernio: ZernioClient };

export async function loadDeps(fetchImpl?: FetchLike): Promise<Deps | null> {
  const [baserow, zernio] = await Promise.all([baserowClient(fetchImpl), zernioFor(fetchImpl)]);
  return baserow && zernio ? { baserow, zernio } : null;
}

type ClaimMode = "scheduled" | "manual" | "retry";

async function accountFor(dispatch: SocialDispatchRow) {
  const [account] = await db.select().from(socialAccounts).where(and(inOrg(socialAccounts), eq(socialAccounts.id, dispatch.socialAccountId))).limit(1);
  return account;
}

async function settle(dispatchId: string, outcome: PublishOutcome | { kind: "error"; error: ZernioError | Error }, now: Date) {
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(socialDispatches).where(and(inOrg(socialDispatches), eq(socialDispatches.id, dispatchId))).for("update").limit(1);
    if (!row || row.status === "published") return; // a webhook got there first
    let patch: Partial<typeof socialDispatches.$inferInsert>;
    if (outcome.kind === "published") {
      patch = {
        status: "published", zernioPostId: outcome.zernioPostId, platformPostId: outcome.platformPostId ?? row.platformPostId,
        postUrl: outcome.postUrl ?? row.postUrl, publishedAt: outcome.publishedAt ? new Date(outcome.publishedAt) : now,
        lastError: null, lastErrorCategory: null, nextAttemptAt: null, lockedUntil: null,
      };
    } else if (outcome.kind === "pending") {
      // Zernio has it and is still publishing: keep the claim, poll again after the lease.
      patch = { status: "publishing", zernioPostId: outcome.zernioPostId, lockedUntil: new Date(now.getTime() + PUBLISH_LEASE_MS) };
    } else {
      const zernioError = outcome.kind === "error" && outcome.error instanceof ZernioError ? outcome.error : null;
      const zernioPostId = outcome.kind === "failed" ? outcome.zernioPostId ?? row.zernioPostId : row.zernioPostId;
      const definitive = outcome.kind === "failed" ? true : zernioError?.definitive ?? false;
      const category = outcome.kind === "failed" ? outcome.category : zernioError?.code ?? null;
      const error = outcome.kind === "failed" ? safeMessage(outcome.error) : safeMessage(outcome.error);
      const state = { status: "failed" as const, zernioPostId, firstAttemptAt: row.firstAttemptAt, lastFailureDefinitive: definitive, retryCount: row.retryCount, definitiveCategory: category };
      const again = autoRetryable(state, now);
      patch = {
        status: "failed", zernioPostId, lastError: error, lastErrorCategory: category, lastFailureDefinitive: definitive, lockedUntil: null,
        nextAttemptAt: again ? new Date(now.getTime() + retryDelayMs(row.retryCount + 1, zernioError?.retryAfterSeconds)) : null,
      };
    }
    const [saved] = await tx.update(socialDispatches).set({ ...patch, updatedAt: now }).where(eq(socialDispatches.id, row.id)).returning();
    await enqueueSync(tx, saved);
  });
}

/**
 * Publishes one dispatch now, if it may go. `mode`: "scheduled" (the job, at
 * its slot), "manual" (Publish now), "retry" (Retry button or an automatic
 * retry, which counts in retry_count).
 */
export async function publishDispatch(deps: Deps, dispatchId: string, mode: ClaimMode, now = new Date()): Promise<SocialDispatchRow> {
  const [initial] = await db.select().from(socialDispatches).where(and(inOrg(socialDispatches), eq(socialDispatches.id, dispatchId))).limit(1);
  if (!initial) throw new SocialSettingsError("Dispatch not found.", 404);
  if (mode === "retry") {
    const eligibility = retryEligibility(initial, now);
    if (!eligibility.ok) throw new SocialSettingsError(eligibility.reason, 409);
  } else if (initial.status !== "scheduled") {
    throw new SocialSettingsError("Only scheduled dispatches can be published.", 409);
  }

  // 1. Pre-flight: approval still stands for exactly this content?
  try {
    const { item, invalidated } = await refreshRecord(deps.baserow, initial.tableId, initial.recordId, now);
    if (invalidated || item.revision !== initial.revision) {
      throw new SocialSettingsError("The content changed after approval; it needs review again before it can publish.", 409);
    }
  } catch (error) {
    if (error instanceof SocialSettingsError) throw error;
    // Baserow unreachable: wait, without spending an attempt.
    await db.update(socialDispatches).set({
      nextAttemptAt: new Date(now.getTime() + 5 * 60_000), updatedAt: now,
      lastError: error instanceof BaserowError ? `Waiting for Baserow to confirm the content: ${error.message}` : "Waiting for Baserow to confirm the content.",
    }).where(and(inOrg(socialDispatches), eq(socialDispatches.id, dispatchId)));
    throw new SocialSettingsError("Baserow is unreachable, so the approved content could not be confirmed. It will be tried again.", 503);
  }
  const [review] = await db.select().from(socialReviews)
    .where(and(inOrg(socialReviews), eq(socialReviews.tableId, initial.tableId), eq(socialReviews.recordId, initial.recordId))).limit(1);
  if (review?.status !== "approved" || review.revision !== initial.revision) throw new SocialSettingsError("Only approved content can be published.", 409);
  const account = await accountFor(initial);
  if (!account || account.disconnectedAt) throw new SocialSettingsError("The destination account is disconnected.", 409);
  const problems = publishProblems(initial.snapshot);
  if (problems.length) {
    await settle(initial.id, { kind: "failed", zernioPostId: null, error: problems.join(" "), category: "user_content" }, now);
    throw new SocialSettingsError(problems.join(" "), 400);
  }

  // Nothing is published under a recovery hold or for an organization being deleted; the dispatch stays scheduled.
  const held = await outboundHoldReason();
  if (held) throw new SocialSettingsError(new OutboundHeldError(held).message, 409);

  // 2. Claim.
  const from = mode === "retry" ? ["failed"] : ["scheduled"];
  const [claimed] = await db.update(socialDispatches).set({
    status: "publishing", attemptCount: sql`${socialDispatches.attemptCount} + 1`, lastAttemptAt: now,
    firstAttemptAt: sql`COALESCE(${socialDispatches.firstAttemptAt}, ${now.toISOString()}::timestamptz)`,
    retryCount: mode === "retry" ? sql`${socialDispatches.retryCount} + 1` : socialDispatches.retryCount,
    lockedUntil: new Date(now.getTime() + PUBLISH_LEASE_MS), nextAttemptAt: null, updatedAt: now,
  }).where(and(
    inOrg(socialDispatches), eq(socialDispatches.id, dispatchId), inArray(socialDispatches.status, from as SocialDispatchRow["status"][]),
    eq(socialDispatches.revision, initial.revision),
    ...(mode === "scheduled" ? [lte(socialDispatches.scheduledFor, now)] : []),
  )).returning();
  if (!claimed) throw new SocialSettingsError("Another worker is already publishing this dispatch.", 409);
  await db.transaction((tx) => enqueueSync(tx, claimed));

  // 3. Call Zernio.
  try {
    if (claimed.zernioPostId) {
      const { body } = await deps.zernio.retryPost(claimed.zernioPostId);
      await settle(claimed.id, outcomeFromPost(body?.post, claimed.platform, account.zernioAccountId) ?? { kind: "pending", zernioPostId: claimed.zernioPostId }, now);
    } else {
      const { body } = await deps.zernio.createPost(buildCreatePost(claimed.snapshot, account.zernioAccountId), claimed.idempotencyKey);
      const outcome = outcomeFromPost(body?.post, claimed.platform, account.zernioAccountId);
      await settle(claimed.id, outcome ?? { kind: "error", error: new ZernioError("Zernio accepted the post but returned no post id.", null, "no_post_id", false) }, now);
    }
  } catch (error) {
    if (error instanceof ZernioError && error.status === 409 && typeof error.details?.existingPostId === "string") {
      // duplicate_content: the post already exists — adopt it, never create another.
      const existing = error.details.existingPostId;
      const post = await deps.zernio.getPost(existing).catch(() => null);
      await settle(claimed.id, outcomeFromPost(post ?? { _id: existing }, claimed.platform, account.zernioAccountId) ?? { kind: "pending", zernioPostId: existing }, now);
    } else {
      await settle(claimed.id, { kind: "error", error: error instanceof Error ? error : new Error("Publishing failed") }, now);
    }
  }
  const [final] = await db.select().from(socialDispatches).where(and(inOrg(socialDispatches), eq(socialDispatches.id, dispatchId))).limit(1);
  return final;
}

/** Settles publishing claims whose lease expired (a crash or timeout mid-call). */
export async function reconcileStuck(deps: Deps, now = new Date()): Promise<number> {
  const stuck = await db.select().from(socialDispatches).where(and(
    inOrg(socialDispatches), eq(socialDispatches.status, "publishing"), lte(socialDispatches.lockedUntil, now),
  )).limit(50);
  for (const row of stuck) {
    const account = await accountFor(row);
    if (row.zernioPostId && account) {
      try {
        const post = await deps.zernio.getPost(row.zernioPostId);
        await settle(row.id, outcomeFromPost(post, row.platform, account.zernioAccountId) ?? { kind: "pending", zernioPostId: row.zernioPostId }, now);
      } catch (error) {
        await db.update(socialDispatches).set({ lockedUntil: new Date(now.getTime() + PUBLISH_LEASE_MS), lastError: safeMessage(error) })
          .where(eq(socialDispatches.id, row.id));
      }
    } else {
      // We never heard back: outcome unknown. Retrying with the same key is safe inside Zernio's window.
      await settle(row.id, { kind: "error", error: new ZernioError("No answer from Zernio; outcome unknown.", null, "uncertain", false) }, now);
    }
  }
  return stuck.length;
}

/** The publisher pass for the organization in scope. */
export async function publishDue(deps: Deps, now = new Date()): Promise<{ published: number; failed: number; deferred: number; retried: number }> {
  const settings = await loadSocialSettings();
  const summary = { published: 0, failed: 0, deferred: 0, retried: 0 };
  await reconcileStuck(deps, now);
  if (!settings.schedule.autoPost) return summary; // manual mode: only Publish now / Retry send.

  const due = await db.select({ id: socialDispatches.id, status: socialDispatches.status }).from(socialDispatches).where(and(
    inOrg(socialDispatches),
    or(
      and(eq(socialDispatches.status, "scheduled"), lte(socialDispatches.scheduledFor, now), or(isNull(socialDispatches.nextAttemptAt), lte(socialDispatches.nextAttemptAt, now))),
      and(eq(socialDispatches.status, "failed"), isNotNull(socialDispatches.nextAttemptAt), lte(socialDispatches.nextAttemptAt, now)),
    ),
  )).orderBy(asc(socialDispatches.scheduledFor)).limit(20);
  for (const { id, status } of due) {
    try {
      const row = await publishDispatch(deps, id, status === "failed" ? "retry" : "scheduled", now);
      if (status === "failed") summary.retried++;
      if (row.status === "published") summary.published++;
      else if (row.status === "failed") summary.failed++;
    } catch (error) {
      console.warn(`[social] dispatch ${id} not published this pass: ${safeMessage(error)}`);
      summary.deferred++;
    }
  }
  return summary;
}

/* ------------------------------------------------------------------ webhooks */

/** Stores a verified delivery once (deduplicated on Zernio's event id). Returns false for a duplicate. */
export async function recordWebhookEvent(payload: unknown, headerEventId: string | null, headerEvent: string | null): Promise<boolean> {
  const event = parseEvent(payload, headerEventId, headerEvent);
  if (!event) throw new SocialSettingsError("Not a Zernio event.", 400);
  const inserted = await db.insert(socialWebhookEvents).values({
    organizationId: currentOrganizationId(), providerEventId: event.id, event: event.event, payload: payload as object,
  }).onConflictDoNothing().returning({ id: socialWebhookEvents.id });
  return inserted.length > 0;
}

export async function processWebhookEvents(now = new Date()): Promise<number> {
  const events = await db.select().from(socialWebhookEvents)
    .where(and(inOrg(socialWebhookEvents), inArray(socialWebhookEvents.status, ["received", "failed"]), lte(socialWebhookEvents.attempts, 5)))
    .orderBy(asc(socialWebhookEvents.receivedAt)).limit(100);
  for (const row of events) {
    // Claim: one processor per event.
    const [claimed] = await db.update(socialWebhookEvents).set({ attempts: sql`${socialWebhookEvents.attempts} + 1` })
      .where(and(eq(socialWebhookEvents.id, row.id), eq(socialWebhookEvents.attempts, row.attempts))).returning({ id: socialWebhookEvents.id });
    if (!claimed) continue;
    try {
      const status = await applyEvent(row.payload, now);
      await db.update(socialWebhookEvents).set({ status, processedAt: now, error: null }).where(eq(socialWebhookEvents.id, row.id));
    } catch (error) {
      await db.update(socialWebhookEvents).set({ status: "failed", error: safeMessage(error) }).where(eq(socialWebhookEvents.id, row.id));
    }
  }
  return events.length;
}

async function applyEvent(payload: unknown, now: Date): Promise<"processed" | "ignored"> {
  const event = parseEvent(payload);
  if (!event) return "ignored";
  if (event.event === "account.disconnected" && event.accountId) {
    await markAccountByZernioId(event.accountId, "needs_reconnect", "Zernio reported the account disconnected. Reconnect it.");
    return "processed";
  }
  if (event.event === "account.connected" && event.accountId) {
    await markAccountByZernioId(event.accountId, "active", "Connected (reported by Zernio).");
    return "processed";
  }
  if (!event.event.startsWith("post.")) return "ignored";
  const postId = eventPostId(event);
  if (!postId) return "ignored";
  const [row] = await db.select().from(socialDispatches).where(and(inOrg(socialDispatches), eq(socialDispatches.zernioPostId, postId))).limit(1);
  if (!row) return "ignored"; // a post made outside AgentSDR
  const account = await accountFor(row);
  if (!account) return "ignored";
  if (event.event === "post.cancelled") {
    await settle(row.id, { kind: "failed", zernioPostId: postId, error: "Zernio cancelled the post (its account was disconnected).", category: "account_issue" }, now);
    return "processed";
  }
  const outcome = outcomeFromPost(event.post, row.platform, account.zernioAccountId);
  if (!outcome || outcome.kind === "pending") return "ignored";
  await settle(row.id, outcome, now);
  return "processed";
}

/* ----------------------------------------------------------------- analytics */

const ANALYTICS_EVERY_MS = 6 * 60 * 60_000;
const ANALYTICS_WINDOW_DAYS = 90;

export async function refreshAnalytics(deps: Pick<Deps, "zernio">, options: { force?: boolean; dispatchIds?: string[] } = {}, now = new Date()): Promise<{ stored: number; failed: number }> {
  const since = new Date(now.getTime() - ANALYTICS_WINDOW_DAYS * 86_400_000);
  const published = await db.select({ dispatch: socialDispatches, account: socialAccounts })
    .from(socialDispatches).innerJoin(socialAccounts, eq(socialAccounts.id, socialDispatches.socialAccountId))
    .where(and(
      inOrg(socialDispatches), eq(socialDispatches.status, "published"), isNotNull(socialDispatches.zernioPostId), gte(socialDispatches.publishedAt, since),
      ...(options.dispatchIds?.length ? [inArray(socialDispatches.id, options.dispatchIds)] : []),
    )).limit(200);
  let stored = 0;
  let failed = 0;
  for (const { dispatch, account } of published) {
    if (!options.force) {
      const [latest] = await db.select({ at: socialAnalyticsSnapshots.fetchedAt }).from(socialAnalyticsSnapshots)
        .where(and(inOrg(socialAnalyticsSnapshots), eq(socialAnalyticsSnapshots.dispatchId, dispatch.id)))
        .orderBy(desc(socialAnalyticsSnapshots.fetchedAt)).limit(1);
      if (latest && now.getTime() - latest.at.getTime() < ANALYTICS_EVERY_MS) continue;
    }
    try {
      const raw = await deps.zernio.postAnalytics(dispatch.zernioPostId!);
      const snapshot = normalizeAnalytics(dispatch.platform, raw, dispatch.zernioPostId!);
      await db.insert(socialAnalyticsSnapshots).values({
        organizationId: currentOrganizationId(), dispatchId: dispatch.id, socialAccountId: account.id, tableId: dispatch.tableId, recordId: dispatch.recordId,
        platform: dispatch.platform, zernioPostId: dispatch.zernioPostId!, platformPostId: dispatch.platformPostId,
        metrics: snapshot.metrics, unavailable: snapshot.unavailable,
        providerSyncedAt: snapshot.providerSyncedAt ? new Date(snapshot.providerSyncedAt) : null, raw: raw as object, fetchedAt: now,
      });
      if (!dispatch.postUrl && snapshot.platformPostUrl) {
        await db.update(socialDispatches).set({ postUrl: snapshot.platformPostUrl }).where(eq(socialDispatches.id, dispatch.id));
      }
      stored++;
    } catch {
      failed++;
    }
  }
  return { stored, failed };
}

/* ------------------------------------------------------------- platform job */

/**
 * The `social-publishing` platform job: for every organization with social
 * settings, in its own scope — webhook events, stuck claims, due
 * dispatches (auto-post only), then the Baserow outbox. Each organization
 * that has not connected both Baserow and Zernio is skipped.
 */
export async function runSocialPublishing(now = new Date()) {
  if (process.env.PAUSE_SOCIAL_PUBLISHING === "true" || await recoveryHeld()) return { paused: true };
  const totals = { organizations: 0, published: 0, failed: 0, outboxSent: 0, events: 0 };
  for (const organizationId of await socialOrganizationIds()) {
    await runInOrganization(organizationId, async () => {
      try {
        totals.events += await processWebhookEvents(now);
        const deps = await loadDeps();
        if (!deps) return;
        totals.organizations++;
        const summary = await publishDue(deps, now);
        totals.published += summary.published;
        totals.failed += summary.failed;
        totals.outboxSent += (await flushOutbox(deps.baserow, now)).sent;
      } catch (error) {
        console.error(`[social] organization ${organizationId}: ${safeMessage(error)}`);
      }
    });
  }
  return totals;
}

export async function runSocialAnalytics(now = new Date()) {
  const totals = { organizations: 0, stored: 0, failed: 0 };
  for (const organizationId of await socialOrganizationIds()) {
    await runInOrganization(organizationId, async () => {
      try {
        const zernio = await zernioFor();
        if (!zernio) return;
        totals.organizations++;
        const result = await refreshAnalytics({ zernio }, {}, now);
        totals.stored += result.stored;
        totals.failed += result.failed;
      } catch (error) {
        console.error(`[social] analytics ${organizationId}: ${safeMessage(error)}`);
      }
    });
  }
  return totals;
}

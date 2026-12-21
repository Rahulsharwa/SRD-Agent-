import "server-only";

import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { channelRules } from "@/lib/channels/rules.server";
import type { BaserowRow } from "@/lib/social/mapping";
import { safeMessage } from "@/lib/social/redact";
import { clearSuppressionFreshnessCache } from "@/lib/suppression/freshness.server";
import { currentOrganizationId, inOrg, maybeCurrentOrganizationId, runInOrganization } from "@/lib/tenancy/scope";
import { BaserowLimitError } from "../client";
import { baserowReconcileCursors, baserowRowMap, baserowSyncOutbox, baserowTables } from "../schema";
import { allEntityVersions } from "./adapters.server";
import { BLOCKING_TABLE_KEYS, isSyncedTable } from "./coverage";
import { enqueueEntity, receiveDelete, receiveRow, remoteModified, tableContext, type SyncOptions, type TableCtx } from "./engine.server";
import { incrementalSince, isDrift, reconcileDue } from "./reconcileRules";

/**
 * The reconciler (plan §3.2 step 7, §7): what a webhook missed, rows edited
 * while webhooks were off, late stale writes, rows deleted in Baserow.
 *
 * Incremental: rows newest first by Baserow's Updated At, back to the cursor
 * (less an overlap), each taken through the same §4 flow as a webhook event.
 * Full: every row, then mapped rows Baserow no longer has (deletes) and
 * records never written (queued). A finished pass sets the table's
 * `last_reconciled_at` to when it began: the suppression freshness clock.
 * One instance per table at a time (a lease on its cursor); only switched-on
 * workspaces; a paused quota group is skipped.
 */

const PAGE = 200;
const MAX_INCREMENTAL_ROWS = 5_000;
const MAX_FULL_ROWS = 100_000;
const LEASE_MS = { incremental: 5 * 60_000, full: 30 * 60_000 } as const;

export type ReconcileResult = { tables: number; full: number; incremental: number; rowsChecked: number; drift: number; failed: number; deferred: number };

type Candidate = { organizationId: string; tableId: string; key: string; purpose: string; cursorAt: Date | null; lastIncrementalAt: Date | null; lastFullAt: Date | null };

/** `at` stands in for the current time when deciding what is due (tests). */
export async function runBaserowReconcile(options: SyncOptions & { at?: Date; maxTables?: number } = {}): Promise<ReconcileResult> {
  const organizationId = maybeCurrentOrganizationId();
  const result: ReconcileResult = { tables: 0, full: 0, incremental: 0, rowsChecked: 0, drift: 0, failed: 0, deferred: 0 };
  const candidates = await db.execute<Candidate>(sql`
    select t.organization_id as "organizationId", t.id as "tableId", t.key, w.purpose,
      c.cursor_at as "cursorAt", c.last_incremental_at as "lastIncrementalAt", c.last_full_at as "lastFullAt"
    from baserow_tables t
    join baserow_workspaces w on w.organization_id = t.organization_id and w.id = t.workspace_id
    join baserow_connections cn on cn.organization_id = w.organization_id and cn.id = w.connection_id
    join baserow_quota_groups g on g.organization_id = cn.organization_id and g.id = cn.quota_group_id
    left join baserow_reconcile_cursors c on c.organization_id = t.organization_id and c.table_id = t.id
    where w.sync_enabled and t.baserow_table_id is not null and cn.disconnected_at is null
      and (g.cooldown_until is null or g.cooldown_until <= now())
      and (c.lease_until is null or c.lease_until < now())
      and (${organizationId}::uuid is null or t.organization_id = ${organizationId})
    order by coalesce(c.last_incremental_at, c.last_full_at, 'epoch'::timestamptz), t.id
    limit 200`);
  const maxTables = options.maxTables ?? 4;
  for (const candidate of candidates) {
    if (result.tables >= maxTables) break;
    if (!isSyncedTable(candidate.purpose, candidate.key)) continue;
    await runInOrganization(candidate.organizationId, async () => {
      const now = options.at ?? new Date();
      const rules = await channelRules("general");
      const blocking = (BLOCKING_TABLE_KEYS as readonly string[]).includes(candidate.key);
      const cursor = { cursorAt: toDate(candidate.cursorAt), lastIncrementalAt: toDate(candidate.lastIncrementalAt), lastFullAt: toDate(candidate.lastFullAt) };
      const kind = reconcileDue(cursor, blocking, { blockingMinutes: rules.baserowReconcileMinutes, otherMinutes: rules.baserowReconcileOtherMinutes, fullHours: rules.baserowFullReconcileHours }, now);
      if (!kind) return;
      const holder = randomUUID();
      if (!await takeLease(candidate.tableId, holder, LEASE_MS[kind])) return;
      result.tables += 1;
      result[kind] += 1;
      try {
        const ctx = await tableContext(candidate.tableId, options);
        const pass = kind === "full" ? await fullPass(ctx, holder) : await incrementalPass(ctx, holder, cursor.cursorAt!);
        result.rowsChecked += pass.checked;
        result.drift += pass.drift;
        await finish(candidate.tableId, holder, now, kind, pass);
        clearSuppressionFreshnessCache(candidate.organizationId);
      } catch (error) {
        if (error instanceof BaserowLimitError) result.deferred += 1; else result.failed += 1;
        await db.update(baserowReconcileCursors).set({
          lastError: error instanceof BaserowLimitError ? null : safeMessage(error instanceof Error ? error.message : "Reconcile failed").slice(0, 500),
          leaseHolder: null, leaseUntil: null, updatedAt: new Date(),
        }).where(and(inOrg(baserowReconcileCursors), eq(baserowReconcileCursors.tableId, candidate.tableId), eq(baserowReconcileCursors.leaseHolder, holder)));
      }
    });
  }
  return result;
}

const toDate = (value: Date | string | null) => (value ? new Date(value) : null);

async function takeLease(tableId: string, holder: string, ms: number): Promise<boolean> {
  const rows = await db.execute<{ id: string }>(sql`
    insert into baserow_reconcile_cursors (organization_id, table_id, lease_holder, lease_until)
    select organization_id, id, ${holder}, now() + ${`${ms} milliseconds`}::interval from baserow_tables
      where organization_id = ${currentOrganizationId()} and id = ${tableId}
    on conflict (organization_id, table_id) do update set lease_holder = excluded.lease_holder, lease_until = excluded.lease_until, updated_at = now()
      where baserow_reconcile_cursors.lease_until is null or baserow_reconcile_cursors.lease_until < now()
    returning id`);
  return rows.length > 0;
}

async function renewLease(tableId: string, holder: string, ms: number) {
  const rows = await db.update(baserowReconcileCursors).set({ leaseUntil: sql`now() + ${`${ms} milliseconds`}::interval` })
    .where(and(inOrg(baserowReconcileCursors), eq(baserowReconcileCursors.tableId, tableId), eq(baserowReconcileCursors.leaseHolder, holder)))
    .returning({ id: baserowReconcileCursors.id });
  if (!rows.length) throw new Error("Another worker took over this table's reconcile");
}

type Pass = { checked: number; drift: number; newest: Date | null; complete: boolean };

/** Rows newest first, back to the cursor. */
async function incrementalPass(ctx: TableCtx, holder: string, cursorAt: Date): Promise<Pass> {
  const since = incrementalSince(cursorAt);
  const pass: Pass = { checked: 0, drift: 0, newest: cursorAt, complete: false };
  for (let page = 1; pass.checked < MAX_INCREMENTAL_ROWS; page++) {
    await renewLease(ctx.table.id, holder, LEASE_MS.incremental);
    const batch = await ctx.client.rowsSorted(ctx.baserowTableId, "-Updated At", page, PAGE);
    for (const row of batch.results) {
      const at = remoteModified(row);
      if (at && at < since) { pass.complete = true; return pass; }
      await take(ctx, row, pass);
    }
    if (!batch.next) { pass.complete = true; return pass; }
  }
  return pass;
}

/** Every row; then deletes and records Baserow has never had. */
async function fullPass(ctx: TableCtx, holder: string): Promise<Pass> {
  const pass: Pass = { checked: 0, drift: 0, newest: null, complete: false };
  const seen = new Set<number>();
  for (let page = 1; ; page++) {
    if (pass.checked >= MAX_FULL_ROWS) return pass;
    await renewLease(ctx.table.id, holder, LEASE_MS.full);
    const batch = await ctx.client.rowsSorted(ctx.baserowTableId, null, page, PAGE);
    for (const row of batch.results) {
      seen.add(row.id);
      await take(ctx, row, pass);
    }
    if (!batch.next) break;
  }
  pass.complete = true;
  // Mapped rows Baserow no longer has: deleted there (a missed webhook).
  const maps = await db.select({ rowId: baserowRowMap.baserowRowId }).from(baserowRowMap)
    .where(and(inOrg(baserowRowMap), eq(baserowRowMap.tableId, ctx.table.id), isNotNull(baserowRowMap.baserowRowId), isNull(baserowRowMap.tombstonedAt)));
  for (const { rowId } of maps) {
    if (rowId === null || seen.has(rowId)) continue;
    await receiveDelete(ctx, rowId);
    pass.drift += 1;
  }
  // Records Baserow has never had, with nothing queued for them.
  if (ctx.table.direction !== "pull") {
    const known = new Set((await db.select({ id: baserowRowMap.entityId }).from(baserowRowMap)
      .where(and(inOrg(baserowRowMap), eq(baserowRowMap.tableId, ctx.table.id)))).map((r) => r.id));
    for (const { id } of await db.select({ id: baserowSyncOutbox.entityId }).from(baserowSyncOutbox)
      .where(and(inOrg(baserowSyncOutbox), eq(baserowSyncOutbox.tableId, ctx.table.id)))) known.add(id);
    for (const entity of await allEntityVersions(ctx.workspace.purpose, ctx.table.key)) {
      if (known.has(entity.id)) continue;
      await enqueueEntity(ctx, entity.id);
      pass.drift += 1;
    }
  }
  return pass;
}

async function take(ctx: TableCtx, row: BaserowRow, pass: Pass) {
  const outcome = await receiveRow(ctx, row);
  pass.checked += 1;
  if (isDrift(outcome)) pass.drift += 1;
  const at = remoteModified(row);
  if (at && (!pass.newest || at > pass.newest)) pass.newest = at;
}

async function finish(tableId: string, holder: string, startedAt: Date, kind: "full" | "incremental", pass: Pass) {
  await db.update(baserowReconcileCursors).set({
    // An incremental pass that hit its row cap leaves the cursor and asks for a full pass instead.
    ...(pass.complete ? { cursorAt: pass.newest ?? startedAt, lastIncrementalAt: startedAt } : { lastFullAt: null }),
    ...(kind === "full" && pass.complete ? { lastFullAt: startedAt } : {}),
    rowsChecked: pass.checked, driftFound: pass.drift, lastError: null, leaseHolder: null, leaseUntil: null, updatedAt: new Date(),
  }).where(and(inOrg(baserowReconcileCursors), eq(baserowReconcileCursors.tableId, tableId), eq(baserowReconcileCursors.leaseHolder, holder)));
  if (pass.complete) {
    await db.update(baserowTables).set({ lastReconciledAt: startedAt, updatedAt: new Date() })
      .where(and(inOrg(baserowTables), eq(baserowTables.id, tableId)));
  }
}

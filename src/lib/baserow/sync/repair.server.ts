import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { inboundEvents } from "@/lib/inbox/schema";
import { inOrg } from "@/lib/tenancy/scope";
import type { BaserowClient } from "../client";
import { baserowRowMap, baserowSyncOutbox, baserowTables, baserowWorkspaces } from "../schema";
import { replaceTableWebhook } from "./admin.server";
import { adapterFor, allEntityVersions } from "./adapters.server";
import { forgetFieldDetails } from "./engine.server";

/**
 * What the sync does after the structure of a table changed under it (Phase
 * 11, plan §10). Called by the structure check, Fix automatically and guided
 * conversions, inside the organization's scope.
 *
 *  - resume: a table that is whole again gets its paused work back at once.
 *  - refill: fields created or retyped on a table that holds rows are filled
 *    from PostgreSQL. Their last-synced base is set to empty first, so the
 *    empty field is never read as "cleared in Baserow" and AgentSDR's value
 *    goes out (a repair push of every row).
 *  - remap: a table that was recreated (a new Baserow table id) has no rows
 *    AgentSDR knows: its row map is dropped, its old webhook replaced, events
 *    about the old table discarded, and every record pushed again.
 */

type TableRow = typeof baserowTables.$inferSelect;

async function tableRow(tableId: string): Promise<{ table: TableRow; purpose: string; syncEnabled: boolean } | null> {
  const [row] = await db.select({ table: baserowTables, purpose: baserowWorkspaces.purpose, syncEnabled: baserowWorkspaces.syncEnabled })
    .from(baserowTables)
    .innerJoin(baserowWorkspaces, and(eq(baserowWorkspaces.organizationId, baserowTables.organizationId), eq(baserowWorkspaces.id, baserowTables.workspaceId)))
    .where(and(inOrg(baserowTables), eq(baserowTables.id, tableId)));
  return row ?? null;
}

/** Puts every record of the table in the queue as a repair push (writes every field). Returns how many. */
export async function requeueTable(tableId: string): Promise<number> {
  const found = await tableRow(tableId);
  if (!found || !found.syncEnabled || found.table.direction === "pull" || !found.table.baserowTableId || !adapterFor(found.purpose, found.table.key)) return 0;
  const rows = await allEntityVersions(found.purpose, found.table.key);
  for (let i = 0; i < rows.length; i += 1000) {
    const chunk = rows.slice(i, i + 1000).map((r) => ({ id: r.id, version: Number(r.version) }));
    await db.execute(sql`
      insert into baserow_sync_outbox (organization_id, table_id, entity_id, operation, desired_version, status, repair, next_attempt_at)
      select ${found.table.organizationId}::uuid, ${tableId}::uuid, x.id, 'upsert', x.version, 'pending', true, now()
        from jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) as x(id text, version bigint)
      on conflict (organization_id, table_id, entity_id) do update set
        desired_version = greatest(baserow_sync_outbox.desired_version, excluded.desired_version),
        repair = true,
        status = case when baserow_sync_outbox.status in ('synced', 'dead_letter', 'retry_wait', 'blocked') then 'pending' else baserow_sync_outbox.status end,
        attempts = case when baserow_sync_outbox.status in ('synced', 'dead_letter') then 0 else baserow_sync_outbox.attempts end,
        error_code = case when baserow_sync_outbox.status in ('synced', 'dead_letter', 'retry_wait', 'blocked') then null else baserow_sync_outbox.error_code end,
        next_attempt_at = now(), updated_at = now()`);
  }
  return rows.length;
}

/** The table is whole again: its paused pushes and held Baserow events go now. */
export async function resumeTable(tableId: string): Promise<{ pushes: number; events: number }> {
  forgetFieldDetails(tableId);
  const pushes = await db.update(baserowSyncOutbox).set({ status: "pending", errorCode: null, error: null, nextAttemptAt: new Date(), updatedAt: new Date() })
    .where(and(inOrg(baserowSyncOutbox), eq(baserowSyncOutbox.tableId, tableId), eq(baserowSyncOutbox.status, "retry_wait"), eq(baserowSyncOutbox.errorCode, "table_paused")))
    .returning({ id: baserowSyncOutbox.id });
  const events = await db.update(inboundEvents).set({ retryAt: new Date() })
    .where(and(inOrg(inboundEvents), eq(inboundEvents.source, "baserow"), eq(inboundEvents.processed, false),
      sql`${inboundEvents.payload}->>'tableId' = ${tableId}`, sql`${inboundEvents.error} like '% is paused:%'`))
    .returning({ id: inboundEvents.id });
  return { pushes: pushes.length, events: events.length };
}

/**
 * Fields that are new (or retyped) on a table with rows: their base becomes
 * empty and every record is pushed again, so AgentSDR's values fill them.
 */
export async function refillFields(tableId: string, fieldNames: string[]): Promise<number> {
  if (!fieldNames.length) return 0;
  forgetFieldDetails(tableId);
  const blank = Object.fromEntries(fieldNames.map((name) => [name, null]));
  await db.update(baserowRowMap).set({ lastSyncedValues: sql`${baserowRowMap.lastSyncedValues} || ${JSON.stringify(blank)}::jsonb`, updatedAt: new Date() })
    .where(and(inOrg(baserowRowMap), eq(baserowRowMap.tableId, tableId)));
  return requeueTable(tableId);
}

/** A table now living under another Baserow table id: forget the old rows and push everything again. */
export async function remapTable(tableId: string, client: BaserowClient | null): Promise<{ requeued: number; webhook: { ok: boolean; note?: string } | null }> {
  forgetFieldDetails(tableId);
  await db.delete(baserowRowMap).where(and(inOrg(baserowRowMap), eq(baserowRowMap.tableId, tableId)));
  // Events about the old table's rows mean nothing for the new one.
  await db.update(inboundEvents).set({ processed: true, status: "ok", error: "Dropped: the table was recreated", retryAt: null })
    .where(and(inOrg(inboundEvents), eq(inboundEvents.source, "baserow"), eq(inboundEvents.processed, false), sql`${inboundEvents.payload}->>'tableId' = ${tableId}`));
  await db.update(baserowSyncOutbox).set({ repair: true, status: "pending", errorCode: null, error: null, nextAttemptAt: new Date(), updatedAt: new Date() })
    .where(and(inOrg(baserowSyncOutbox), eq(baserowSyncOutbox.tableId, tableId), inArray(baserowSyncOutbox.status, ["retry_wait", "blocked", "manual_review", "uncertain"])));
  const found = await tableRow(tableId);
  const webhook = found && client && found.table.webhookId !== null ? await replaceTableWebhook(client, found.table, found.syncEnabled) : null;
  return { requeued: await requeueTable(tableId), webhook };
}

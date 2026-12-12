import "server-only";

import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { inboundEvents } from "@/lib/inbox/schema";
import { safeMessage } from "@/lib/social/redact";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { BaserowConnectionError, baserowClientFor } from "../connections.server";
import { baserowConnections, baserowQuotaGroups, baserowReconcileCursors, baserowRowMap, baserowSyncConflicts, baserowSyncOutbox, baserowTables, baserowWorkspaces, type BaserowOutboxStatus } from "../schema";
import { adapterFor, allEntityVersions } from "./adapters.server";
import { enqueueEntity, type SyncOptions } from "./engine.server";
import { newWebhookSecret, WEBHOOK_EVENTS, webhookUrl, BASEROW_WEBHOOK_HEADER } from "./inbox.server";

/**
 * Switching a workspace's sync on and off, the Sync health page, and the
 * person's answers to what the sync could not decide (plan §3.2, §5).
 * Every function runs inside the caller's organization scope; the routes
 * require `integrations: manage`.
 */

const SYNCABLE = ["leads_crm", "campaigns"] as const;
type SyncablePurpose = (typeof SYNCABLE)[number];
const PROBLEM: BaserowOutboxStatus[] = ["uncertain", "reconciling", "retry_wait", "conflict", "manual_review", "blocked", "dead_letter"];

/** A BaserowConnectionError, so baserowRoute answers it with its message and status. */
export class SyncAdminError extends BaserowConnectionError {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function requireId(id: string) {
  if (!UUID.test(id)) throw new SyncAdminError("Not found.", 404);
}

async function workspaceFor(purpose: string) {
  if (!SYNCABLE.includes(purpose as SyncablePurpose)) throw new SyncAdminError("Nothing in this workspace syncs yet.");
  const [workspace] = await db.select().from(baserowWorkspaces)
    .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.purpose, purpose as SyncablePurpose)));
  if (!workspace) throw new SyncAdminError("Point this workspace at a Baserow database first.", 409);
  return workspace;
}

export type SyncSwitchResult = { purpose: string; enabled: boolean; queued: number; webhooks: { table: string; ok: boolean; note?: string }[] };

/**
 * On: the flag goes up first (so the triggers start queueing), every row of
 * each synced table is queued once, and each table that takes changes from
 * Baserow gets a webhook (best effort: without one, Baserow's changes wait
 * for the reconciler). Off: the flag comes down and the webhooks are removed
 * (best effort). Queued work stays and resumes when it is switched back on.
 */
export async function setBaserowSync(purpose: string, enabled: boolean, actor: string | null, options: SyncOptions = {}): Promise<SyncSwitchResult> {
  const workspace = await workspaceFor(purpose);
  const org = currentOrganizationId();
  const tables = (await db.select().from(baserowTables).where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspace.id))))
    .filter((t) => t.baserowTableId && adapterFor(purpose, t.key));
  if (enabled && !tables.length) throw new SyncAdminError("No synced table is linked yet. Check this workspace's structure first.", 409);

  await db.update(baserowWorkspaces).set(enabled
    ? { syncEnabled: true, syncEnabledAt: new Date(), syncEnabledBy: actor, updatedAt: new Date() }
    : { syncEnabled: false, updatedAt: new Date() })
    .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, workspace.id)));
  console.info(`[baserow sync] ${purpose} switched ${enabled ? "on" : "off"} by ${actor ?? "unknown"} (org ${org})`);

  const result: SyncSwitchResult = { purpose, enabled, queued: 0, webhooks: [] };
  if (enabled) {
    for (const table of tables) {
      if (table.direction === "pull") continue;
      const rows = await allEntityVersions(purpose, table.key);
      for (let i = 0; i < rows.length; i += 1000) {
        const chunk = rows.slice(i, i + 1000);
        await db.execute(sql`select baserow_enqueue(${org}::uuid, ${table.key}, ${purpose}, x.id, x.version, 'upsert')
          from jsonb_to_recordset(${JSON.stringify(chunk.map((r) => ({ id: r.id, version: Number(r.version) })))}::jsonb) as x(id text, version bigint)`);
      }
      result.queued += rows.length;
    }
  }

  let client: Awaited<ReturnType<typeof baserowClientFor>> | null = null;
  try { client = await baserowClientFor(workspace.connectionId, { fetch: options.fetch }); } catch (error) {
    result.webhooks.push({ table: "—", ok: false, note: safeMessage(error) });
  }
  for (const table of tables) {
    if (!client) continue;
    const outcome = await replaceTableWebhook(client, table, enabled);
    if (outcome) result.webhooks.push(outcome);
  }
  return result;
}

type BaserowClientLike = Awaited<ReturnType<typeof baserowClientFor>>;

/**
 * Removes the table's webhook and, when `register` and the table takes
 * changes from Baserow, makes a new one (best effort). Null: nothing to do.
 * Also used when a table is recreated (Phase 11): the old webhook went with it.
 */
export async function replaceTableWebhook(client: BaserowClientLike, table: typeof baserowTables.$inferSelect, register: boolean): Promise<{ table: string; ok: boolean; note?: string } | null> {
  const inbound = table.direction !== "push";
  if (!inbound && !table.webhookId) return null;
  try {
    if (table.webhookId) {
      await client.deleteWebhook(table.webhookId).catch(() => undefined);
      await db.update(baserowTables).set({ webhookId: null, webhookSecret: null, updatedAt: new Date() })
        .where(and(inOrg(baserowTables), eq(baserowTables.id, table.id)));
    }
    if (!register || !inbound) return { table: table.name, ok: true, note: "removed" };
    if (client.authKind !== "password") return { table: table.name, ok: false, note: "Webhooks need a connection signed in with email and password; changes arrive with the reconciler." };
    const target = webhookUrl(table.id);
    if ("unavailable" in target) return { table: table.name, ok: false, note: target.unavailable };
    const secret = newWebhookSecret();
    const created = await client.createWebhook(table.baserowTableId!, {
      url: target.url, name: `AgentSDR sync: ${table.name}`, headers: { [BASEROW_WEBHOOK_HEADER]: secret.plain }, events: WEBHOOK_EVENTS,
    });
    await db.update(baserowTables).set({ webhookId: created.id, webhookSecret: secret.stored, updatedAt: new Date() })
      .where(and(inOrg(baserowTables), eq(baserowTables.id, table.id)));
    return { table: table.name, ok: true };
  } catch (error) {
    return { table: table.name, ok: false, note: safeMessage(error) };
  }
}

/**
 * The workspace's Baserow row limit (plan §7): null = unknown, nothing is
 * refused. Raising or clearing it puts the creates it held back (`row_limit`)
 * back in the queue.
 */
export async function setBaserowRowLimit(purpose: string, rowLimit: number | null, actor: string | null): Promise<{ purpose: string; rowLimit: number | null; rowsUsed: number | null; requeued: number }> {
  if (rowLimit !== null && (!Number.isInteger(rowLimit) || rowLimit < 1 || rowLimit > 100_000_000)) throw new SyncAdminError("The row limit must be a whole number above 0, or empty.");
  const workspace = await workspaceFor(purpose);
  await db.update(baserowWorkspaces).set({ rowLimit, updatedAt: new Date() })
    .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, workspace.id)));
  const tableIds = (await db.select({ id: baserowTables.id }).from(baserowTables)
    .where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspace.id)))).map((t) => t.id);
  const requeued = tableIds.length ? await db.update(baserowSyncOutbox)
    .set({ status: "pending", errorCode: null, error: null, nextAttemptAt: new Date(), updatedAt: new Date() })
    .where(and(inOrg(baserowSyncOutbox), inArray(baserowSyncOutbox.tableId, tableIds), eq(baserowSyncOutbox.status, "blocked"), eq(baserowSyncOutbox.errorCode, "row_limit")))
    .returning({ id: baserowSyncOutbox.id }) : [];
  console.info(`[baserow sync] ${purpose} row limit set to ${rowLimit ?? "unknown"} by ${actor ?? "unknown"}; ${requeued.length} create(s) requeued`);
  return { purpose, rowLimit, rowsUsed: workspace.rowsUsed, requeued: requeued.length };
}

/* ---------------------------------------------------------------- health */

export type SyncHealth = {
  workspaces: {
    purpose: string; name: string; enabled: boolean; enabledAt: string | null; enabledBy: string | null;
    /** The connection's quota group: "closed" is normal; open or half_open means Baserow is being given a rest. */
    circuit: { state: string; until: string | null };
    tables: {
      id: string; name: string; key: string; direction: string; linked: boolean; webhook: boolean; rows: number; counts: Partial<Record<BaserowOutboxStatus, number>>; lastSyncedAt: string | null;
      reconcile: { at: string | null; fullAt: string | null; drift: number; error: string | null };
    }[];
  }[];
  problems: { id: string; table: string; entityId: string; status: BaserowOutboxStatus; attempts: number; errorCode: string | null; error: string | null; updatedAt: string }[];
  conflicts: { id: string; table: string; entityId: string | null; baserowRowId: number | null; field: string | null; kind: string; rule: string; agentsdrValue: unknown; baserowValue: unknown; detail: string | null; createdAt: string }[];
  inbox: { waiting: number; failed: number };
};

export async function baserowSyncHealth(): Promise<SyncHealth> {
  const workspaces = await db.select().from(baserowWorkspaces)
    .where(and(inOrg(baserowWorkspaces), inArray(baserowWorkspaces.purpose, [...SYNCABLE])));
  const tables = workspaces.length ? await db.select().from(baserowTables)
    .where(and(inOrg(baserowTables), inArray(baserowTables.workspaceId, workspaces.map((w) => w.id)))) : [];
  const counts = await db.select({ tableId: baserowSyncOutbox.tableId, status: baserowSyncOutbox.status, n: sql<number>`count(*)::int` })
    .from(baserowSyncOutbox).where(inOrg(baserowSyncOutbox)).groupBy(baserowSyncOutbox.tableId, baserowSyncOutbox.status);
  const mapped = await db.select({ tableId: baserowRowMap.tableId, n: sql<number>`count(*)::int` })
    .from(baserowRowMap).where(inOrg(baserowRowMap)).groupBy(baserowRowMap.tableId);
  const names = new Map(tables.map((t) => [t.id, t.name]));
  const cursors = await db.select().from(baserowReconcileCursors).where(inOrg(baserowReconcileCursors));
  const groups = workspaces.length ? await db.select({ connectionId: baserowConnections.id, state: baserowQuotaGroups.circuitState, until: baserowQuotaGroups.cooldownUntil })
    .from(baserowConnections).innerJoin(baserowQuotaGroups, and(eq(baserowQuotaGroups.organizationId, baserowConnections.organizationId), eq(baserowQuotaGroups.id, baserowConnections.quotaGroupId)))
    .where(and(inOrg(baserowConnections), inArray(baserowConnections.id, workspaces.map((w) => w.connectionId)))) : [];
  const problems = await db.select().from(baserowSyncOutbox)
    .where(and(inOrg(baserowSyncOutbox), inArray(baserowSyncOutbox.status, PROBLEM), notInArray(baserowSyncOutbox.status, ["retry_wait"])))
    .orderBy(desc(baserowSyncOutbox.updatedAt)).limit(100);
  const conflicts = await db.select().from(baserowSyncConflicts)
    .where(and(inOrg(baserowSyncConflicts), eq(baserowSyncConflicts.status, "open")))
    .orderBy(desc(baserowSyncConflicts.createdAt)).limit(100);
  const [inbox] = await db.select({
    waiting: sql<number>`count(*) filter (where not ${inboundEvents.processed} and ${inboundEvents.attempts} < 8)::int`,
    failed: sql<number>`count(*) filter (where not ${inboundEvents.processed} and ${inboundEvents.attempts} >= 8)::int`,
  }).from(inboundEvents).where(and(inOrg(inboundEvents), eq(inboundEvents.source, "baserow")));
  return {
    workspaces: workspaces.map((w) => ({
      purpose: w.purpose, name: w.name, enabled: w.syncEnabled, enabledAt: w.syncEnabledAt?.toISOString() ?? null, enabledBy: w.syncEnabledBy,
      circuit: (() => { const g = groups.find((x) => x.connectionId === w.connectionId); return { state: g?.state ?? "closed", until: g?.until?.toISOString() ?? null }; })(),
      tables: tables.filter((t) => t.workspaceId === w.id && adapterFor(w.purpose, t.key)).map((t) => ({
        id: t.id, name: t.name, key: t.key, direction: t.direction, linked: Boolean(t.baserowTableId), webhook: Boolean(t.webhookId),
        rows: mapped.find((m) => m.tableId === t.id)?.n ?? 0,
        counts: Object.fromEntries(counts.filter((c) => c.tableId === t.id).map((c) => [c.status, c.n])),
        lastSyncedAt: t.lastSyncedAt?.toISOString() ?? null,
        reconcile: (() => {
          const c = cursors.find((x) => x.tableId === t.id);
          return { at: t.lastReconciledAt?.toISOString() ?? null, fullAt: c?.lastFullAt?.toISOString() ?? null, drift: c?.driftFound ?? 0, error: c?.lastError ?? null };
        })(),
      })),
    })),
    problems: problems.map((p) => ({ id: p.id, table: names.get(p.tableId) ?? "?", entityId: p.entityId, status: p.status, attempts: p.attempts, errorCode: p.errorCode, error: p.error, updatedAt: p.updatedAt.toISOString() })),
    conflicts: conflicts.map((c) => ({ id: c.id, table: names.get(c.tableId) ?? "?", entityId: c.entityId, baserowRowId: c.baserowRowId, field: c.field, kind: c.kind, rule: c.rule, agentsdrValue: c.agentsdrValue, baserowValue: c.baserowValue, detail: c.detail, createdAt: c.createdAt.toISOString() })),
    inbox: { waiting: inbox?.waiting ?? 0, failed: inbox?.failed ?? 0 },
  };
}

/* --------------------------------------------------------------- answers */

/** Try a stuck row again (blocked, dead letter, manual review, uncertain). */
export async function retryOutboxRow(id: string): Promise<{ ok: true }> {
  requireId(id);
  const [row] = await db.update(baserowSyncOutbox).set({
    status: sql`case when ${baserowSyncOutbox.status} = 'uncertain' then 'uncertain' else 'pending' end`,
    attempts: 0, nextAttemptAt: sql`now()`, errorCode: null, error: null, updatedAt: new Date(),
  }).where(and(inOrg(baserowSyncOutbox), eq(baserowSyncOutbox.id, id), inArray(baserowSyncOutbox.status, PROBLEM)))
    .returning({ id: baserowSyncOutbox.id, tableId: baserowSyncOutbox.tableId, entityId: baserowSyncOutbox.entityId });
  if (!row) throw new SyncAdminError("Nothing to retry.", 404);
  // A tombstoned row (deleted in Baserow, kept in AgentSDR) is recreated by retrying it.
  await db.update(baserowRowMap).set({ tombstonedAt: null, baserowRowId: null, updatedAt: new Date() })
    .where(and(inOrg(baserowRowMap), eq(baserowRowMap.tableId, row.tableId), eq(baserowRowMap.entityId, row.entityId), sql`${baserowRowMap.tombstonedAt} is not null`));
  return { ok: true };
}

export type ConflictAnswer = "dismiss" | "keep_agentsdr" | "recreate";

/**
 * dismiss: leave both sides as they are. keep_agentsdr: write AgentSDR's
 * value back over Baserow's (a repair push). recreate: for a row deleted in
 * Baserow, put it back.
 */
export async function resolveConflict(id: string, answer: ConflictAnswer, actor: string | null): Promise<{ ok: true }> {
  requireId(id);
  if (!["dismiss", "keep_agentsdr", "recreate"].includes(answer)) throw new SyncAdminError("Unknown answer.");
  const [conflict] = await db.select().from(baserowSyncConflicts)
    .where(and(inOrg(baserowSyncConflicts), eq(baserowSyncConflicts.id, id), eq(baserowSyncConflicts.status, "open")));
  if (!conflict) throw new SyncAdminError("That conflict is already resolved.", 404);
  if (answer === "recreate" && conflict.kind !== "remote_delete") throw new SyncAdminError("Only a row deleted in Baserow can be put back.");
  if (answer !== "dismiss") {
    const entityId = conflict.entityId;
    if (!entityId) throw new SyncAdminError("This row has no AgentSDR record; it can only be dismissed.");
    if (answer === "recreate") {
      await db.update(baserowRowMap).set({ tombstonedAt: null, baserowRowId: null, updatedAt: new Date() })
        .where(and(inOrg(baserowRowMap), eq(baserowRowMap.tableId, conflict.tableId), eq(baserowRowMap.entityId, entityId)));
    }
    const [row] = await db.select({ table: baserowTables, purpose: baserowWorkspaces.purpose }).from(baserowTables)
      .innerJoin(baserowWorkspaces, and(eq(baserowWorkspaces.organizationId, baserowTables.organizationId), eq(baserowWorkspaces.id, baserowTables.workspaceId)))
      .where(and(inOrg(baserowTables), eq(baserowTables.id, conflict.tableId)));
    const adapter = row && adapterFor(row.purpose, row.table.key);
    if (!row || !adapter) throw new SyncAdminError("That table no longer syncs.", 409);
    await enqueueEntity({ table: row.table, adapter }, entityId, { repair: true, reopen: true });
  }
  await db.update(baserowSyncConflicts).set({ status: "resolved", resolution: answer, resolvedBy: actor, resolvedAt: new Date() })
    .where(and(inOrg(baserowSyncConflicts), eq(baserowSyncConflicts.id, id)));
  return { ok: true };
}

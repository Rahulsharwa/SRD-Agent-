import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import type { BaserowRow } from "@/lib/social/mapping";
import { inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { BLUEPRINTS, type BlueprintField, type BlueprintPurpose, type BlueprintTable } from "../blueprints";
import { BaserowError, BaserowLimitError, type BaserowClient, type BaserowFieldDetail, type FetchLike } from "../client";
import { channelRules } from "@/lib/channels/rules.server";
import { BaserowConnectionError, baserowClientFor } from "../connections.server";
import { safeMessage } from "@/lib/social/redact";
import {
  baserowFields, baserowRowMap, baserowSyncConflicts, baserowSyncOutbox, baserowTables, baserowWorkspaces,
  type BaserowConflictKind, type BaserowOutboxRow, type BaserowRowMapRow, type BaserowTableRow, type BaserowWorkspaceRow,
} from "../schema";
import { liveFieldProblem } from "../structure";
import { adapterFor, type Adapter, type LocalRecord } from "./adapters.server";
import { failureOutcome, isStaleWrite, reconcileOutcome, SYNC_LEASE_MS } from "./outboxRules";
import { limitedFetch, quotaGroupFor } from "./limiter.server";
import { syncLimits, type SyncLimits } from "./limits";
import {
  canonicalLocal, canonicalRemote, inboundDecision, outboundChanges, sameValue, syncedFields, valuesHash,
  type Canonical, type CanonicalValues,
} from "./values";

/**
 * The Baserow sync engine (plan §3.2, §4, §5).
 *
 * Out: triggers keep ONE outbox row per (registered table, entity). A worker
 * claims it with SKIP LOCKED (lease_version + 1), reads the Baserow row,
 * takes any change made there first (by field owner), writes only what still
 * differs plus `AgentSDR Version`, and acknowledges only while it still holds
 * the lease. A write whose answer is lost leaves the row `uncertain`; the
 * reconciler reads Baserow before anything else is written for that entity.
 *
 * In: Baserow webhooks land in crm_webhook_events (inbox.server.ts) and come
 * here row by row, through the §4 flowchart.
 *
 * Nothing runs for a workspace until its sync is switched on.
 */

const FIELD_CACHE_MS = 5 * 60_000;
const fieldCache = new Map<string, { at: number; fields: Map<string, BaserowFieldDetail> }>();

export type SyncOptions = { fetch?: FetchLike; now?: () => Date; worker?: string };

export type TableCtx = {
  table: BaserowTableRow;
  workspace: BaserowWorkspaceRow;
  blueprint: BlueprintTable;
  adapter: Adapter;
  /** Managed fields, then watched ones. */
  fields: BlueprintField[];
  managed: BlueprintField[];
  client: BaserowClient;
  baserowTableId: number;
  /** For each link field: the registry table it points at (same workspace). */
  linkTargets: Map<string, BaserowTableRow>;
  details: Map<string, BaserowFieldDetail>;
  /** The organization's timings (Sending rules) and its requests' quota group. */
  limits: SyncLimits;
};

/** The organization's sync timings (cached 30 s with the rest of its Sending rules). */
export async function currentSyncLimits(): Promise<SyncLimits> {
  return syncLimits(await channelRules("general"));
}

export class SyncSkip extends Error {}

/**
 * A required field of the table is missing or of another type in Baserow
 * (plan §10): nothing is read from or written to the table until Fix
 * automatically or a guided conversion repairs it. Work waits without
 * spending attempts; Fix puts it back in the queue at once.
 */
export class TablePaused extends Error {
  constructor(readonly table: string, readonly problems: { field: string; problem: string }[]) {
    super(`${table} is paused: ${problems.map((p) => `${p.field} (${p.problem})`).join(", ")}. Run Fix automatically or convert the field in Settings → Baserow.`);
  }
}
export const TABLE_PAUSED_RETRY_MS = 5 * 60_000;

/* --------------------------------------------------------------- context */

export async function tableContext(tableId: string, options: SyncOptions = {}): Promise<TableCtx> {
  const [row] = await db.select({ table: baserowTables, workspace: baserowWorkspaces }).from(baserowTables)
    .innerJoin(baserowWorkspaces, and(eq(baserowWorkspaces.organizationId, baserowTables.organizationId), eq(baserowWorkspaces.id, baserowTables.workspaceId)))
    .where(and(inOrg(baserowTables), eq(baserowTables.id, tableId)));
  if (!row) throw new SyncSkip("table not registered");
  const blueprint = BLUEPRINTS[row.workspace.purpose as BlueprintPurpose]?.tables.find((t) => t.key === row.table.key);
  const adapter = adapterFor(row.workspace.purpose, row.table.key);
  if (!blueprint || !adapter || !row.table.baserowTableId) throw new SyncSkip("table not synced");
  const byName = new Map(syncedFields(blueprint.fields).map((field) => [field.name, field]));
  const limits = await currentSyncLimits();
  const group = await quotaGroupFor(row.workspace.connectionId);
  const client = await baserowClientFor(row.workspace.connectionId, {
    fetch: group ? limitedFetch(group, limits, options.fetch) : options.fetch, timeoutMs: limits.httpTimeoutMs,
  });
  const details = await fieldDetails(client, row.table.baserowTableId, row.table.id);
  // The identity fields and every required field must be there and readable; others are left out until fixed.
  const wanted = [...new Set([...adapter.fields, ...(adapter.watch ?? []), "AgentSDR ID", "AgentSDR Version"])]
    .map((name) => byName.get(name)).filter((field): field is BlueprintField => Boolean(field));
  const problems = wanted.map((field) => ({ field, problem: liveFieldProblem(field, details.get(field.name)) })).filter((p) => p.problem !== null);
  if (problems.length) {
    // The sync reads fields by name: one renamed in Baserow is named so the person can rename it back.
    const known = new Map((await db.select({ key: baserowFields.key, id: baserowFields.baserowFieldId }).from(baserowFields)
      .where(and(inOrg(baserowFields), eq(baserowFields.tableId, row.table.id)))).map((f) => [f.key, f.id]));
    const byId = new Map([...details.values()].map((d) => [d.id, d.name]));
    for (const p of problems) {
      const renamed = byId.get(known.get(p.field.key) ?? -1);
      if (renamed && renamed !== p.field.name) p.problem = `renamed to "${renamed}" in Baserow; give it back its name`;
    }
  }
  const blocking = problems.filter((p) => p.field.required || p.field.system);
  if (blocking.length) throw new TablePaused(blueprint.name, blocking.map((p) => ({ field: p.field.name, problem: p.problem! })));
  const skip = new Set(problems.map((p) => p.field.name));
  const usable = (names: readonly string[]) => names.filter((name) => !skip.has(name)).map((name) => byName.get(name)).filter((field): field is BlueprintField => Boolean(field));
  const managed = usable(adapter.fields);
  const watched = usable(adapter.watch ?? []);
  const linkNames = managed.filter((field) => field.kind === "link").map((field) => field.link!.table);
  const siblings = linkNames.length ? await db.select().from(baserowTables)
    .where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, row.workspace.id))) : [];
  const linkTargets = new Map<string, BaserowTableRow>();
  for (const field of managed) {
    if (field.kind !== "link") continue;
    const target = siblings.find((t) => t.name === field.link!.table);
    if (target) linkTargets.set(field.name, target);
  }
  return {
    table: row.table, workspace: row.workspace, blueprint, adapter, fields: [...managed, ...watched], managed, client,
    baserowTableId: row.table.baserowTableId, linkTargets, details, limits,
  };
}

/** Forget the cached Baserow fields (after a structure check, Fix or conversion changed them). */
export function forgetFieldDetails(registryId?: string) {
  if (registryId) fieldCache.delete(registryId); else fieldCache.clear();
}

async function fieldDetails(client: BaserowClient, baserowTableId: number, registryId: string) {
  const hit = fieldCache.get(registryId);
  if (hit && Date.now() - hit.at < FIELD_CACHE_MS) return hit.fields;
  const fields = new Map((await client.fields(baserowTableId)).map((field) => [field.name, field]));
  fieldCache.set(registryId, { at: Date.now(), fields });
  return fields;
}

/* ------------------------------------------------------------ row values */

async function mapsFor(tableId: string, where: { entityIds?: string[]; rowIds?: number[] }): Promise<BaserowRowMapRow[]> {
  if (where.entityIds && !where.entityIds.length) return [];
  if (where.rowIds && !where.rowIds.length) return [];
  return db.select().from(baserowRowMap).where(and(inOrg(baserowRowMap), eq(baserowRowMap.tableId, tableId),
    where.entityIds ? inArray(baserowRowMap.entityId, where.entityIds) : undefined,
    where.rowIds ? inArray(baserowRowMap.baserowRowId, where.rowIds) : undefined));
}

async function mapForEntity(tableId: string, entityId: string) {
  return (await mapsFor(tableId, { entityIds: [entityId] }))[0] ?? null;
}

async function mapForRow(tableId: string, rowId: number) {
  return (await mapsFor(tableId, { rowIds: [rowId] }))[0] ?? null;
}

/** Baserow's row, in canonical form (links resolved through the row map). */
async function remoteValues(ctx: TableCtx, row: BaserowRow): Promise<CanonicalValues> {
  const linkRows = new Map<string, Map<number, string>>();
  for (const field of ctx.fields) {
    if (field.kind !== "link") continue;
    const target = ctx.linkTargets.get(field.name);
    const ids = Array.isArray(row[field.name]) ? (row[field.name] as { id?: unknown }[]).map((item) => Number(item?.id)).filter(Number.isInteger) : [];
    const maps = target ? await mapsFor(target.id, { rowIds: ids }) : [];
    linkRows.set(field.name, new Map(maps.map((m) => [m.baserowRowId as number, m.entityId])));
  }
  const out: CanonicalValues = {};
  for (const field of ctx.fields) out[field.name] = canonicalRemote(field, row[field.name], (id) => linkRows.get(field.name)?.get(id) ?? null);
  return out;
}

function localValues(ctx: TableCtx, record: LocalRecord): Record<string, Canonical | undefined> {
  const out: Record<string, Canonical | undefined> = {};
  for (const field of ctx.managed) out[field.name] = canonicalLocal(field, record.values[field.name]);
  return out;
}

const remoteId = (row: BaserowRow) => (typeof row["AgentSDR ID"] === "string" && row["AgentSDR ID"].trim() ? row["AgentSDR ID"].trim() : null);
const remoteVersion = (row: BaserowRow) => {
  const n = Number(row["AgentSDR Version"]);
  return row["AgentSDR Version"] === null || row["AgentSDR Version"] === undefined || row["AgentSDR Version"] === "" || !Number.isFinite(n) ? null : n;
};
export const remoteModified = (row: BaserowRow) => {
  const at = row["Updated At"] ? new Date(String(row["Updated At"])) : null;
  return at && !Number.isNaN(at.getTime()) ? at : null;
};

/** Canonical values → Baserow's request body. Unknown select options and unmapped links are left out (`pending` reports them). */
async function toBaserow(ctx: TableCtx, values: Record<string, Canonical>): Promise<{ body: Record<string, unknown>; pendingLinks: boolean; skipped: string[] }> {
  const body: Record<string, unknown> = {};
  const skipped: string[] = [];
  let pendingLinks = false;
  for (const [name, value] of Object.entries(values)) {
    const field = ctx.managed.find((f) => f.name === name);
    if (!field) continue;
    const detail = ctx.details.get(name);
    if (!detail) { skipped.push(name); continue; }
    if (field.kind === "single_select") {
      if (value === null) { body[name] = null; continue; }
      const option = detail.select_options?.find((o) => o.value === value);
      if (option) body[name] = option.id; else skipped.push(name);
    } else if (field.kind === "multiple_select") {
      const ids = (Array.isArray(value) ? value : []).map((v) => detail.select_options?.find((o) => o.value === v)?.id);
      if (ids.some((id) => id === undefined)) skipped.push(name); else body[name] = ids;
    } else if (field.kind === "link") {
      const target = ctx.linkTargets.get(name);
      const entities = (Array.isArray(value) ? value : []).filter((id) => !id.startsWith("row:"));
      const maps = target ? await mapsFor(target.id, { entityIds: entities }) : [];
      const rows = maps.filter((m) => m.baserowRowId && !m.tombstonedAt).map((m) => m.baserowRowId as number);
      if (rows.length < entities.length) { pendingLinks = true; skipped.push(name); continue; }
      body[name] = rows;
    } else {
      body[name] = value;
    }
  }
  return { body, pendingLinks, skipped };
}

/* -------------------------------------------------------------- outbox */

type Claimed = BaserowOutboxRow & { organizationId: string };

/** Leases that ran out: a request may have been in flight → uncertain; else back to pending (plan §3.2 step 5). */
export async function expireLeases(): Promise<number> {
  const rows = await db.execute(sql`
    update baserow_sync_outbox set
      status = case when request_started_at is not null then 'uncertain' else 'pending' end,
      lease_version = lease_version + 1, lease_until = null, next_attempt_at = now(), updated_at = now()
    where status in ('processing', 'reconciling') and lease_until < now()
    returning id`);
  return rows.length;
}

async function claim(statuses: ("pending" | "retry_wait" | "uncertain")[], next: "processing" | "reconciling", limit: number): Promise<Claimed[]> {
  return db.execute<Claimed>(sql`
    update baserow_sync_outbox o set
      status = ${next}, claimed_version = o.desired_version, lease_version = o.lease_version + 1,
      lease_until = now() + ${`${SYNC_LEASE_MS} milliseconds`}::interval, request_started_at = null, attempts = o.attempts + 1, updated_at = now()
    where o.id in (
      select x.id from baserow_sync_outbox x
        join baserow_tables t on t.organization_id = x.organization_id and t.id = x.table_id
        join baserow_workspaces w on w.organization_id = t.organization_id and w.id = t.workspace_id
        join baserow_connections c on c.organization_id = w.organization_id and c.id = w.connection_id
        join baserow_quota_groups g on g.organization_id = c.organization_id and g.id = c.quota_group_id
      where x.status in (${sql.join(statuses.map((s) => sql`${s}`), sql`, `)}) and x.next_attempt_at <= now() and w.sync_enabled
        -- A paused quota group (open circuit, Retry-After) is not claimed: no attempt is spent waiting.
        and (g.cooldown_until is null or g.cooldown_until <= now())
      order by x.next_attempt_at, x.id
      limit ${limit}
      for update of x skip locked
    )
    returning o.organization_id as "organizationId", o.id, o.table_id as "tableId", o.entity_id as "entityId", o.operation,
      o.desired_version as "desiredVersion", o.claimed_version as "claimedVersion", o.completed_version as "completedVersion",
      o.lease_version as "leaseVersion", o.lease_until as "leaseUntil", o.request_started_at as "requestStartedAt", o.status,
      o.attempts, o.next_attempt_at as "nextAttemptAt", o.repair, o.error_code as "errorCode", o.error, o.created_at as "createdAt", o.updated_at as "updatedAt"`);
}

const mine = (job: Claimed) => and(eq(baserowSyncOutbox.id, job.id), eq(baserowSyncOutbox.leaseVersion, Number(job.leaseVersion)));

/** Renew the lease before each request; false if it was lost (stop: another worker owns the entity now). */
async function renew(job: Claimed, requestStarted: boolean, leaseMs = SYNC_LEASE_MS): Promise<boolean> {
  const rows = await db.update(baserowSyncOutbox).set({
    leaseUntil: sql`now() + ${`${leaseMs} milliseconds`}::interval`,
    ...(requestStarted ? { requestStartedAt: new Date() } : {}),
  }).where(mine(job)).returning({ id: baserowSyncOutbox.id });
  return rows.length > 0;
}

/** Done: completed = claimed, fenced on the lease; a newer desired version goes round again. */
async function acknowledge(job: Claimed, extra: { retryInMs?: number; note?: string } = {}) {
  const claimed = Number(job.claimedVersion ?? job.desiredVersion);
  await db.update(baserowSyncOutbox).set({
    completedVersion: claimed,
    status: sql`case when desired_version > ${claimed} or ${extra.retryInMs ?? 0} > 0 then 'pending' else 'synced' end`,
    nextAttemptAt: sql`now() + ${`${extra.retryInMs ?? 0} milliseconds`}::interval`,
    attempts: sql`case when desired_version > ${claimed} then 0 else attempts end`,
    leaseUntil: null, requestStartedAt: null, repair: false, errorCode: null, error: extra.note ?? null, updatedAt: new Date(),
  }).where(mine(job));
}

async function release(job: Claimed, status: BaserowOutboxRow["status"], code: string, message: string, retryInMs = 0, options: { refundAttempt?: boolean } = {}) {
  await db.update(baserowSyncOutbox).set({
    ...(options.refundAttempt ? { attempts: sql`greatest(0, ${baserowSyncOutbox.attempts} - 1)` } : {}),
    status, errorCode: code, error: message.slice(0, 500), leaseUntil: null, requestStartedAt: null, updatedAt: new Date(),
    nextAttemptAt: sql`now() + ${`${retryInMs} milliseconds`}::interval`,
  }).where(mine(job));
}

/**
 * Plan §7, row limit: a create takes one of the workspace's rows first, and is
 * refused (blocked, `row_limit`) once a known limit is reached; updates never
 * count. The structure check resets `rows_used` to Baserow's own count.
 */
async function reserveRow(ctx: TableCtx): Promise<boolean> {
  const taken = await db.update(baserowWorkspaces).set({ rowsUsed: sql`coalesce(${baserowWorkspaces.rowsUsed}, 0) + 1` })
    .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, ctx.workspace.id),
      sql`(${baserowWorkspaces.rowLimit} is null or coalesce(${baserowWorkspaces.rowsUsed}, 0) < ${baserowWorkspaces.rowLimit})`))
    .returning({ id: baserowWorkspaces.id });
  return taken.length > 0;
}

async function releaseRow(ctx: TableCtx) {
  await db.update(baserowWorkspaces).set({ rowsUsed: sql`greatest(0, coalesce(${baserowWorkspaces.rowsUsed}, 0) - 1)` })
    .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, ctx.workspace.id)));
}

async function saveMap(ctx: TableCtx, entityId: string, patch: Partial<typeof baserowRowMap.$inferInsert>) {
  const values = { ...patch, updatedAt: new Date() };
  await db.insert(baserowRowMap).values({ organizationId: ctx.table.organizationId, tableId: ctx.table.id, entityId, ...values })
    .onConflictDoUpdate({ target: [baserowRowMap.organizationId, baserowRowMap.tableId, baserowRowMap.entityId], set: values });
}

async function conflict(ctx: TableCtx, input: {
  kind: BaserowConflictKind; rule: "owner_agentsdr" | "owner_baserow" | "later_wins" | "needs_person"; entityId?: string | null; rowId?: number | null;
  field?: string | null; base?: unknown; local?: unknown; remote?: unknown; detail?: string;
}) {
  // The reconciler sees an unresolved row again on every pass: one open conflict per (row or entity, field, kind).
  const [open] = await db.select({ id: baserowSyncConflicts.id }).from(baserowSyncConflicts).where(and(
    eq(baserowSyncConflicts.organizationId, ctx.table.organizationId), eq(baserowSyncConflicts.tableId, ctx.table.id),
    eq(baserowSyncConflicts.status, "open"), eq(baserowSyncConflicts.kind, input.kind),
    input.rowId != null ? eq(baserowSyncConflicts.baserowRowId, input.rowId) : sql`${baserowSyncConflicts.baserowRowId} is null`,
    input.entityId ? eq(baserowSyncConflicts.entityId, input.entityId) : sql`${baserowSyncConflicts.entityId} is null`,
    input.field ? eq(baserowSyncConflicts.field, input.field) : sql`${baserowSyncConflicts.field} is null`)).limit(1);
  if (open) {
    await db.update(baserowSyncConflicts).set({ agentsdrValue: input.local ?? null, baserowValue: input.remote ?? null, detail: input.detail ?? null })
      .where(eq(baserowSyncConflicts.id, open.id));
    return;
  }
  await db.insert(baserowSyncConflicts).values({
    organizationId: ctx.table.organizationId, tableId: ctx.table.id, entityId: input.entityId ?? null, baserowRowId: input.rowId ?? null,
    field: input.field ?? null, kind: input.kind, rule: input.rule, detail: input.detail ?? null,
    baseValue: input.base ?? null, agentsdrValue: input.local ?? null, baserowValue: input.remote ?? null,
  });
}

/** Queue the entity again from its current version (a restore or a repair). */
/** `reopen`: a person's decision (Sync health) also takes the row out of manual review, conflict or blocked. */
export async function enqueueEntity(ctx: Pick<TableCtx, "table" | "adapter">, entityId: string, options: { repair?: boolean; reopen?: boolean } = {}) {
  const restartable = options.reopen ? sql`('synced', 'dead_letter', 'retry_wait', 'manual_review', 'conflict', 'blocked')` : sql`('synced', 'dead_letter', 'retry_wait')`;
  const record = (await ctx.adapter.load([entityId])).get(entityId);
  const version = record?.version ?? 0;
  await db.insert(baserowSyncOutbox).values({
    organizationId: ctx.table.organizationId, tableId: ctx.table.id, entityId, operation: record ? "upsert" : "delete",
    desiredVersion: version, status: "pending", repair: options.repair ?? false,
  }).onConflictDoUpdate({
    target: [baserowSyncOutbox.organizationId, baserowSyncOutbox.tableId, baserowSyncOutbox.entityId],
    set: {
      desiredVersion: sql`greatest(${baserowSyncOutbox.desiredVersion}, ${version})`,
      repair: options.repair ? true : sql`${baserowSyncOutbox.repair}`,
      status: sql`case when ${baserowSyncOutbox.status} in ${restartable} then 'pending' else ${baserowSyncOutbox.status} end`,
      nextAttemptAt: sql`case when ${baserowSyncOutbox.status} in ${restartable} then now() else ${baserowSyncOutbox.nextAttemptAt} end`,
      attempts: options.reopen ? 0 : sql`${baserowSyncOutbox.attempts}`,
      updatedAt: new Date(),
    },
  });
}

/* ------------------------------------------------- inbound field changes */

/**
 * Takes the changes made in Baserow to one mapped row, by field owner (§5):
 * signals first (a Do Not Contact tick), then each field's three-way decision.
 * Returns true when AgentSDR keeps a value Baserow does not show, so a write
 * must follow.
 */
async function applyRemote(ctx: TableCtx, map: BaserowRowMapRow, row: BaserowRow, remote: CanonicalValues): Promise<boolean> {
  const base = map.lastSyncedValues as CanonicalValues;
  const modified = remoteModified(row);
  if (modified && map.remoteModifiedAt && modified < map.remoteModifiedAt) return false; // an older event than one already taken
  const changed = ctx.fields.some((field) => !sameValue(remote[field.name], base[field.name]));
  if (!changed) {
    await saveMap(ctx, map.entityId, { remoteModifiedAt: modified ?? map.remoteModifiedAt });
    return false;
  }
  if (!ctx.adapter.apply) {
    // Push-only table: what the customer changed is put back.
    await saveMap(ctx, map.entityId, { lastSyncedValues: remote, remoteModifiedAt: modified });
    return true;
  }
  await ctx.adapter.signals?.(map.entityId, base, remote);
  const record = (await ctx.adapter.load([map.entityId])).get(map.entityId);
  if (!record) return false;
  const local = localValues(ctx, record);
  const remoteIsLater = Boolean(modified && (!record.updatedAt || modified > record.updatedAt));
  const changes: Record<string, Canonical> = {};
  let restore = false;
  for (const field of ctx.managed) {
    const decision = inboundDecision({ name: field.name, owner: field.owner, base: base[field.name], local: local[field.name], remote: remote[field.name] }, remoteIsLater);
    if (decision.action === "apply") {
      changes[field.name] = decision.value;
      if (decision.rule === "later_wins") {
        await conflict(ctx, { kind: "field", rule: "later_wins", entityId: map.entityId, rowId: map.baserowRowId, field: field.name,
          base: base[field.name] ?? null, local: local[field.name] ?? null, remote: remote[field.name], detail: "Changed on both sides; Baserow's later change was kept" });
      }
    } else if (decision.action === "keep" && decision.rule !== "not_managed") {
      restore = true;
      if (decision.rule === "later_wins") {
        await conflict(ctx, { kind: "field", rule: "later_wins", entityId: map.entityId, rowId: map.baserowRowId, field: field.name,
          base: base[field.name] ?? null, local: local[field.name] ?? null, remote: remote[field.name], detail: "Changed on both sides; AgentSDR's later change was kept" });
      }
    }
  }
  if (Object.keys(changes).length) {
    const result = await ctx.adapter.apply(map.entityId, changes);
    for (const rejected of result.rejected) {
      restore = true;
      await conflict(ctx, { kind: rejected.kind, rule: "needs_person", entityId: map.entityId, rowId: map.baserowRowId, field: rejected.field,
        base: base[rejected.field] ?? null, local: local[rejected.field] ?? null, remote: remote[rejected.field], detail: rejected.reason });
    }
  }
  // The base is now what Baserow holds; anything AgentSDR keeps differently is written by the next push.
  await saveMap(ctx, map.entityId, { lastSyncedValues: remote, lastSyncedHash: valuesHash(remote), remoteModifiedAt: modified });
  return restore;
}

/* --------------------------------------------------------- push one row */

async function pushOne(job: Claimed, options: SyncOptions): Promise<void> {
  const ctx = await tableContext(job.tableId, options);
  const claimed = Number(job.claimedVersion ?? job.desiredVersion);
  let map = await mapForEntity(ctx.table.id, job.entityId);
  if (map?.tombstonedAt) return release(job, "manual_review", "remote_deleted", "The row was deleted in Baserow; waiting for a person (Sync health).");
  const record = job.operation === "delete" ? undefined : (await ctx.adapter.load([job.entityId])).get(job.entityId);

  // Deleted in AgentSDR.
  if (!record) {
    if (map?.baserowRowId) {
      if (!await renew(job, true, ctx.limits.leaseMs)) return;
      if (ctx.adapter.onLocalDelete === "delete_row") {
        await ctx.client.deleteRow(ctx.baserowTableId, map.baserowRowId).catch((error) => {
          if (!(error instanceof BaserowError && error.status === 404)) throw error;
        });
        await saveMap(ctx, job.entityId, { tombstonedAt: new Date(), lastSyncedVersion: claimed });
      } else {
        const { body } = await toBaserow(ctx, ctx.adapter.onLocalDelete.patch);
        await ctx.client.patchRow(ctx.baserowTableId, map.baserowRowId, { ...body, "AgentSDR Version": claimed });
        await saveMap(ctx, job.entityId, { lastSyncedVersion: claimed, lastSyncedValues: { ...(map.lastSyncedValues as CanonicalValues), ...ctx.adapter.onLocalDelete.patch } });
      }
    }
    return acknowledge(job);
  }

  // Read what Baserow holds now.
  let row: BaserowRow | null = null;
  if (map?.baserowRowId) {
    if (!await renew(job, false, ctx.limits.leaseMs)) return;
    try {
      row = await ctx.client.row(ctx.baserowTableId, map.baserowRowId);
    } catch (error) {
      if (!(error instanceof BaserowError && error.status === 404)) throw error;
      await remoteDeleted(ctx, map);
      return ctx.adapter.onRemoteDelete === "recreate" ? pushOne(job, options) : release(job, "manual_review", "remote_deleted", "The row was deleted in Baserow; waiting for a person (Sync health).");
    }
  } else {
    // A create whose answer was lost may already exist: find it by AgentSDR ID first.
    if (!await renew(job, false, ctx.limits.leaseMs)) return;
    const found = await ctx.client.findRows(ctx.baserowTableId, "AgentSDR ID", job.entityId);
    if (found[0]) {
      row = found[0];
      await saveMap(ctx, job.entityId, { baserowRowId: row.id, lastSyncedValues: {}, lastSyncedVersion: remoteVersion(row) ?? 0 });
      map = await mapForEntity(ctx.table.id, job.entityId);
    }
  }

  // Create.
  if (!row) {
    const local = localValues(ctx, record);
    const values = outboundChanges(ctx.managed, local, null);
    const { body, pendingLinks } = await toBaserow(ctx, values);
    if (!await reserveRow(ctx)) {
      return release(job, "blocked", "row_limit", "The workspace has reached its Baserow row limit; new rows wait (existing rows still update). Raise the limit in Settings → Baserow.");
    }
    if (!await renew(job, true, ctx.limits.leaseMs)) { await releaseRow(ctx); return; }
    let created: BaserowRow;
    try {
      created = await ctx.client.createRow(ctx.baserowTableId, { ...body, "AgentSDR ID": job.entityId, "AgentSDR Version": claimed });
    } catch (error) {
      await releaseRow(ctx);
      throw error;
    }
    await saveMap(ctx, job.entityId, {
      baserowRowId: created.id, localVersion: record.version, lastSyncedVersion: claimed, lastSyncedValues: await remoteValues(ctx, created),
      lastSyncedAt: new Date(), remoteModifiedAt: remoteModified(created), tombstonedAt: null,
    });
    return acknowledge(job, pendingLinks ? { retryInMs: 30_000, note: "A linked row is not in Baserow yet; linking it on the next pass" } : {});
  }

  // Update: identity, stale writes, then Baserow's own changes first.
  const id = remoteId(row);
  const version = remoteVersion(row);
  const stale = isStaleWrite(version, map!.lastSyncedVersion);
  if (id && id !== job.entityId) {
    await conflict(ctx, { kind: "identity", rule: "owner_agentsdr", entityId: job.entityId, rowId: row.id, field: "AgentSDR ID", local: job.entityId, remote: id,
      detail: "The row's AgentSDR ID was changed in Baserow; it was put back" });
  }
  let remote = await remoteValues(ctx, row);
  let current = record;
  const awaitingId = id === null && Number(map!.lastSyncedVersion) === 0;
  if (!stale && (id === job.entityId || awaitingId)) {
    await applyRemote(ctx, map!, row, remote);
    current = (await ctx.adapter.load([job.entityId])).get(job.entityId) ?? record;
    map = await mapForEntity(ctx.table.id, job.entityId);
  }
  const local = localValues(ctx, current);
  const changes = outboundChanges(ctx.managed, local, remote, job.repair || stale);
  const needsWrite = Object.keys(changes).length > 0 || id !== job.entityId || stale || job.repair;
  if (!needsWrite) {
    await saveMap(ctx, job.entityId, { localVersion: current.version, lastSyncedValues: remote, lastSyncedAt: new Date(), remoteModifiedAt: remoteModified(row) });
    return acknowledge(job);
  }
  const { body, pendingLinks } = await toBaserow(ctx, changes);
  if (!await renew(job, true, ctx.limits.leaseMs)) return;
  const patched = await ctx.client.patchRow(ctx.baserowTableId, row.id, { ...body, "AgentSDR ID": job.entityId, "AgentSDR Version": claimed });
  remote = await remoteValues(ctx, patched);
  await saveMap(ctx, job.entityId, {
    localVersion: current.version, lastSyncedVersion: claimed, lastSyncedValues: remote, lastSyncedHash: valuesHash(remote),
    lastSyncedAt: new Date(), remoteModifiedAt: remoteModified(patched),
  });
  return acknowledge(job, pendingLinks ? { retryInMs: 30_000, note: "A linked row is not in Baserow yet; linking it on the next pass" } : {});
}

/** The row is gone from Baserow: recreate it, or hold it for a person (§4). */
async function remoteDeleted(ctx: TableCtx, map: BaserowRowMapRow) {
  if (ctx.adapter.onRemoteDelete === "recreate") {
    await saveMap(ctx, map.entityId, { baserowRowId: null, lastSyncedValues: {}, lastSyncedVersion: 0, tombstonedAt: null });
    return;
  }
  await saveMap(ctx, map.entityId, { tombstonedAt: new Date() });
  await conflict(ctx, { kind: "remote_delete", rule: "needs_person", entityId: map.entityId, rowId: map.baserowRowId,
    detail: `Deleted in Baserow. AgentSDR keeps the ${ctx.blueprint.name === "Leads" ? "lead" : "record"}; choose whether to put the row back.` });
  await db.update(baserowSyncOutbox).set({ status: "manual_review", errorCode: "remote_deleted", updatedAt: new Date() })
    .where(and(inOrg(baserowSyncOutbox), eq(baserowSyncOutbox.tableId, ctx.table.id), eq(baserowSyncOutbox.entityId, map.entityId),
      inArray(baserowSyncOutbox.status, ["pending", "retry_wait", "synced", "dead_letter"])));
}

/* --------------------------------------------------- reconcile uncertain */

async function reconcileOne(job: Claimed, options: SyncOptions) {
  const ctx = await tableContext(job.tableId, options);
  const claimed = Number(job.claimedVersion ?? job.desiredVersion);
  const map = await mapForEntity(ctx.table.id, job.entityId);
  if (!await renew(job, false, ctx.limits.leaseMs)) return;
  let row: BaserowRow | null = null;
  if (map?.baserowRowId) {
    row = await ctx.client.row(ctx.baserowTableId, map.baserowRowId).catch((error) => {
      if (error instanceof BaserowError && error.status === 404) return null;
      throw error;
    });
  } else {
    row = (await ctx.client.findRows(ctx.baserowTableId, "AgentSDR ID", job.entityId))[0] ?? null;
  }
  if (job.operation === "delete") {
    if (!row && map) await saveMap(ctx, job.entityId, { tombstonedAt: new Date(), lastSyncedVersion: claimed });
    return row && ctx.adapter.onLocalDelete === "delete_row" ? release(job, "pending", "repair", "The delete did not land; deleting again") : acknowledge(job);
  }
  const outcome = reconcileOutcome(row ? remoteVersion(row) : null, claimed, Number(job.desiredVersion));
  if (row && outcome !== "conflict") {
    const values = await remoteValues(ctx, row);
    await saveMap(ctx, job.entityId, { baserowRowId: row.id, lastSyncedValues: values, remoteModifiedAt: remoteModified(row),
      ...(remoteVersion(row) === claimed ? { lastSyncedVersion: claimed, lastSyncedAt: new Date() } : {}) });
  }
  if (outcome === "synced") return acknowledge(job);
  if (outcome === "conflict") {
    await conflict(ctx, { kind: "remote_newer", rule: "needs_person", entityId: job.entityId, rowId: row?.id ?? null, field: "AgentSDR Version",
      local: Number(job.desiredVersion), remote: row ? remoteVersion(row) : null, detail: "Baserow shows a newer AgentSDR Version than AgentSDR knows" });
    return release(job, "conflict", "remote_newer", "Baserow shows a newer version than AgentSDR knows; waiting for a person.");
  }
  // Older or missing: write again from the current state.
  await db.update(baserowSyncOutbox).set({ status: "pending", repair: Boolean(row), leaseUntil: null, requestStartedAt: null, nextAttemptAt: sql`now()`, updatedAt: new Date() })
    .where(mine(job));
}

/* ----------------------------------------------------------------- tick */

export type SyncTickResult = { expired: number; reconciled: number; pushed: number; failed: number; deferred: number };

async function runJob(job: Claimed, fn: (job: Claimed, options: SyncOptions) => Promise<unknown>, options: SyncOptions, result: SyncTickResult) {
  await runInOrganization(job.organizationId, async () => {
    try {
      await fn(job, options);
    } catch (error) {
      // Refused by our own limits before anything was sent: not an attempt, and an uncertain row stays uncertain.
      if (error instanceof BaserowLimitError) {
        result.deferred += 1;
        return release(job, job.status === "reconciling" ? "uncertain" : "pending", error.reason, error.message, error.retryInMs, { refundAttempt: true });
      }
      // A paused table: wait, spending nothing (an uncertain row stays uncertain).
      if (error instanceof TablePaused) {
        result.deferred += 1;
        return release(job, job.status === "reconciling" ? "uncertain" : "retry_wait", "table_paused", error.message, TABLE_PAUSED_RETRY_MS, { refundAttempt: true });
      }
      result.failed += 1;
      if (error instanceof SyncSkip) return release(job, "blocked", "not_synced", error.message);
      // The workspace's connection is disconnected or unusable: wait for a person to fix it.
      if (error instanceof BaserowConnectionError) return release(job, "blocked", "connection", safeMessage(error.message));
      const status = error instanceof BaserowError ? error.status : null;
      const [current] = await db.select({ requestStartedAt: baserowSyncOutbox.requestStartedAt }).from(baserowSyncOutbox).where(mine(job));
      const limits = await currentSyncLimits();
      const outcome = failureOutcome(status, job.attempts, Boolean(current?.requestStartedAt), error instanceof BaserowError ? error.retryAfterSeconds : null, limits);
      const message = safeMessage(error instanceof Error ? error.message : "Sync failed");
      await release(job, outcome.status, outcome.code, message, outcome.retryInMs ?? 0);
      if (outcome.code === "not_found" || outcome.code === "permission") fieldCache.delete(job.tableId);
    }
  });
}

/** One pass: expired leases, uncertain rows (before any other write for them), then pending pushes. */
export async function runBaserowSyncTick(options: SyncOptions & { limit?: number } = {}): Promise<SyncTickResult> {
  const result: SyncTickResult = { expired: await expireLeases(), reconciled: 0, pushed: 0, failed: 0, deferred: 0 };
  for (const job of await claim(["uncertain"], "reconciling", 10)) {
    result.reconciled += 1;
    await runJob(job, reconcileOne, options, result);
  }
  for (const job of await claim(["pending", "retry_wait"], "processing", options.limit ?? 50)) {
    result.pushed += 1;
    await runJob(job, pushOne, options, result);
  }
  return result;
}

/* ------------------------------------------------------- inbound rows (§4) */

export type InboundOutcome = "applied" | "ignored" | "created" | "linked" | "flagged" | "restored";

export async function receiveRow(ctx: TableCtx, row: BaserowRow): Promise<InboundOutcome> {
  const map = await mapForRow(ctx.table.id, row.id);
  const id = remoteId(row);
  if (map) {
    if (map.tombstonedAt) return "ignored";
    // A row added in Baserow carries no AgentSDR ID until our first write: its edits before then are the customer's.
    const awaitingId = id === null && Number(map.lastSyncedVersion) === 0;
    if (id !== map.entityId && !awaitingId) {
      if (id) await conflict(ctx, { kind: "identity", rule: "owner_agentsdr", entityId: map.entityId, rowId: row.id, field: "AgentSDR ID", local: map.entityId, remote: id,
        detail: "The row's AgentSDR ID was changed in Baserow; it is being put back" });
      await enqueueEntity(ctx, map.entityId, { repair: true });
      return "restored";
    }
    if (isStaleWrite(remoteVersion(row), map.lastSyncedVersion)) {
      await enqueueEntity(ctx, map.entityId, { repair: true });
      return "restored";
    }
    const restore = await applyRemote(ctx, map, row, await remoteValues(ctx, row));
    if (restore) await enqueueEntity(ctx, map.entityId);
    return restore ? "restored" : "applied";
  }
  if (id) {
    await conflict(ctx, { kind: "copied_row", rule: "needs_person", rowId: row.id, entityId: id, remote: id,
      detail: "A row with an AgentSDR ID this table does not know (copied or edited by hand); left untouched" });
    return "flagged";
  }
  if (!ctx.adapter.create || ctx.table.customerCreates === "no" || ctx.table.customerCreates === "draft") {
    await conflict(ctx, { kind: "unauthorized_row", rule: "needs_person", rowId: row.id,
      detail: `Rows cannot be added to ${ctx.blueprint.name} in Baserow; left untouched` });
    return "flagged";
  }
  const remote = await remoteValues(ctx, row);
  const outcome = await db.transaction(async (tx) => {
    const created = await ctx.adapter.create!(tx, remote);
    if ("invalid" in created) return created;
    const [existing] = await tx.select().from(baserowRowMap).where(and(eq(baserowRowMap.organizationId, ctx.table.organizationId),
      eq(baserowRowMap.tableId, ctx.table.id), eq(baserowRowMap.entityId, created.entityId)));
    if (existing?.baserowRowId && !existing.tombstonedAt) return { duplicateOf: created.entityId };
    // The map is written with the record, so the push that follows updates this row instead of creating another.
    const values = { baserowRowId: row.id, lastSyncedValues: created.matchedExisting ? {} : remote, lastSyncedVersion: 0, tombstonedAt: null, remoteModifiedAt: remoteModified(row), updatedAt: new Date() };
    await tx.insert(baserowRowMap).values({ organizationId: ctx.table.organizationId, tableId: ctx.table.id, entityId: created.entityId, ...values })
      .onConflictDoUpdate({ target: [baserowRowMap.organizationId, baserowRowMap.tableId, baserowRowMap.entityId], set: values });
    return created;
  });
  if ("invalid" in outcome) {
    await conflict(ctx, { kind: "invalid_value", rule: "needs_person", rowId: row.id, detail: outcome.invalid });
    return "flagged";
  }
  if ("duplicateOf" in outcome) {
    await conflict(ctx, { kind: "duplicate", rule: "needs_person", rowId: row.id, entityId: outcome.duplicateOf,
      detail: "This row matches a record that already has its own row in Baserow" });
    return "flagged";
  }
  if (outcome.matchedExisting) {
    // Linked to an existing record: Baserow's values count as changes against what AgentSDR holds.
    const record = (await ctx.adapter.load([outcome.entityId])).get(outcome.entityId);
    const base: CanonicalValues = {};
    if (record) for (const [name, value] of Object.entries(localValues(ctx, record))) if (value !== undefined) base[name] = value;
    await saveMap(ctx, outcome.entityId, { lastSyncedValues: base });
    const map = await mapForEntity(ctx.table.id, outcome.entityId);
    if (map) await applyRemote(ctx, map, row, remote);
  }
  // Write AgentSDR ID and Version back (and anything AgentSDR holds differently).
  await enqueueEntity(ctx, outcome.entityId);
  return outcome.matchedExisting ? "linked" : "created";
}

export async function receiveDelete(ctx: TableCtx, rowId: number): Promise<InboundOutcome> {
  const map = await mapForRow(ctx.table.id, rowId);
  if (!map || map.tombstonedAt) return "ignored";
  await remoteDeleted(ctx, map);
  if (ctx.adapter.onRemoteDelete === "recreate") await enqueueEntity(ctx, map.entityId, { repair: true });
  return ctx.adapter.onRemoteDelete === "recreate" ? "restored" : "flagged";
}


import "server-only";

import { createHash } from "node:crypto";
import { and, asc, desc, eq, lt } from "drizzle-orm";
import { db } from "@/lib/db";
import { safeMessage } from "@/lib/social/redact";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { BLUEPRINTS, BASEROW_TYPE, fieldSpec, isBlueprintPurpose, type BlueprintField } from "./blueprints";
import type { BaserowRow } from "@/lib/social/mapping";
import { BaserowError, type BaserowClient, type FetchLike } from "./client";
import { BaserowConnectionError, baserowClientFor, listBaserowConnections } from "./connections.server";
import { rawText, summarizeConversion, type ConversionSummary } from "./conversion";
import { baserowFieldBackups, baserowSchemaMigrations, baserowTables } from "./schema";
import { fixConnection, runCheck, workspaceRow } from "./structure.server";
import { toPublicWorkspace } from "./connections.server";
import { canonicalLocal, canonicalRemote, type Canonical } from "./sync/values";
import { refillFields, resumeTable } from "./sync/repair.server";
import { adapterFor } from "./sync/adapters.server";
import { forgetFieldDetails } from "./sync/engine.server";

/**
 * Guided conversions (Phase 11, plan §10): a field of the wrong type on a
 * table that holds rows. Its table is paused by the sync (when the field is
 * required) or the field is left out of it. A person previews what every
 * value becomes, then confirms; the conversion then:
 *
 *   1. keeps every non-empty value in baserow_field_backups (and what it
 *      became, or that it could not convert),
 *   2. changes the field's type in Baserow (signed in with email and
 *      password, as Fix automatically),
 *   3. writes each converted value itself, rather than trusting Baserow's own
 *      conversion,
 *   4. reads the rows back and checks every converted value, then checks the
 *      structure again, and records all of it in baserow_schema_migrations
 *      (kind 'conversion').
 *
 * A field AgentSDR owns is then pushed again from PostgreSQL. The preview's
 * token covers every row's value: if anything changed in between, the
 * conversion refuses and asks for a new preview.
 */

type Options = { fetch?: FetchLike };
const MAX_ROWS = 25_000;
const STALE_RUN_MS = 15 * 60_000;

export type ConversionPreview = {
  table: string;
  field: string;
  fromType: string;
  toType: string;
  owner: BlueprintField["owner"];
  /** What happens to AgentSDR's copy afterwards. */
  afterwards: string;
  summary: ConversionSummary;
  token: string;
};

export type ConversionResult = {
  migrationId: string;
  status: "applied" | "partial" | "failed";
  summary: ConversionSummary;
  written: number;
  /** Converted values that did not read back as written. */
  mismatched: { rowId: number; expected: string; actual: string }[];
  verified: boolean;
  requeued: number;
};

type Ctx = {
  field: BlueprintField; tableName: string; tableKey: string; registryId: string; workspaceId: string; fromVersion: string | null; toVersion: string; purpose: string;
  baserowTableId: number; fieldId: number; liveName: string; liveType: string; client: BaserowClient;
};

async function context(purposeInput: string, tableKey: string, fieldKey: string, options: Options): Promise<Ctx> {
  if (!isBlueprintPurpose(purposeInput)) throw new BaserowConnectionError("Unknown workspace.", 404);
  const blueprint = BLUEPRINTS[purposeInput];
  if (!blueprint.fixable) throw new BaserowConnectionError("This workspace's fields are changed in Baserow.", 409);
  const table = blueprint.tables.find((t) => t.key === tableKey);
  const field = table?.fields.find((f) => f.key === fieldKey);
  if (!table || !field) throw new BaserowConnectionError("No such field in this workspace.", 404);
  if (field.kind === "link" || field.kind === "created_on" || field.kind === "last_modified") throw new BaserowConnectionError(`${field.name} cannot be converted here; change it by hand in Baserow.`, 409);
  const workspace = await workspaceRow(purposeInput);
  const { connections } = await listBaserowConnections();
  const chosen = fixConnection(connections, workspace ? toPublicWorkspace(workspace) : null);
  if (!workspace || !chosen.connection) throw new BaserowConnectionError(chosen.blocked ?? "Assign a connection first.", 409);
  const result = await runCheck(blueprint, workspace, options, chosen.connection.id);
  const tableResult = result.tables.find((t) => t.key === tableKey);
  const fieldResult = tableResult?.fields.find((f) => f.key === fieldKey);
  if (!tableResult?.baserowTableId || !fieldResult?.baserowFieldId) throw new BaserowConnectionError(`${field.name} is not in Baserow; Fix automatically creates it.`, 409);
  if (fieldResult.status !== "wrong_type" && fieldResult.status !== "compatible") throw new BaserowConnectionError(`${field.name} already has the right type.`, 409);
  const [registry] = await db.select({ id: baserowTables.id }).from(baserowTables)
    .where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspace.id), eq(baserowTables.key, tableKey)));
  return {
    field, tableName: table.name, tableKey, registryId: registry.id, workspaceId: workspace.id, fromVersion: workspace.blueprintVersion, toVersion: blueprint.version,
    purpose: purposeInput, baserowTableId: tableResult.baserowTableId, fieldId: fieldResult.baserowFieldId, liveName: fieldResult.actualName ?? field.name,
    liveType: fieldResult.actualType ?? "unknown", client: await baserowClientFor(chosen.connection.id, { fetch: options.fetch, timeoutMs: 30_000 }),
  };
}

async function readAll(ctx: Ctx): Promise<BaserowRow[]> {
  const rows: BaserowRow[] = [];
  for (let page = 1; ; page++) {
    const batch = await ctx.client.rows(ctx.baserowTableId, page, 200);
    rows.push(...batch.results);
    if (rows.length > MAX_ROWS) throw new BaserowConnectionError(`${ctx.tableName} has more than ${MAX_ROWS.toLocaleString("en-US")} rows; convert this field in Baserow.`, 409);
    if (!batch.next) return rows;
  }
}

function analyse(ctx: Ctx, rows: BaserowRow[]) {
  const values = rows.map((row) => ({ id: row.id, raw: row[ctx.liveName] }));
  const { summary, outcomes } = summarizeConversion(ctx.field, values);
  const token = createHash("sha256").update(JSON.stringify([ctx.fieldId, ctx.liveType, ctx.field.kind, values.map((v) => [v.id, rawText(v.raw)])])).digest("hex").slice(0, 32);
  return { values, summary, outcomes, token };
}

/** What the sync does with the field afterwards. */
function afterwards(ctx: Ctx): string {
  if (!synced(ctx)) return "AgentSDR does not sync this field: the converted values stay as they are.";
  if (ctx.field.owner === "agentsdr") return "AgentSDR owns this field: afterwards every row is written again from AgentSDR.";
  return "AgentSDR syncs this field: a converted value is taken as Baserow's, and an empty one is filled again from AgentSDR's copy.";
}
const synced = (ctx: Ctx) => (adapterFor(ctx.purpose, ctx.tableKey)?.fields ?? []).includes(ctx.field.name);

/** What converting the field would do. Reads Baserow; changes nothing. */
export async function previewConversion(purpose: string, tableKey: string, fieldKey: string, options: Options = {}): Promise<ConversionPreview> {
  const ctx = await context(purpose, tableKey, fieldKey, options);
  const { summary, token } = analyse(ctx, await readAll(ctx));
  return {
    table: ctx.tableName, field: ctx.field.name, fromType: ctx.liveType, toType: BASEROW_TYPE[ctx.field.kind], owner: ctx.field.owner,
    afterwards: afterwards(ctx), summary, token,
  };
}

/** The Baserow request value for a converted (canonical) value, given the field as it is after the change. */
function requestValue(field: BlueprintField, value: Exclude<Canonical, null>, options: { id: number; value: string }[]): unknown {
  if (field.kind === "single_select") return options.find((o) => o.value === value)?.id ?? null;
  if (field.kind === "multiple_select") return (value as string[]).map((v) => options.find((o) => o.value === v)?.id).filter((id) => id !== undefined);
  return value;
}

/** Runs the conversion the person previewed (`token`). */
export async function applyConversion(purpose: string, tableKey: string, fieldKey: string, token: string, actor: string | null, options: Options = {}): Promise<ConversionResult> {
  const ctx = await context(purpose, tableKey, fieldKey, options);
  const rows = await readAll(ctx);
  const before = analyse(ctx, rows);
  if (before.token !== token) throw new BaserowConnectionError("The field's values changed since the preview. Preview it again.", 409);
  const organizationId = currentOrganizationId();

  // One structural run at a time per workspace (shared with Fix automatically).
  const run = await db.transaction(async (tx) => {
    await tx.update(baserowSchemaMigrations).set({ status: "failed", error: "Stopped before it finished (the server restarted)." })
      .where(and(inOrg(baserowSchemaMigrations), eq(baserowSchemaMigrations.workspaceId, ctx.workspaceId), eq(baserowSchemaMigrations.status, "running"),
        lt(baserowSchemaMigrations.createdAt, new Date(Date.now() - STALE_RUN_MS))));
    const [created] = await tx.insert(baserowSchemaMigrations).values({
      organizationId, workspaceId: ctx.workspaceId, blueprintKey: ctx.purpose, fromVersion: ctx.fromVersion, toVersion: ctx.toVersion,
      kind: "conversion", tableKey: ctx.tableKey, fieldKey: ctx.field.key, status: "running", startedBy: actor,
      differences: { fromType: ctx.liveType, toType: BASEROW_TYPE[ctx.field.kind], summary: before.summary },
    }).onConflictDoNothing().returning({ id: baserowSchemaMigrations.id });
    if (!created) throw new BaserowConnectionError("Another change to this workspace is running. Try again in a moment.", 409);
    return created;
  });
  const finish = (values: Partial<typeof baserowSchemaMigrations.$inferInsert>) =>
    db.update(baserowSchemaMigrations).set(values).where(and(inOrg(baserowSchemaMigrations), eq(baserowSchemaMigrations.id, run.id)));

  try {
    // 1. Keep every value.
    const kept = before.values.flatMap((row) => {
      const outcome = before.outcomes.get(row.id)!;
      if (outcome.outcome === "empty") return [];
      const source = row.raw as unknown;
      return [{
        organizationId, migrationId: run.id, tableId: ctx.registryId, fieldKey: ctx.field.key, baserowRowId: row.id, oldType: ctx.liveType,
        oldValue: source ?? null, converted: outcome.outcome === "converted" ? outcome.value : null, outcome: outcome.outcome,
      }];
    });
    const entityIds = new Map(rows.map((row) => [row.id, typeof row["AgentSDR ID"] === "string" && row["AgentSDR ID"].trim() ? row["AgentSDR ID"].trim() : null]));
    for (let i = 0; i < kept.length; i += 500) {
      await db.insert(baserowFieldBackups).values(kept.slice(i, i + 500).map((k) => ({ ...k, entityId: entityIds.get(k.baserowRowId) ?? null })));
    }

    // 2. Change the type (the customer's name for the field stays).
    const spec = fieldSpec(ctx.field);
    delete spec.name;
    await ctx.client.updateField(ctx.fieldId, spec);
    const live = (await ctx.client.fields(ctx.baserowTableId)).find((f) => f.id === ctx.fieldId);
    const selectOptions = (live?.select_options ?? []).map(({ id, value }) => ({ id, value }));

    // 3. Write the converted values ourselves.
    const items = before.values.flatMap((row) => {
      const outcome = before.outcomes.get(row.id)!;
      return outcome.outcome === "converted" ? [{ id: row.id, [ctx.liveName]: requestValue(ctx.field, outcome.value, selectOptions) }] : [];
    });
    let written = 0;
    for (let i = 0; i < items.length; i += 200) {
      await ctx.client.updateRows(ctx.baserowTableId, items.slice(i, i + 200));
      written += Math.min(200, items.length - i);
    }

    // 4. Read back and check.
    const after = new Map((await readAll(ctx)).map((row) => [row.id, row]));
    const mismatched: ConversionResult["mismatched"] = [];
    for (const row of before.values) {
      const outcome = before.outcomes.get(row.id)!;
      if (outcome.outcome !== "converted") continue;
      const expected = canonicalLocal(ctx.field, outcome.value) ?? null;
      const actual = canonicalRemote(ctx.field, after.get(row.id)?.[ctx.liveName]);
      if (JSON.stringify(expected) !== JSON.stringify(actual) && mismatched.length < 50) {
        mismatched.push({ rowId: row.id, expected: JSON.stringify(expected), actual: JSON.stringify(actual) });
      }
    }
    const blueprint = BLUEPRINTS[ctx.purpose as keyof typeof BLUEPRINTS];
    const workspace = (await workspaceRow(blueprint.purpose))!;
    const { connections } = await listBaserowConnections();
    const check = await runCheck(blueprint, workspace, options, fixConnection(connections, toPublicWorkspace(workspace)).connection!.id);
    const fieldOk = ["ok", "compatible"].includes(check.tables.find((t) => t.key === ctx.tableKey)?.fields.find((f) => f.key === ctx.field.key)?.status ?? "");

    forgetFieldDetails(ctx.registryId);
    await resumeTable(ctx.registryId);
    // A synced field starts again from an empty base: converted values count as Baserow's, empty ones are refilled from PostgreSQL.
    const requeued = synced(ctx) ? await refillFields(ctx.registryId, [ctx.field.name]) : 0;
    const verified = fieldOk && mismatched.length === 0;
    const now = new Date();
    const status = verified ? "applied" : "partial";
    await finish({
      status, appliedAt: now, verifiedAt: verified ? now : null,
      results: [{ written, mismatched: mismatched.length, fieldOk, lost: before.summary.lost, requeued }],
      error: verified ? null : !fieldOk ? "The field still differs from the blueprint after the change." : `${mismatched.length} value(s) did not read back as written.`,
    });
    return { migrationId: run.id, status, summary: before.summary, written, mismatched, verified, requeued };
  } catch (error) {
    await finish({ status: "failed", error: error instanceof BaserowError || error instanceof BaserowConnectionError ? safeMessage(error.message) : "Unexpected error." });
    throw error;
  }
}

export type ConversionRun = {
  id: string; table: string | null; field: string | null; status: string; createdAt: string; verifiedAt: string | null; startedBy: string | null;
  fromType: string | null; toType: string | null; summary: ConversionSummary | null; error: string | null;
  /** The values that could not convert, as they were (first 200). */
  lost: { rowId: number; entityId: string | null; value: unknown }[];
};

/** Past conversions of a workspace, newest first, with the values each could not convert. */
export async function conversionHistory(purpose: string): Promise<ConversionRun[]> {
  if (!isBlueprintPurpose(purpose)) throw new BaserowConnectionError("Unknown workspace.", 404);
  const workspace = await workspaceRow(purpose);
  if (!workspace) return [];
  const runs = await db.select().from(baserowSchemaMigrations)
    .where(and(inOrg(baserowSchemaMigrations), eq(baserowSchemaMigrations.workspaceId, workspace.id), eq(baserowSchemaMigrations.kind, "conversion")))
    .orderBy(desc(baserowSchemaMigrations.createdAt)).limit(50);
  const blueprint = BLUEPRINTS[purpose];
  const out: ConversionRun[] = [];
  for (const run of runs) {
    const lost = await db.select({ rowId: baserowFieldBackups.baserowRowId, entityId: baserowFieldBackups.entityId, value: baserowFieldBackups.oldValue })
      .from(baserowFieldBackups).where(and(inOrg(baserowFieldBackups), eq(baserowFieldBackups.migrationId, run.id), eq(baserowFieldBackups.outcome, "lost")))
      .orderBy(asc(baserowFieldBackups.baserowRowId)).limit(200);
    const table = blueprint.tables.find((t) => t.key === run.tableKey);
    const differences = run.differences as { fromType?: string; toType?: string; summary?: ConversionSummary };
    out.push({
      id: run.id, table: table?.name ?? run.tableKey, field: table?.fields.find((f) => f.key === run.fieldKey)?.name ?? run.fieldKey, status: run.status,
      createdAt: run.createdAt.toISOString(), verifiedAt: run.verifiedAt?.toISOString() ?? null, startedBy: run.startedBy,
      fromType: differences.fromType ?? null, toType: differences.toType ?? null, summary: differences.summary ?? null, error: run.error, lost,
    });
  }
  return out;
}

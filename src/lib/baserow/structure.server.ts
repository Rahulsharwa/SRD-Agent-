import "server-only";

import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { validateMapping } from "@/lib/social/mapping";
import { safeMessage } from "@/lib/social/redact";
import { loadSocialSettings } from "@/lib/social/settings.server";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { BLUEPRINTS, BASEROW_TYPE, fieldSpec, isBlueprintPurpose, kumaPrompts, selectOptions, type Blueprint, type BlueprintPurpose, type KumaPrompt } from "./blueprints";
import { pendingUpgrade } from "./blueprints/types";
import { refillFields, remapTable, resumeTable } from "./sync/repair.server";
import { adapterFor } from "./sync/adapters.server";
import { forgetFieldDetails } from "./sync/engine.server";
import { BaserowError, type BaserowClient, type BaserowFieldDetail, type FetchLike } from "./client";
import type { PublicConnection, PublicWorkspace } from "./connections";
import {
  assignBaserowWorkspace,
  BaserowConnectionError,
  baserowClientFor,
  connectionFromSocialSignIn,
  ensureBaserowConnections,
  listBaserowConnections,
  toPublicWorkspace,
} from "./connections.server";
import { baserowFields, baserowRowMap, baserowSchemaMigrations, baserowTables, baserowWorkspaces, type BaserowWorkspaceRow } from "./schema";
import {
  compareStructure,
  planFix,
  type FieldResult,
  type FixAction,
  type FixPlan,
  type LiveDatabase,
  type LiveTable,
  type RegisteredIds,
  type StructureResult,
  type TableResult,
} from "./structure";

/**
 * Structure check and Fix automatically (Phase 2, plan §10) for the
 * organization's Baserow workspaces.
 *
 *  - Check (read-only): reads the assigned database's tables and fields,
 *    compares them with the workspace's blueprint (structure.ts), and stores
 *    what it found in the registry (baserow_tables / baserow_fields) — the
 *    Baserow ids later phases sync by. Works with a token connection when the
 *    database id is known; finding workspaces and databases by name needs a
 *    password connection.
 *  - Fix automatically: only adds (see structure.ts for exactly what), signs
 *    in with email and password (database tokens cannot change structure),
 *    one run at a time per workspace, each run recorded in
 *    baserow_schema_migrations with the plan, every step's result and the
 *    verifying check that follows it. Never deletes anything in Baserow.
 *  - Social Media: checked by Social's own mapping check (its field names
 *    are mapped in Settings → Social Media) and never fixed from here.
 *
 * No HTTP call runs inside a database transaction.
 */

type Options = { fetch?: FetchLike };

export type WorkspaceView = {
  purpose: BlueprintPurpose;
  blueprint: { version: string; workspaceName: string; databaseName: string | null; fixable: boolean; tables: number };
  workspace: PublicWorkspace | null;
  connection: Pick<PublicConnection, "id" | "name" | "authMethod" | "origin" | "status"> | null;
  /** The last stored check (registry), or a live one. Null before the first check. */
  result: StructureResult | null;
  plan: FixPlan | null;
  /** Why Fix automatically cannot run, or null. */
  fixBlocked: string | null;
  lastFix: FixRun | null;
  /** The blueprint is newer than what this workspace was last verified against (Phase 11): Fix automatically upgrades it. */
  upgrade: { from: string | null; to: string; notes: string[] } | null;
  prompts: KumaPrompt[];
};

export type FixStep = { action: FixAction; ok: boolean; error?: string };
export type FixRun = {
  id: string;
  kind: "fix" | "upgrade";
  fromVersion: string | null;
  toVersion: string;
  /** Fields AgentSDR recreated whose values only Baserow held (the sync does not carry them): reported, not recoverable from PostgreSQL. */
  lost: { table: string; field: string; rows: number | null }[];
  /** Records pushed again to fill recreated fields or a recreated table. */
  refilled: number;
  status: "running" | "applied" | "partial" | "failed";
  createdAt: string;
  appliedAt: string | null;
  verifiedAt: string | null;
  startedBy: string | null;
  steps: FixStep[];
  skipped: FixPlan["skipped"];
  error: string | null;
};

/* ------------------------------------------------------------------ reads */

export async function workspaceRow(purpose: BlueprintPurpose): Promise<BaserowWorkspaceRow | null> {
  const [row] = await db.select().from(baserowWorkspaces).where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.purpose, purpose)));
  return row ?? null;
}

async function registeredIds(workspaceId: string): Promise<RegisteredIds> {
  const tables = await db.select().from(baserowTables).where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspaceId)));
  const fields = tables.length
    ? await db.select().from(baserowFields).where(and(inOrg(baserowFields), inArray(baserowFields.tableId, tables.map((t) => t.id))))
    : [];
  const keyById = new Map(tables.map((t) => [t.id, t.key]));
  return {
    tables: new Map(tables.flatMap((t) => (t.baserowTableId ? [[t.key, t.baserowTableId] as const] : []))),
    fields: new Map(fields.flatMap((f) => (f.baserowFieldId ? [[`${keyById.get(f.tableId)}/${f.key}`, f.baserowFieldId] as const] : []))),
  };
}

/** The stored result of the last check, rebuilt from the registry (customer fields are listed by a live check only). */
async function storedResult(blueprint: Blueprint, workspace: BaserowWorkspaceRow): Promise<StructureResult | null> {
  if (!workspace.checkedAt) return null;
  const tables = await db.select().from(baserowTables).where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspace.id)));
  const fields = tables.length
    ? await db.select().from(baserowFields).where(and(inOrg(baserowFields), inArray(baserowFields.tableId, tables.map((t) => t.id))))
    : [];
  const counts = { ok: 0, compatible: 0, missing: 0, wrong: 0 };
  const results: TableResult[] = blueprint.tables.map((table) => {
    const row = tables.find((t) => t.key === table.key);
    const stored = row ? fields.filter((f) => f.tableId === row.id) : [];
    const fieldResults = table.fields.map((field): FieldResult => {
      const f = stored.find((x) => x.key === field.key);
      const status = (f?.status ?? "missing") as FieldResult["status"];
      if (status === "ok") counts.ok++;
      else if (status === "compatible") counts.compatible++;
      else if (status === "missing") { if (!table.optional || row?.baserowTableId) counts.missing++; }
      else counts.wrong++;
      return {
        key: field.key, name: field.name, required: field.required, status, baserowFieldId: f?.baserowFieldId ?? null,
        actualName: f?.actualName ?? null, actualType: f?.actualType ?? null, detail: f?.detail ?? null,
        ...(f?.expected?.missingOptions ? { missingOptions: f.expected.missingOptions as string[] } : {}),
        ...(f?.expected?.lossless ? { lossless: String(f.expected.lossless) } : {}),
      };
    });
    return {
      key: table.key, name: table.name, optional: Boolean(table.optional),
      status: (row?.status === "unchecked" || !row ? "missing" : row.status) as TableResult["status"],
      baserowTableId: row?.baserowTableId ?? null, actualName: null, rowCount: row?.rowCount ?? null, fields: fieldResults, extras: [],
    };
  });
  return {
    purpose: blueprint.purpose, blueprintVersion: blueprint.version, databaseId: workspace.databaseId,
    status: workspace.status as StructureResult["status"], tables: results, counts,
  };
}

function toFixRun(row: typeof baserowSchemaMigrations.$inferSelect): FixRun {
  const plan = row.plan as { skipped?: FixPlan["skipped"] };
  const differences = row.differences as { lost?: FixRun["lost"]; refilled?: number };
  return {
    id: row.id, kind: row.kind === "upgrade" ? "upgrade" : "fix", fromVersion: row.fromVersion, toVersion: row.toVersion,
    lost: differences.lost ?? [], refilled: differences.refilled ?? 0, status: row.status, createdAt: row.createdAt.toISOString(), appliedAt: row.appliedAt?.toISOString() ?? null,
    verifiedAt: row.verifiedAt?.toISOString() ?? null, startedBy: row.startedBy, steps: row.results as FixStep[],
    skipped: plan.skipped ?? [], error: row.error,
  };
}

async function lastFixRun(workspaceId: string): Promise<FixRun | null> {
  const [row] = await db.select().from(baserowSchemaMigrations)
    .where(and(inOrg(baserowSchemaMigrations), eq(baserowSchemaMigrations.workspaceId, workspaceId), inArray(baserowSchemaMigrations.kind, ["fix", "upgrade"])))
    .orderBy(desc(baserowSchemaMigrations.createdAt)).limit(1);
  return row ? toFixRun(row) : null;
}

/** The connection Fix automatically signs in with: the workspace's own if it uses a password, else a provisioning one on the same origin. */
export function fixConnection(connections: PublicConnection[], workspace: PublicWorkspace | null): { connection: PublicConnection | null; blocked: string | null } {
  if (!workspace) return { connection: null, blocked: "Assign a connection to this workspace first." };
  const own = connections.find((c) => c.id === workspace.connectionId);
  if (!own || own.status === "disconnected") return { connection: null, blocked: "This workspace's connection is disconnected." };
  if (own.authMethod === "password") return { connection: own, blocked: null };
  const provisioning = connections.find((c) => c.purpose === "provisioning" && c.authMethod === "password" && c.origin === own.origin && c.status !== "disconnected");
  if (provisioning) return { connection: provisioning, blocked: null };
  return { connection: null, blocked: "Fix automatically changes structure, which Baserow allows only when signed in with email and password. Add a connection with purpose “Provisioning” that signs in that way, on the same Baserow." };
}

/** Everything Settings → Baserow shows, from the database only (no Baserow call). */
export async function workspaceViews(): Promise<{ views: WorkspaceView[]; connections: PublicConnection[] }> {
  const { connections } = await listBaserowConnections();
  const rows = await db.select().from(baserowWorkspaces).where(inOrg(baserowWorkspaces)).orderBy(asc(baserowWorkspaces.createdAt));
  const views = await Promise.all((Object.keys(BLUEPRINTS) as BlueprintPurpose[]).map(async (purpose): Promise<WorkspaceView> => {
    const blueprint = BLUEPRINTS[purpose];
    const row = rows.find((r) => r.purpose === purpose) ?? null;
    const workspace = row ? toPublicWorkspace(row) : null;
    const connection = workspace ? connections.find((c) => c.id === workspace.connectionId) ?? null : null;
    const result = row ? await storedResult(blueprint, row) : null;
    const fix = blueprint.fixable ? fixConnection(connections, workspace) : { connection: null, blocked: "Social Media's table belongs to n8n: change it in Baserow, then map it in Settings → Social Media." };
    return {
      purpose,
      blueprint: { version: blueprint.version, workspaceName: blueprint.workspaceName, databaseName: blueprint.databaseName, fixable: blueprint.fixable, tables: blueprint.tables.length },
      workspace,
      connection: connection && { id: connection.id, name: connection.name, authMethod: connection.authMethod, origin: connection.origin, status: connection.status },
      result,
      plan: result && blueprint.fixable ? planFix(blueprint, result) : null,
      fixBlocked: fix.blocked,
      lastFix: row ? await lastFixRun(row.id) : null,
      upgrade: row && blueprint.fixable ? pendingUpgrade(blueprint, row.blueprintVersion) : null,
      prompts: kumaPrompts(blueprint),
    };
  }));
  return { views, connections };
}

/* ------------------------------------------------------------- discovery */

export type DiscoveredWorkspace = { id: number | null; name: string | null; databases: { id: number; name: string | null; tables: number }[] };

/** The Baserow workspaces and databases a connection can see, for choosing what a purpose uses. Read-only. */
export async function discoverBaserowWorkspaces(connectionId: string, options: Options = {}): Promise<{ workspaces: DiscoveredWorkspace[]; byToken: boolean }> {
  const client = await baserowClientFor(connectionId, { fetch: options.fetch, timeoutMs: 20_000 });
  if (client.authKind === "token") {
    const tables = await client.tables();
    const ids = [...new Set(tables.map((t) => t.databaseId))];
    return { byToken: true, workspaces: [{ id: null, name: null, databases: ids.map((id) => ({ id, name: null, tables: tables.filter((t) => t.databaseId === id).length })) }] };
  }
  const [workspaces, databases] = await Promise.all([client.workspaces(), client.databases()]);
  return {
    byToken: false,
    workspaces: workspaces.map((w) => ({
      id: w.id, name: w.name,
      databases: databases.filter((d) => d.workspaceId === w.id).map((d) => ({ id: d.id, name: d.name, tables: d.tables.length })),
    })),
  };
}

/* ------------------------------------------------------------------ check */

const ROW_COUNT_CONCURRENCY = 4;

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]);
    }
  }));
  return out;
}

/**
 * Finds the workspace's database in Baserow (by its stored id; else, signed
 * in, by the blueprint's workspace and database names) and reads every table's
 * fields and row count. Null when the database does not exist.
 */
async function readDatabase(client: BaserowClient, workspace: BaserowWorkspaceRow, blueprint: Blueprint): Promise<{ database: LiveDatabase | null; baserowWorkspaceId: number | null }> {
  let baserowWorkspaceId = workspace.baserowWorkspaceId;
  let tables: { id: number; name: string }[] | null = null;
  let database: { id: number; name: string } | null = null;
  if (client.authKind === "token") {
    if (!workspace.databaseId) throw new BaserowConnectionError("Enter this workspace's Baserow database id: a database token cannot list databases.", 409);
    const all = await client.tables();
    tables = all.filter((t) => t.databaseId === workspace.databaseId).map(({ id, name }) => ({ id, name }));
    database = tables.length ? { id: workspace.databaseId, name: blueprint.databaseName ?? "" } : null;
  } else {
    if (!baserowWorkspaceId) {
      const found = (await client.workspaces()).find((w) => w.name.trim().toLowerCase() === blueprint.workspaceName.toLowerCase());
      baserowWorkspaceId = found?.id ?? null;
    }
    const databases = await client.databases(baserowWorkspaceId ?? undefined);
    const match = workspace.databaseId
      ? databases.find((d) => d.id === workspace.databaseId)
      : databases.find((d) => d.name === blueprint.databaseName) ?? databases.find((d) => d.name.trim().toLowerCase() === blueprint.databaseName?.toLowerCase());
    if (match) {
      database = { id: match.id, name: match.name };
      tables = match.tables;
      baserowWorkspaceId ??= match.workspaceId;
    }
  }
  if (!database || !tables) return { database: null, baserowWorkspaceId };
  const live = await mapLimit(tables, ROW_COUNT_CONCURRENCY, async (t): Promise<LiveTable> => {
    const [fields, page] = await Promise.all([client.fields(t.id), client.rows(t.id, 1, 1).catch(() => null)]);
    return { id: t.id, name: t.name, fields, rowCount: page?.count ?? null };
  });
  return { database: { ...database, tables: live }, baserowWorkspaceId };
}

async function lockWorkspace(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], workspaceId: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`baserow-structure:${currentOrganizationId()}:${workspaceId}`}, 0))`);
}

/** Writes a check's findings into the registry and the workspace row. */
/**
 * Stores a check. Returns the registry ids of tables now under another
 * Baserow table id than before (recreated: their rows must be pushed again).
 */
async function persistResult(blueprint: Blueprint, workspace: BaserowWorkspaceRow, result: StructureResult, found: { baserowWorkspaceId: number | null }): Promise<{ moved: string[]; ids: Map<string, string> }> {
  const organizationId = currentOrganizationId();
  const now = new Date();
  const rowsUsed = result.tables.reduce((sum, t) => sum + (t.rowCount ?? 0), 0);
  const moved: string[] = [];
  const ids = new Map<string, string>();
  await db.transaction(async (tx) => {
    await lockWorkspace(tx, workspace.id);
    const previousTables = await tx.select({ id: baserowTables.id, key: baserowTables.key, baserowTableId: baserowTables.baserowTableId }).from(baserowTables)
      .where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspace.id)));
    const previous = new Map(previousTables.map((t) => [t.key, t.baserowTableId]));
    const tableKeyById = new Map(previousTables.map((t) => [t.id, t.key]));
    // A field once seen in Baserow and now missing was deleted there: remembered as `seenId`, so Fix can report lost values.
    const seen = new Map((previousTables.length ? await tx.select({ tableId: baserowFields.tableId, key: baserowFields.key, baserowFieldId: baserowFields.baserowFieldId, expected: baserowFields.expected })
      .from(baserowFields).where(and(inOrg(baserowFields), inArray(baserowFields.tableId, previousTables.map((t) => t.id)))) : [])
      .flatMap((f) => {
        const id = f.baserowFieldId ?? (f.expected?.seenId as number | undefined) ?? null;
        return id ? [[`${tableKeyById.get(f.tableId)}/${f.key}`, id] as const] : [];
      }));
    // Ids move between keys only through this write; clear them first so the partial unique index never sees a swap half-done.
    await tx.update(baserowTables).set({ baserowTableId: null }).where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspace.id)));
    for (const table of blueprint.tables) {
      const r = result.tables.find((x) => x.key === table.key)!;
      const values = {
        name: table.name, baserowTableId: r.baserowTableId, direction: table.direction, customerCreates: table.customerCreates,
        optional: Boolean(table.optional), status: r.status, rowCount: r.rowCount, lastCheckedAt: now, updatedAt: now,
      };
      const [stored] = await tx.insert(baserowTables).values({ organizationId, workspaceId: workspace.id, key: table.key, ...values })
        .onConflictDoUpdate({ target: [baserowTables.organizationId, baserowTables.workspaceId, baserowTables.key], set: values })
        .returning({ id: baserowTables.id });
      ids.set(table.key, stored.id);
      const before = previous.get(table.key);
      // Recreated: another Baserow table than before, or one found again after it went missing while AgentSDR still maps rows.
      if (r.baserowTableId && before !== r.baserowTableId) {
        const [mapped] = before ? [{ n: 1 }] : await tx.select({ n: sql<number>`count(*)::int` }).from(baserowRowMap)
          .where(and(inOrg(baserowRowMap), eq(baserowRowMap.tableId, stored.id)));
        if (mapped.n > 0) moved.push(stored.id);
      }
      for (const field of table.fields) {
        const f = r.fields.find((x) => x.key === field.key);
        if (!f) continue; // Social: checked by its mapping, not field by field
        const expected: Record<string, unknown> = {
          ...(field.options ? { options: field.options } : {}),
          ...(field.kind === "number" ? { decimals: field.decimals ?? 0 } : {}),
          ...(field.link ? { link: field.link } : {}),
          ...(f.missingOptions ? { missingOptions: f.missingOptions } : {}),
          ...(f.lossless ? { lossless: f.lossless } : {}),
          ...(f.baserowFieldId === null && r.baserowTableId && previous.get(table.key) === r.baserowTableId && seen.get(`${table.key}/${field.key}`)
            ? { seenId: seen.get(`${table.key}/${field.key}`) } : {}),
        };
        const fieldValues = {
          name: field.name, kind: field.kind, expectedType: BASEROW_TYPE[field.kind], expected, baserowFieldId: f.baserowFieldId,
          actualName: f.actualName, actualType: f.actualType, required: field.required, owner: field.owner, status: f.status, detail: f.detail, updatedAt: now,
        };
        await tx.insert(baserowFields).values({ organizationId, tableId: stored.id, key: field.key, ...fieldValues })
          .onConflictDoUpdate({ target: [baserowFields.organizationId, baserowFields.tableId, baserowFields.key], set: fieldValues });
      }
    }
    await tx.update(baserowWorkspaces).set({
      status: result.status, checkedAt: now, databaseId: result.databaseId ?? workspace.databaseId,
      baserowWorkspaceId: found.baserowWorkspaceId ?? workspace.baserowWorkspaceId,
      // A version is recorded only once the workspace fully matches it (or an upgrade verified it, fixWorkspaceStructure).
      blueprintKey: blueprint.purpose, blueprintVersion: result.status === "ok" ? blueprint.version : workspace.blueprintVersion,
      rowsUsed: result.databaseId ? rowsUsed : workspace.rowsUsed, rowsCheckedAt: result.databaseId ? now : workspace.rowsCheckedAt, updatedAt: now,
    }).where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, workspace.id)));
  });
  return { moved, ids };
}

/**
 * After a check: a recreated table is remapped and pushed again; a table that
 * is whole (nothing required missing or retyped) gets its paused work back.
 */
async function afterCheck(result: StructureResult, stored: { moved: string[]; ids: Map<string, string> }, client: BaserowClient | null): Promise<number> {
  forgetFieldDetails();
  let refilled = 0;
  for (const id of stored.moved) refilled += (await remapTable(id, client)).requeued;
  for (const table of result.tables) {
    const id = stored.ids.get(table.key);
    if (id && (table.status === "ok" || table.status === "missing_fields")) await resumeTable(id);
  }
  return refilled;
}

/** Social Media: Social's own mapping check, shown in the same shape. */
async function checkSocial(workspace: BaserowWorkspaceRow, options: Options): Promise<StructureResult> {
  const blueprint = BLUEPRINTS.social;
  const settings = await loadSocialSettings();
  const base = { purpose: blueprint.purpose, blueprintVersion: blueprint.version, databaseId: workspace.databaseId, counts: { ok: 0, compatible: 0, missing: 0, wrong: 0 } };
  const content = (status: TableResult["status"], problems: string[], id: number | null): TableResult => ({
    key: "social_assets", name: "Social_Assets", optional: false, status, baserowTableId: id, actualName: null, rowCount: null, fields: [], extras: [], problems,
  });
  const dispatch = (status: TableResult["status"], id: number | null): TableResult => ({
    key: "dispatches", name: "Dispatches", optional: true, status, baserowTableId: id, actualName: null, rowCount: null, fields: [], extras: [],
  });
  if (!settings.tableId) {
    return { ...base, status: "missing", tables: [content("missing", ["Choose the content table in Settings → Social Media."], null), dispatch("missing", null)] };
  }
  const client = await baserowClientFor(workspace.connectionId, { fetch: options.fetch, timeoutMs: 20_000 });
  const fields = await client.fields(settings.tableId);
  const dispatchId = settings.mapping.dispatchTable?.tableId ?? null;
  const dispatchFields = dispatchId ? await client.fields(dispatchId).catch(() => undefined) : undefined;
  const check = validateMapping(settings.mapping, fields, dispatchFields);
  const problems = [...check.problems.map((p) => `${p.role} (${p.field}): ${p.problem}`), ...check.warnings];
  const status: TableResult["status"] = !check.ok ? "broken" : check.writable ? "ok" : "missing_fields";
  return {
    ...base,
    status: status === "ok" ? "ok" : status === "broken" ? "broken" : "missing_fields",
    tables: [content(status, problems, settings.tableId), dispatch(dispatchId ? "ok" : "missing", dispatchId)],
  };
}

async function socialWorkspaceRow(): Promise<BaserowWorkspaceRow | null> {
  const existing = await workspaceRow("social");
  if (existing) return existing;
  const { connections } = await listBaserowConnections();
  const social = connections.find((c) => c.purpose === "social" && c.status !== "disconnected");
  if (!social) return null;
  await assignBaserowWorkspace({ purpose: "social", connectionId: social.id });
  return workspaceRow("social");
}

/** Runs a live structure check for one purpose and stores it. Read-only in Baserow. */
export async function checkWorkspaceStructure(purposeInput: string, options: Options = {}): Promise<WorkspaceView> {
  if (!isBlueprintPurpose(purposeInput)) throw new BaserowConnectionError("Unknown workspace.", 404);
  const purpose = purposeInput;
  await ensureBaserowConnections();
  const blueprint = BLUEPRINTS[purpose];
  const workspace = purpose === "social" ? await socialWorkspaceRow() : await workspaceRow(purpose);
  if (!workspace) throw new BaserowConnectionError("Assign a connection to this workspace first.", 409);
  return viewFor(purpose, await runCheck(blueprint, workspace, options));
}

/** `connectionId`: read with another connection than the workspace's (Fix uses its signed-in one). */
export async function runCheck(blueprint: Blueprint, workspace: BaserowWorkspaceRow, options: Options, connectionId = workspace.connectionId): Promise<StructureResult> {
  if (blueprint.purpose === "social") {
    const result = await checkSocial(workspace, options);
    await persistResult(blueprint, workspace, result, { baserowWorkspaceId: null });
    return result;
  }
  const client = await baserowClientFor(connectionId, { fetch: options.fetch, timeoutMs: 20_000 });
  const found = await readDatabase(client, workspace, blueprint);
  const result = compareStructure(blueprint, found.database, await registeredIds(workspace.id));
  const stored = await persistResult(blueprint, workspace, result, found);
  lastRefilled.set(workspace.id, (lastRefilled.get(workspace.id) ?? 0) + await afterCheck(result, stored, client));
  return result;
}

/** Records pushed again by the last check of a workspace (a recreated table), for the Fix run's report. */
const lastRefilled = new Map<string, number>();

/** The stored view, with the live result just computed (which also lists the customer's own fields). */
async function viewFor(purpose: BlueprintPurpose, live?: StructureResult): Promise<WorkspaceView> {
  const { views } = await workspaceViews();
  const view = views.find((v) => v.purpose === purpose)!;
  if (!live) return view;
  const blueprint = BLUEPRINTS[purpose];
  return { ...view, result: live, plan: blueprint.fixable ? planFix(blueprint, live) : null };
}

/* ------------------------------------------------- connect every workspace */

export type ConnectAllResult = {
  connection: { id: string; name: string; origin: string };
  workspaces: { purpose: BlueprintPurpose; assigned: boolean; status: string | null; tables: number | null; rows: number | null; error: string | null }[];
  views: WorkspaceView[];
};

/**
 * One step from Settings → Baserow: reuse Social Media's Baserow sign-in
 * (connectionFromSocialSignIn), assign it to every AgentSDR workspace that
 * has no live connection on that Baserow yet, then check all of them, Social
 * Media's included. The check finds each workspace and database by name and
 * records their tables, fields and row counts. Read-only in Baserow.
 */
export async function connectAllWorkspaces(actor: string | null, options: Options = {}): Promise<ConnectAllResult> {
  const connection = await connectionFromSocialSignIn(actor, options);
  const { connections } = await listBaserowConnections();
  const live = new Map(connections.filter((c) => c.status !== "disconnected").map((c) => [c.id, c]));
  const out: ConnectAllResult["workspaces"] = [];
  for (const purpose of Object.keys(BLUEPRINTS) as BlueprintPurpose[]) {
    let assigned = false;
    let error: string | null = null;
    let result: StructureResult | null = null;
    try {
      if (purpose !== "social") {
        const row = await workspaceRow(purpose);
        const current = row ? live.get(row.connectionId) : undefined;
        if (!current || current.origin !== connection.origin) {
          await assignBaserowWorkspace({ purpose, connectionId: connection.id });
          assigned = true;
        }
      }
      result = (await checkWorkspaceStructure(purpose, options)).result;
    } catch (caught) {
      error = caught instanceof BaserowConnectionError || caught instanceof BaserowError ? caught.message : "The check could not finish.";
    }
    out.push({
      purpose, assigned, error,
      status: result?.status ?? null,
      tables: result ? result.tables.filter((t) => t.status !== "missing").length : null,
      rows: result ? result.tables.reduce((sum, t) => sum + (t.rowCount ?? 0), 0) : null,
    });
  }
  return { connection: { id: connection.id, name: connection.name, origin: connection.origin }, workspaces: out, views: (await workspaceViews()).views };
}

/* -------------------------------------------------------------------- fix */

/** A run left `running` this long ago died with its process; it is closed as failed before a new one starts. */
const STALE_RUN_MS = 15 * 60_000;

/** Applies one plan step; returns the Baserow ids it created so later steps can use them. */
async function applyStep(
  client: BaserowClient, blueprint: Blueprint, action: FixAction,
  ids: { database: number | null; workspace: number | null; tables: Map<string, number> },
  fieldsOf: (tableId: number) => Promise<BaserowFieldDetail[]>,
): Promise<void> {
  const tableOf = (key: string) => blueprint.tables.find((t) => t.key === key)!;
  const tableId = (key: string) => {
    const id = ids.tables.get(key);
    if (!id) throw new BaserowConnectionError(`The table "${tableOf(key).name}" is missing.`);
    return id;
  };
  const tableIdsByName = () => new Map(blueprint.tables.flatMap((t) => (ids.tables.get(t.key) ? [[t.name, ids.tables.get(t.key)!] as const] : [])));
  switch (action.kind) {
    case "create_database": {
      if (!ids.workspace) throw new BaserowConnectionError(`Create the Baserow workspace "${blueprint.workspaceName}" first, or choose it here.`);
      ids.database = (await client.createDatabase(ids.workspace, action.name)).id;
      return;
    }
    case "create_table": {
      if (!ids.database) throw new BaserowConnectionError("The database is missing.");
      const table = tableOf(action.table);
      ids.tables.set(action.table, (await client.createTable(ids.database, table.name, table.fields[0].name)).id);
      return;
    }
    case "create_field": {
      const field = tableOf(action.table).fields.find((f) => f.key === action.field)!;
      const linkTarget = field.link ? tableIdsByName().get(field.link.table) : undefined;
      if (field.link && !linkTarget) throw new BaserowConnectionError(`The table "${field.link.table}" it links to is missing.`);
      await client.createField(tableId(action.table), fieldSpec(field, linkTarget));
      return;
    }
    case "add_options": {
      const live = (await fieldsOf(tableId(action.table))).find((f) => f.id === action.fieldId);
      if (!live) throw new BaserowConnectionError(`The field "${action.name}" is gone.`);
      const existing = live.select_options ?? [];
      await client.updateField(action.fieldId, {
        select_options: [...existing.map(({ id, value, color }) => ({ id, value, color })), ...selectOptions(action.options, existing.length)],
      });
      return;
    }
    case "change_type": {
      const field = tableOf(action.table).fields.find((f) => f.key === action.field)!;
      let fieldId = action.fieldId;
      if (!fieldId) fieldId = (await fieldsOf(tableId(action.table))).find((f) => f.primary)?.id ?? 0;
      if (!fieldId) throw new BaserowConnectionError(`The field "${action.name}" is gone.`);
      const linkTarget = field.link ? tableIdsByName().get(field.link.table) : undefined;
      const spec = fieldSpec(field, linkTarget);
      delete spec.name; // a field renamed in Baserow keeps its customer's name
      await client.updateField(fieldId, spec);
      return;
    }
  }
}

/** Runs Fix automatically for one purpose: check, apply the plan, check again. */
export async function fixWorkspaceStructure(purposeInput: string, actor: string | null, options: Options = {}): Promise<WorkspaceView> {
  if (!isBlueprintPurpose(purposeInput)) throw new BaserowConnectionError("Unknown workspace.", 404);
  const purpose = purposeInput;
  const blueprint = BLUEPRINTS[purpose];
  if (!blueprint.fixable) throw new BaserowConnectionError("Social Media's table belongs to n8n: change it in Baserow, then map it in Settings → Social Media.", 409);
  await ensureBaserowConnections();
  const workspace = await workspaceRow(purpose);
  const { connections } = await listBaserowConnections();
  const chosen = fixConnection(connections, workspace ? toPublicWorkspace(workspace) : null);
  if (!workspace || !chosen.connection) throw new BaserowConnectionError(chosen.blocked ?? "Assign a connection first.", 409);

  // Claim: one run per workspace. A run abandoned by a crashed process is closed first.
  const organizationId = currentOrganizationId();
  const run = await db.transaction(async (tx) => {
    await lockWorkspace(tx, workspace.id);
    await tx.update(baserowSchemaMigrations).set({ status: "failed", error: "Stopped before it finished (the server restarted)." })
      .where(and(inOrg(baserowSchemaMigrations), eq(baserowSchemaMigrations.workspaceId, workspace.id), eq(baserowSchemaMigrations.status, "running"),
        lt(baserowSchemaMigrations.createdAt, new Date(Date.now() - STALE_RUN_MS))));
    const [running] = await tx.select({ id: baserowSchemaMigrations.id }).from(baserowSchemaMigrations)
      .where(and(inOrg(baserowSchemaMigrations), eq(baserowSchemaMigrations.workspaceId, workspace.id), eq(baserowSchemaMigrations.status, "running")));
    if (running) throw new BaserowConnectionError("Fix automatically is already running for this workspace.", 409);
    const [created] = await tx.insert(baserowSchemaMigrations).values({
      organizationId, workspaceId: workspace.id, blueprintKey: blueprint.purpose, fromVersion: workspace.blueprintVersion, toVersion: blueprint.version,
      kind: pendingUpgrade(blueprint, workspace.blueprintVersion) ? "upgrade" : "fix", status: "running", startedBy: actor,
    }).returning({ id: baserowSchemaMigrations.id });
    return created;
  });

  const finish = (values: Partial<typeof baserowSchemaMigrations.$inferInsert>) =>
    db.update(baserowSchemaMigrations).set(values).where(and(inOrg(baserowSchemaMigrations), eq(baserowSchemaMigrations.id, run.id)));

  let after: StructureResult | undefined;
  try {
    lastRefilled.delete(workspace.id);
    const before = await runCheck(blueprint, workspace, options, chosen.connection.id);
    const plan = planFix(blueprint, before);
    // Which fields were deleted in Baserow (seen before, missing now), read before the fix makes them again.
    const registry = new Map((await db.select({ id: baserowTables.id, key: baserowTables.key }).from(baserowTables)
      .where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspace.id)))).map((t) => [t.key, t.id]));
    const deleted = new Set((await db.select({ tableId: baserowFields.tableId, key: baserowFields.key }).from(baserowFields)
      .where(and(inOrg(baserowFields), inArray(baserowFields.tableId, [...registry.values()]), sql`${baserowFields.expected} ? 'seenId'`)))
      .map((f) => `${f.tableId}/${f.key}`));
    await finish({ differences: { status: before.status, counts: before.counts }, plan: { actions: plan.actions, skipped: plan.skipped } });

    const client = await baserowClientFor(chosen.connection.id, { fetch: options.fetch, timeoutMs: 30_000 });
    const refreshed = (await workspaceRow(purpose))!;
    const ids = {
      database: before.databaseId,
      workspace: refreshed.baserowWorkspaceId,
      tables: new Map(before.tables.flatMap((t) => (t.baserowTableId ? [[t.key, t.baserowTableId] as const] : []))),
    };
    const fieldCache = new Map<number, BaserowFieldDetail[]>();
    const fieldsOf = async (tableId: number) => {
      if (!fieldCache.has(tableId)) fieldCache.set(tableId, await client.fields(tableId));
      return fieldCache.get(tableId)!;
    };
    const steps: FixStep[] = [];
    for (const action of plan.actions) {
      try {
        await applyStep(client, blueprint, action, ids, fieldsOf);
        if (action.kind !== "add_options") fieldCache.clear();
        steps.push({ action, ok: true });
      } catch (error) {
        steps.push({ action, ok: false, error: error instanceof BaserowError || error instanceof BaserowConnectionError ? safeMessage(error.message) : "Unexpected error." });
      }
      await finish({ results: steps });
    }
    if (ids.database && ids.database !== refreshed.databaseId) {
      await db.update(baserowWorkspaces).set({ databaseId: ids.database, updatedAt: new Date() })
        .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, workspace.id)));
    }

    after = await runCheck(blueprint, (await workspaceRow(purpose))!, options, chosen.connection.id);
    let refilled = lastRefilled.get(workspace.id) ?? 0;
    lastRefilled.delete(workspace.id);

    // Fields made on tables that already held rows: AgentSDR's values fill them; values only Baserow held are reported lost.
    const lost: FixRun["lost"] = [];
    for (const table of blueprint.tables) {
      const was = before.tables.find((t) => t.key === table.key);
      if (!was?.baserowTableId) continue;
      const names = steps.flatMap((st) => (st.ok && (st.action.kind === "create_field" || (st.action.kind === "change_type" && st.action.fieldId)) && st.action.table === table.key ? [st.action.field] : []))
        .map((key) => table.fields.find((f) => f.key === key)).filter((f): f is NonNullable<typeof f> => Boolean(f));
      if (!names.length) continue;
      const id = registry.get(table.key);
      const synced = new Set(adapterFor(blueprint.purpose, table.key)?.fields ?? []);
      for (const field of names) {
        if (!synced.has(field.name) && st0(was.rowCount) && deleted.has(`${id}/${field.key}`)) lost.push({ table: table.name, field: field.name, rows: was.rowCount });
      }
      if (id) refilled += await refillFields(id, names.filter((f) => synced.has(f.name)).map((f) => f.name));
    }

    const failed = steps.filter((s) => !s.ok).length;
    const remaining = planFix(blueprint, after).actions.length;
    const now = new Date();
    const verified = remaining === 0 && (after.status === "ok" || after.status === "missing_fields");
    if (verified) {
      await db.update(baserowWorkspaces).set({ blueprintVersion: blueprint.version, updatedAt: now })
        .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, workspace.id)));
    }
    await finish({
      differences: { status: before.status, counts: before.counts, lost, refilled },
      status: !steps.length || (failed === 0 && remaining === 0) ? "applied" : failed === steps.length ? "failed" : "partial",
      appliedAt: now,
      verifiedAt: verified ? now : null,
      error: failed ? `${failed} of ${steps.length} step(s) failed.` : remaining ? `${remaining} change(s) still needed after the fix.` : null,
    });
  } catch (error) {
    await finish({ status: "failed", error: error instanceof BaserowError || error instanceof BaserowConnectionError ? safeMessage(error.message) : "Unexpected error." });
    throw error;
  }
  return viewFor(purpose, after);
}

const st0 = (rows: number | null) => rows === null || rows > 0;

/** Past Fix automatically runs for one purpose, newest first. */
export async function fixHistory(purposeInput: string): Promise<FixRun[]> {
  if (!isBlueprintPurpose(purposeInput)) throw new BaserowConnectionError("Unknown workspace.", 404);
  const workspace = await workspaceRow(purposeInput);
  if (!workspace) return [];
  const rows = await db.select().from(baserowSchemaMigrations)
    .where(and(inOrg(baserowSchemaMigrations), eq(baserowSchemaMigrations.workspaceId, workspace.id), inArray(baserowSchemaMigrations.kind, ["fix", "upgrade"])))
    .orderBy(desc(baserowSchemaMigrations.createdAt)).limit(20);
  return rows.map(toFixRun);
}

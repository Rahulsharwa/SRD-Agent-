import "server-only";

import { and, desc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { listColumns } from "@/lib/leads/columns";
import { findOrCreateLeadList, getLeadList } from "@/lib/leads/lists.server";
import { importChunks, importRuns, leadLists, type ImportReport } from "@/lib/leads/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import {
  chunkBounds, isImportTarget, mappingProblem, suggestMapping, TARGETS,
  type CustomField, type ImportMapping, type ImportRunStatus, type ImportTargetKey,
} from "./mapping";
import { parseImportFile } from "./parse";

/**
 * Background imports (plan §3.6). Upload parses the file once and stores its
 * rows in chunks; nothing is written to the lead database until a person maps
 * the columns and starts it. The worker (worker.server.ts) then commits one
 * chunk at a time. Each organization sees only its own runs.
 */

export class ImportError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export type ImportRunView = {
  id: string; filename: string | null; status: ImportRunStatus; targetKey: ImportTargetKey;
  list: { id: string; name: string } | null;
  totalRows: number; processed: number; inserted: number; duplicates: number; invalid: number; review: number;
  headers: string[]; mapping: ImportMapping; report: ImportReport | null; error: string | null;
  createdBy: string | null; createdAt: string; startedAt: string | null; finishedAt: string | null;
};

type RunRow = typeof importRuns.$inferSelect;

function view(run: RunRow, listName: string | null): ImportRunView {
  return {
    id: run.id, filename: run.filename, status: run.status, targetKey: run.targetKey,
    list: run.targetListId && listName ? { id: run.targetListId, name: listName } : null,
    totalRows: run.totalRows, processed: run.processed, inserted: run.inserted,
    duplicates: run.duplicates, invalid: run.invalid, review: run.review,
    headers: run.headers ?? [], mapping: (run.mapping && typeof run.mapping === "object" && !Array.isArray(run.mapping) ? run.mapping : {}) as ImportMapping,
    report: run.report ?? null, error: run.error, createdBy: run.createdBy,
    createdAt: run.createdAt.toISOString(), startedAt: run.startedAt?.toISOString() ?? null, finishedAt: run.finishedAt?.toISOString() ?? null,
  };
}

async function runWithList(id: string) {
  const [row] = await db.select({ run: importRuns, listName: leadLists.name }).from(importRuns)
    .leftJoin(leadLists, and(eq(leadLists.organizationId, importRuns.organizationId), eq(leadLists.id, importRuns.targetListId)))
    .where(and(inOrg(importRuns), eq(importRuns.id, id)));
  return row ?? null;
}

export async function customFieldsFor(target: ImportTargetKey): Promise<CustomField[]> {
  const entity = TARGETS[target].entity;
  if (!entity) return [];
  return (await listColumns(entity)).filter((column) => !column.isCore).map((column) => ({ key: column.key, label: column.name, type: column.type }));
}

export type UploadResult = {
  run: ImportRunView;
  preview: string[][];
  suggestions: Record<ImportTargetKey, ImportMapping>;
  customFields: Record<ImportTargetKey, CustomField[]>;
  duplicateOf: { id: string; filename: string | null; createdAt: string; status: ImportRunStatus } | null;
};

/** Parses and stores an upload; nothing is imported yet. */
export async function createImportRun(file: { name: string; buffer: ArrayBuffer }, createdBy: string | null): Promise<UploadResult> {
  const parsed = parseImportFile(file.buffer);
  const organizationId = currentOrganizationId();
  const [previous] = await db.select().from(importRuns)
    .where(and(inOrg(importRuns), eq(importRuns.fileHash, parsed.hash), notInArray(importRuns.status, ["uploaded", "cancelled"])))
    .orderBy(desc(importRuns.createdAt)).limit(1);
  const run = await db.transaction(async (tx) => {
    const [created] = await tx.insert(importRuns).values({
      organizationId, source: "file", destination: "database", filename: file.name.slice(0, 255), mapping: {},
      status: "uploaded", totalRows: parsed.rows.length, fileHash: parsed.hash, fileSize: parsed.size, headers: parsed.headers, createdBy,
    }).returning();
    const bounds = chunkBounds(parsed.rows.length);
    for (let i = 0; i < bounds.length; i += 20) {
      await tx.insert(importChunks).values(bounds.slice(i, i + 20).map(({ chunk, start, end }) => ({
        organizationId, runId: created.id, chunkNumber: chunk, startRow: start, endRow: end, rows: parsed.rows.slice(start, end),
      })));
    }
    return created;
  });
  const targets = Object.keys(TARGETS) as ImportTargetKey[];
  const customFields = Object.fromEntries(await Promise.all(targets.map(async (t) => [t, await customFieldsFor(t)] as const))) as Record<ImportTargetKey, CustomField[]>;
  return {
    run: view(run, null),
    preview: parsed.rows.slice(0, 5),
    suggestions: Object.fromEntries(targets.map((t) => [t, suggestMapping(parsed.headers, t, customFields[t])])) as Record<ImportTargetKey, ImportMapping>,
    customFields,
    duplicateOf: previous ? { id: previous.id, filename: previous.filename, createdAt: previous.createdAt.toISOString(), status: previous.status } : null,
  };
}

export type StartInput = { target: unknown; mapping: unknown; list?: { id?: unknown; name?: unknown } | null };

/** Fixes the mapping and target, and queues the run for the worker. */
export async function startImportRun(id: string, input: StartInput, actor: string | null): Promise<ImportRunView> {
  if (!isImportTarget(input.target)) throw new ImportError("Choose what to import into");
  const target = input.target;
  const mapping = parseMapping(input.mapping);
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(importRuns).where(and(inOrg(importRuns), eq(importRuns.id, id))).for("update");
    if (!run) throw new ImportError("Import not found", 404);
    if (run.status !== "uploaded") throw new ImportError("This import has already started");
    const problem = mappingProblem(mapping, target, run.headers?.length ?? 0, await customFieldsFor(target));
    if (problem) throw new ImportError(problem);
    let listId: string | null = null;
    if (input.list && (input.list.id || input.list.name)) {
      if (target !== "leads") throw new ImportError("Only leads can be added to a list");
      if (typeof input.list.id === "string" && input.list.id) {
        if (!await getLeadList(input.list.id, tx)) throw new ImportError("List not found", 404);
        listId = input.list.id;
      } else {
        const source = /\.csv$/i.test(run.filename ?? "") ? "csv" : "excel";
        listId = (await findOrCreateLeadList(tx, input.list.name, source, actor)).id;
      }
    }
    const [updated] = await tx.update(importRuns).set({
      status: "queued", targetKey: target, mapping, targetListId: listId, updatedAt: new Date(),
    }).where(and(inOrg(importRuns), eq(importRuns.id, id))).returning();
    return view(updated, null);
  }).then(async (run) => (await getImportRun(run.id))!);
}

function parseMapping(value: unknown): ImportMapping {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ImportError("Map at least one column");
  const out: ImportMapping = {};
  for (const [key, index] of Object.entries(value)) {
    if (typeof index !== "number" || !Number.isInteger(index)) throw new ImportError(`Column for ${key} is not a column number`);
    out[key] = index;
  }
  if (!Object.keys(out).length) throw new ImportError("Map at least one column");
  return out;
}

/** Stops a run: chunks not yet committed are dropped; what was committed stays. */
export async function cancelImportRun(id: string): Promise<ImportRunView> {
  const rows = await db.update(importRuns).set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
    .where(and(inOrg(importRuns), eq(importRuns.id, id), inArray(importRuns.status, ["uploaded", "queued", "running"])))
    .returning({ id: importRuns.id });
  if (rows.length) {
    await db.update(importChunks).set({ rows: null, updatedAt: new Date() })
      .where(and(inOrg(importChunks), eq(importChunks.runId, id), ne(importChunks.status, "running")));
  }
  const run = await getImportRun(id);
  if (!run) throw new ImportError("Import not found", 404);
  return run;
}

export async function getImportRun(id: string): Promise<ImportRunView | null> {
  const row = await runWithList(id);
  return row ? view(row.run, row.listName) : null;
}

/** The organization's recent background imports (newest first). */
export async function listImportRuns(limit = 20): Promise<ImportRunView[]> {
  const rows = await db.select({ run: importRuns, listName: leadLists.name }).from(importRuns)
    .leftJoin(leadLists, and(eq(leadLists.organizationId, importRuns.organizationId), eq(leadLists.id, importRuns.targetListId)))
    .where(and(inOrg(importRuns), sql`${importRuns.fileHash} is not null`))
    .orderBy(desc(importRuns.createdAt)).limit(Math.min(Math.max(limit, 1), 100));
  return rows.map(({ run, listName }) => view(run, listName));
}

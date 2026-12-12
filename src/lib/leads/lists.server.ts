import "server-only";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { leadListMemberships, leadLists, people, type LeadListAddedBy, type LeadListSource } from "./schema";

/**
 * Lead lists (plan §3.3): named audiences, per organization, unique by name
 * (case and outer spaces ignored). Membership is (list, person) once; adding
 * someone already in the list does nothing. Deleting a list removes its
 * memberships, never the people.
 */

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export class LeadListError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export type LeadListView = { id: string; name: string; description: string | null; source: LeadListSource; members: number; createdBy: string | null; createdAt: string };

const cleanName = (name: unknown) => {
  const value = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
  if (!value) throw new LeadListError("A list needs a name");
  if (value.length > 200) throw new LeadListError("A list name is at most 200 characters");
  return value;
};

const isUniqueViolation = (error: unknown) => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === "23505" || e?.cause?.code === "23505";
};

export async function listLeadLists(): Promise<LeadListView[]> {
  const rows = await db.select({
    list: leadLists,
    members: sql<number>`(select count(*)::int from ${leadListMemberships} m where m.organization_id = "lead_lists"."organization_id" and m.list_id = "lead_lists"."id")`,
  }).from(leadLists).where(inOrg(leadLists)).orderBy(asc(sql`lower(${leadLists.name})`));
  return rows.map(({ list, members }) => ({
    id: list.id, name: list.name, description: list.description, source: list.source, members, createdBy: list.createdBy, createdAt: list.createdAt.toISOString(),
  }));
}

export async function getLeadList(id: string, tx: Executor = db) {
  const [row] = await tx.select().from(leadLists).where(and(inOrg(leadLists), eq(leadLists.id, id)));
  return row ?? null;
}

export async function createLeadList(input: { name: unknown; description?: unknown; source?: LeadListSource; createdBy?: string | null }, tx: Executor = db) {
  const name = cleanName(input.name);
  try {
    const [row] = await tx.insert(leadLists).values({
      organizationId: currentOrganizationId(), name,
      description: typeof input.description === "string" ? input.description.trim() || null : null,
      source: input.source ?? "manual", createdBy: input.createdBy ?? null,
    }).returning();
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw new LeadListError(`A list named "${name}" already exists`, 409);
    throw error;
  }
}

/** The list with this name, made if missing (imports name a list that may already exist). */
export async function findOrCreateLeadList(tx: Executor, name: unknown, source: LeadListSource, createdBy: string | null) {
  const clean = cleanName(name);
  await tx.insert(leadLists).values({ organizationId: currentOrganizationId(), name: clean, source, createdBy })
    .onConflictDoNothing();
  const [row] = await tx.select().from(leadLists)
    .where(and(inOrg(leadLists), sql`lower(btrim(${leadLists.name})) = lower(${clean})`));
  if (!row) throw new LeadListError("The list could not be created");
  return row;
}

export async function updateLeadList(id: string, input: { name?: unknown; description?: unknown }) {
  const patch: Partial<typeof leadLists.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = cleanName(input.name);
  if (input.description !== undefined) patch.description = typeof input.description === "string" ? input.description.trim() || null : null;
  try {
    const [row] = await db.update(leadLists).set(patch).where(and(inOrg(leadLists), eq(leadLists.id, id))).returning();
    if (!row) throw new LeadListError("List not found", 404);
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw new LeadListError(`A list named "${patch.name}" already exists`, 409);
    throw error;
  }
}

export async function deleteLeadList(id: string) {
  const rows = await db.delete(leadLists).where(and(inOrg(leadLists), eq(leadLists.id, id))).returning({ id: leadLists.id });
  if (!rows.length) throw new LeadListError("List not found", 404);
}

/** Adds people (of this organization) to a list; returns how many were new to it. */
export async function addToLeadList(listId: string, personIds: string[], addedBy: { type: LeadListAddedBy; ref?: string | null; importRunId?: string | null }, tx: Executor = db): Promise<number> {
  if (!await getLeadList(listId, tx)) throw new LeadListError("List not found", 404);
  const ids = [...new Set(personIds)];
  if (!ids.length) return 0;
  const known = await tx.select({ id: people.id }).from(people).where(and(inOrg(people), inArray(people.id, ids)));
  if (!known.length) return 0;
  const inserted = await tx.insert(leadListMemberships).values(known.map(({ id }) => ({
    organizationId: currentOrganizationId(), listId, personId: id,
    addedByType: addedBy.type, addedBy: addedBy.ref ?? null, importRunId: addedBy.importRunId ?? null,
  }))).onConflictDoNothing().returning({ id: leadListMemberships.id });
  return inserted.length;
}

export async function removeFromLeadList(listId: string, personIds: string[], tx: Executor = db): Promise<number> {
  if (!personIds.length) return 0;
  const removed = await tx.delete(leadListMemberships)
    .where(and(inOrg(leadListMemberships), eq(leadListMemberships.listId, listId), inArray(leadListMemberships.personId, personIds)))
    .returning({ id: leadListMemberships.id });
  return removed.length;
}

/** List ids per person. */
export async function listIdsForPeople(personIds: string[], tx: Executor = db): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!personIds.length) return out;
  const rows = await tx.select({ personId: leadListMemberships.personId, listId: leadListMemberships.listId }).from(leadListMemberships)
    .where(and(inOrg(leadListMemberships), inArray(leadListMemberships.personId, personIds)));
  for (const row of rows) out.set(row.personId, [...(out.get(row.personId) ?? []), row.listId]);
  return out;
}

/** Makes a person's lists exactly `listIds` (from Baserow's Leads "Lead Lists"); ids not of this organization are ignored. */
export async function setPersonLists(personId: string, listIds: string[], addedBy: { type: LeadListAddedBy; ref?: string | null }, tx: Executor = db) {
  const wanted = new Set(listIds);
  const valid = wanted.size ? new Set((await tx.select({ id: leadLists.id }).from(leadLists).where(and(inOrg(leadLists), inArray(leadLists.id, [...wanted])))).map((r) => r.id)) : new Set<string>();
  const current = new Set((await listIdsForPeople([personId], tx)).get(personId) ?? []);
  for (const id of valid) if (!current.has(id)) await addToLeadList(id, [personId], addedBy, tx);
  for (const id of current) if (!wanted.has(id)) await removeFromLeadList(id, [personId], tx);
  return { unknown: [...wanted].filter((id) => !valid.has(id)) };
}

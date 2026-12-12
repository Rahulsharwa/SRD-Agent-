/**
 * Removes test organizations completely, through the same deletion the
 * offboarding job uses (src/lib/offboarding: every table reached by a foreign
 * key, children first, enforcement on). Unlike a hand-written list run with
 * `session_replication_role = replica`, it cannot miss a table or leave rows
 * whose parent is gone (which makes a backup of the database unrestorable).
 */
export async function cleanupOrganizations(organizationIds: string[]): Promise<void> {
  const { inArray } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { tenantDeletionJobs } = await import("@/lib/offboarding/schema");
  const { deleteOrganizationRows } = await import("@/lib/offboarding/jobs.server");
  if (!organizationIds.length) return;
  const present = (await db.select({ id: organizations.id }).from(organizations).where(inArray(organizations.id, organizationIds))).map((o) => o.id);
  for (const id of present) {
    try {
      await deleteOrganizationRows(id);
    } catch (error) {
      console.error(`cleanup of organization ${id} failed: ${error instanceof Error ? error.message : error}`);
    }
  }
  await db.delete(tenantDeletionJobs).where(inArray(tenantDeletionJobs.organizationId, organizationIds));
}

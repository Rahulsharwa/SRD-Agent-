import "server-only";

import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { organizationProfileVersions as versions } from "./schema";
import { blankProfile, type OrganizationProfile, type ProfileRevision } from "./profile";

export class ProfileConflict extends Error {}

function revision(row: typeof versions.$inferSelect): ProfileRevision {
  return { version: row.version, profile: { ...row.profile, sales: { ...blankProfile().sales, ...row.profile.sales } }, approvedAt: row.approvedAt.toISOString() };
}

/** Learns only from explicitly approved versions. Workers can pin a revision by ID. */
export async function approvedOrganizationProfile(version?: number) {
  const condition = version === undefined ? inOrg(versions) : and(inOrg(versions), eq(versions.version, version));
  const [row] = await db.select().from(versions).where(condition).orderBy(desc(versions.version)).limit(1);
  return row ? revision(row) : null;
}

export async function organizationProfileHistory() {
  const rows = await db.select({ version: versions.version, approvedAt: versions.approvedAt })
    .from(versions).where(inOrg(versions)).orderBy(desc(versions.version)).limit(30);
  return rows.map(({ version, approvedAt }) => ({ version, approvedAt: approvedAt.toISOString() }));
}

export async function approveOrganizationProfile(profile: OrganizationProfile, baseVersion: number, userId: string) {
  const current = await approvedOrganizationProfile();
  if ((current?.version ?? 0) !== baseVersion) {
    throw new ProfileConflict("Someone approved a new version. Reload before saving.");
  }
  const [row] = await db.insert(versions).values({
    organizationId: currentOrganizationId(), version: baseVersion + 1, profile, approvedBy: userId,
  }).onConflictDoNothing().returning();
  if (!row) throw new ProfileConflict("Someone approved a new version. Reload before saving.");
  return revision(row);
}

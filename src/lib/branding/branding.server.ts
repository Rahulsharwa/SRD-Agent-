import "server-only";

import { eq } from "drizzle-orm";
import { organizations } from "@/lib/auth/schema";
import { db } from "@/lib/db";
import {
  mergeBrandingIntoMetadata,
  readBrandingSettings,
  resolveBranding,
  type Branding,
  type BrandingSettings,
} from "./branding";
import { productName } from "./product";

/**
 * Reading and saving an organization's branding. Every read is by the
 * organization id of the caller's own scope (session, invitation or job) —
 * never by a value from a request body — so one organization's branding
 * cannot reach another's pages.
 */

/**
 * Branding of one organization (the neutral default if it does not exist).
 *
 * Deliberately not cached per process: in a production build the API route
 * that saves and the pages that render load separate copies of this module,
 * so a save could not clear the pages' copy and a changed brand showed late.
 * Pages read it once per request (`getActiveBranding` is React-cached), one
 * primary-key lookup beside the membership check every page already makes.
 */
export async function getOrganizationBranding(organizationId: string): Promise<Branding> {
  const [row] = await db
    .select({ logo: organizations.logo, metadata: organizations.metadata })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return resolveBranding(row ?? null, productName());
}

/** The stored settings, for the Branding form. */
export async function getOrganizationBrandingSettings(organizationId: string): Promise<BrandingSettings> {
  const [row] = await db
    .select({ metadata: organizations.metadata })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return readBrandingSettings(row?.metadata ?? null);
}

export class BrandingSaveError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BrandingSaveError";
  }
}

/**
 * Replace the organization's branding settings. One transaction holding the
 * row lock: the metadata is read, only its `branding` key replaced and
 * written back, so a concurrent save cannot interleave and every other key
 * (`initial` above all) is kept. Metadata that is not a JSON object is left
 * untouched and the save refused.
 */
export async function saveOrganizationBranding(organizationId: string, settings: BrandingSettings): Promise<BrandingSettings> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ metadata: organizations.metadata })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for("update")
      .limit(1);
    if (!row) throw new BrandingSaveError("Organization not found", 404);
    let next: string;
    try {
      next = mergeBrandingIntoMetadata(row.metadata, settings);
    } catch {
      throw new BrandingSaveError("This organization's settings could not be read, so branding was not saved.", 409);
    }
    await tx.update(organizations).set({ metadata: next }).where(eq(organizations.id, organizationId));
  });
  return getOrganizationBrandingSettings(organizationId);
}


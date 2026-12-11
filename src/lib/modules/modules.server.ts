import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { MODULE_KEYS, normalizeModules, type ModuleKey, type ModuleState } from "./modules";
import { organizationModules } from "./schema";

/** The current organization's modules (defaults where it set nothing). */
export async function organizationModuleState(): Promise<ModuleState> {
  const [row] = await db
    .select({ modules: organizationModules.modules })
    .from(organizationModules)
    .where(eq(organizationModules.organizationId, currentOrganizationId()))
    .limit(1);
  return normalizeModules(row?.modules);
}

export async function isModuleEnabled(key: ModuleKey): Promise<boolean> {
  return (await organizationModuleState())[key];
}

/** Turns modules on or off for the current organization; returns the new state. */
export async function setOrganizationModules(changes: Partial<ModuleState>, actor: string): Promise<ModuleState> {
  const patch: Record<string, boolean> = {};
  for (const key of MODULE_KEYS) if (typeof changes[key] === "boolean") patch[key] = changes[key] as boolean;
  const organizationId = currentOrganizationId();
  const [row] = await db
    .insert(organizationModules)
    .values({ organizationId, modules: patch, updatedBy: actor })
    .onConflictDoUpdate({
      target: organizationModules.organizationId,
      set: { modules: sql`${organizationModules.modules} || ${JSON.stringify(patch)}::jsonb`, updatedBy: actor, updatedAt: new Date() },
    })
    .returning({ modules: organizationModules.modules });
  return normalizeModules(row?.modules);
}

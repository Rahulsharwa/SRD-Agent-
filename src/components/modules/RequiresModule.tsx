import type { ReactNode } from "react";

import { requirePageOrgContext } from "@/lib/auth/context";
import type { ModuleKey } from "@/lib/modules/modules";
import { isModuleEnabled } from "@/lib/modules/modules.server";
import { runInOrganization } from "@/lib/tenancy/scope";
import { ModuleOffPrompt } from "./ModuleOffPrompt";

/**
 * Renders `children` while the organization has `module` turned on
 * (Settings → Organization → Modules), otherwise a "turned off" card. Reads
 * the database, so the segment using it must be dynamic.
 */
export async function RequiresModule({ module, children }: { module: ModuleKey; children: ReactNode }) {
  const ctx = await requirePageOrgContext();
  const enabled = await runInOrganization(ctx.organizationId, () => isModuleEnabled(module));
  return enabled ? <>{children}</> : <ModuleOffPrompt module={module} />;
}

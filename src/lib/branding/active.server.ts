import "server-only";

import { cache } from "react";
import { getOrgContext } from "@/lib/auth/context";
import { defaultBranding, type Branding } from "./branding";
import { getOrganizationBranding } from "./branding.server";
import { productName } from "./product";

/**
 * Branding for the page being rendered (layouts, metadata). Kept apart from
 * branding.server.ts because it needs the session (auth/context), and the
 * auth server itself reads organization branding for invitation emails.
 */

/**
 * The branding of the page being rendered: the signed-in person's active
 * organization, else the neutral default (signed out, no organization, or
 * any failure — branding never breaks a page). Once per render.
 */
export const getActiveBranding = cache(async (): Promise<Branding> => {
  try {
    const ctx = await getOrgContext();
    return ctx ? await getOrganizationBranding(ctx.organizationId) : defaultBranding(productName());
  } catch (error) {
    // Next's own control flow (a request-time API during prerendering, a
    // redirect) must pass through. Imported here: next/navigation does not
    // load under the test runner's react-server condition.
    const { unstable_rethrow } = await import("next/navigation");
    unstable_rethrow(error);
    console.error("[branding] falling back to the default:", error);
    return defaultBranding(productName());
  }
});

/** A section layout's tab titles under the active brand: "<page> · <section> · <brand>". */
export async function sectionTitle(section: string): Promise<{ default: string; template: string }> {
  const { name } = await getActiveBranding();
  return { default: `${section} · ${name}`, template: `%s · ${section} · ${name}` };
}

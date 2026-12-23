/**
 * The platform's own neutral name: what people see wherever no organization
 * is in context (sign-in, sign-up, password and verification emails) and in
 * an organization that has not set a display brand name.
 *
 * Change it with the PRODUCT_NAME environment variable (read at runtime, so
 * no rebuild); DEFAULT_PRODUCT_NAME is the fallback. Server code reads it
 * here; client components get it through BrandingProvider, never from env.
 */

export const DEFAULT_PRODUCT_NAME = "Growth Workspace";

const MAX_PRODUCT_NAME = 60;

export function productName(): string {
  const configured = process.env.PRODUCT_NAME?.trim();
  return configured && configured.length <= MAX_PRODUCT_NAME ? configured : DEFAULT_PRODUCT_NAME;
}

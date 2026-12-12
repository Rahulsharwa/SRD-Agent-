/**
 * Social Media's Baserow transport. The client itself is the shared one in
 * src/lib/baserow/client.ts (Phase 1 of docs/baserow-cloud/plan.md); these
 * names stay so existing Social code and tests read exactly as before.
 * Social keeps its own connection (`social-baserow`), registered in the
 * organization's Baserow connections as purpose "social".
 */
export {
  BaserowError,
  baserowClient as socialBaserow,
  baserowOriginOrThrow as socialBaserowOrigin,
  type BaserowAuth,
  type BaserowClient as SocialBaserow,
  type BaserowTableRef,
} from "@/lib/baserow/client";

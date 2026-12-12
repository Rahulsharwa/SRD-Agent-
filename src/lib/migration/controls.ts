/**
 * Operational kill switches used during the unified-People cutover.
 *
 * PEOPLE_MIGRATION_MODE is the master switch: it pauses every background
 * writer/outbound path below and blocks user-triggered campaign mutations,
 * while deliberately leaving inbound webhook routes available.
 *
 * The narrower PAUSE_* switches are useful for canary resume. Environment
 * values are read for every invocation instead of once at module load so
 * tests and runtimes with refreshable environment configuration see the
 * current value.
 */

type Environment = Record<string, string | undefined>;

export type MigrationControl =
  | "emailOutbound"
  | "linkedinOutbound"
  | "whatsappOutbound"
  | "crmAutoSend"
  | "crmFollowUpDrafts"
  | "linkedinResolution"
  | "linkedinSearch"
  | "gridWorker"
  | "aiCalling"
  | "baserowSync";

const CONTROL_ENV: Record<MigrationControl, string> = {
  emailOutbound: "PAUSE_EMAIL_OUTBOUND",
  linkedinOutbound: "PAUSE_LINKEDIN_OUTBOUND",
  whatsappOutbound: "PAUSE_WHATSAPP_OUTBOUND",
  /** Automatic CRM follow-ups (src/lib/crm/autoFollowUps.ts); drafts wait until it is lifted. */
  crmAutoSend: "PAUSE_CRM_AUTOSEND",
  /** Drafting the follow-ups reps scheduled once they come due (src/lib/crm/dueFollowUpDrafts.ts); no model calls while paused. */
  crmFollowUpDrafts: "PAUSE_CRM_FOLLOWUP_DRAFTS",
  linkedinResolution: "PAUSE_LINKEDIN_RESOLUTION",
  linkedinSearch: "PAUSE_LINKEDIN_SEARCH",
  gridWorker: "PAUSE_GRID_WORKER",
  /** AI calling campaigns (src/lib/calls/aiCampaigns/engine.ts): no new calls or messages; open ones still settle. */
  aiCalling: "PAUSE_AI_CALLING",
  /** Baserow sync (src/lib/baserow/sync/): nothing is written to Baserow and no webhook event is processed; both queues wait. */
  baserowSync: "PAUSE_BASEROW_SYNC",
};

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

export function enabled(value: string | undefined): boolean {
  return TRUE_VALUES.has(value?.trim().toLowerCase() ?? "");
}

export function isPeopleMigrationMode(env: Environment = process.env): boolean {
  return enabled(env.PEOPLE_MIGRATION_MODE);
}

/**
 * The recovery hold after a database restore (docs/baserow-cloud/plan.md §8):
 * while it is open nothing goes out. Its state lives in the database
 * (`recovery_holds`); src/lib/recovery/hold.server.ts reads it and sets it here,
 * so this module stays free of imports (the edge proxy loads it). RECOVERY_HOLD
 * holds too, for a restore started before the database can be written.
 */
let recoveryHoldOpen = false;

export function setRecoveryHoldOpen(open: boolean): void {
  recoveryHoldOpen = open;
}

export function isRecoveryHeld(env: Environment = process.env): boolean {
  return recoveryHoldOpen || enabled(env.RECOVERY_HOLD);
}

export function isMigrationControlPaused(
  control: MigrationControl,
  env: Environment = process.env,
): boolean {
  return isPeopleMigrationMode(env) || isRecoveryHeld(env) || enabled(env[CONTROL_ENV[control]]);
}

const BLOCKED_MUTATION_PREFIXES = [
  "/api/grid/tables/", // enrichment runs and grid-to-campaign enrollment
  "/api/linkedin/campaigns",
  "/api/linkedin/jobs",
  "/api/linkedin/leads",
  "/api/linkedin/messages/send",
  "/api/linkedin/search",
  "/api/outreach/campaigns",
  "/api/outreach/inbox/", // manual Email replies and draft approvals
  "/api/outreach/mailboxes/", // mailbox edits and test sends
  "/api/v1/campaigns", // the public API's lead imports and stops
] as const;

/**
 * Returns why a request must be rejected during migration mode, or null when
 * it is safe. Webhook and unsubscribe endpoints are intentionally absent.
 */
export function migrationMutationBlockReason(
  pathname: string,
  method: string,
  env: Environment = process.env,
): string | null {
  if (!isPeopleMigrationMode(env) && !enabled(env.PAUSE_CAMPAIGN_MUTATIONS)) return null;
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase())) return null;
  if (!BLOCKED_MUTATION_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return null;
  return "Unified People migration is in progress; campaign and outbound changes are temporarily paused.";
}

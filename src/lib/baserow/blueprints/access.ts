import { appendOnlySystemFields, bool, datetime, email, int, longText, select, systemFields, table, text, type Blueprint } from "./types";

/**
 * "AgentSDR Access" (admins only): a read-only mirror of connections, team
 * access, the workspace registry, sync health and the audit log. Written by
 * AgentSDR only; nothing here holds a secret (connections show a masked hint).
 */

export const PROVIDERS = ["OpenRouter", "Emailit", "Gmail", "Unipile", "Zernio", "Apify", "SignalHire", "EmailVerify", "Apollo", "Langfuse", "Cal.com", "Cloudflare R2", "GoLogin", "Baserow", "Other"] as const;

const push = { direction: "push", customerCreates: "no" } as const;

export const accessBlueprint: Blueprint = {
  purpose: "access",
  version: "1",
  workspaceName: "AgentSDR Access",
  databaseName: "Access",
  fixable: true,
  tables: [
    table("Connections", push, [
      text("Name"),
      select("Provider", PROVIDERS),
      text("Purpose"),
      select("Key Type", ["API key", "Token", "Webhook secret", "Service account", "OAuth", "Login"]),
      text("Key Hint"),
      select("Status", ["Connected", "Failing", "Rotating", "Revoked", "Not connected"]),
      bool("Default"),
      datetime("Last Checked At"),
      longText("Last Check Result"),
      int("Key Version"),
      datetime("Last Rotated At"),
      text("Connected By"),
      ...systemFields(),
    ]),
    table("Team Access", { ...push, note: "one row per person and workspace" }, [
      text("Access"),
      text("Person ID"),
      text("Person Name"),
      email("Email"),
      select("AgentSDR Role", ["Owner", "Admin", "Member"]),
      text("Workspace Name"),
      int("Workspace ID"),
      select("Workspace Role", ["Admin", "Builder", "Editor", "Commenter", "Viewer", "No access"]),
      select("Status", ["Active", "Invited", "Removed"]),
      text("Granted By"),
      datetime("Granted At"),
      ...systemFields(),
    ]),
    table("Workspace Registry", push, [
      text("Workspace"),
      select("Purpose", ["Access", "Leads & CRM", "Campaigns & Analytics", "Social Media", "Other"]),
      text("Connection"),
      int("Workspace ID"),
      int("Database ID"),
      text("Blueprint Version"),
      select("Structure Status", ["OK", "Missing fields", "Broken", "Not checked"]),
      datetime("Last Structure Check"),
      select("Sync Status", ["Synced", "Behind", "Paused", "Failing"]),
      datetime("Last Synced At"),
      int("Rows Used"),
      int("Row Limit"),
      longText("Notes"),
      ...systemFields(),
    ]),
    table("Sync Health", { ...push, note: "one row per synced table" }, [
      text("Table"),
      text("Workspace"),
      select("Status", ["Healthy", "Behind", "Blocked", "Conflicts", "Failing"]),
      int("Pending"),
      int("Blocked"),
      int("Conflicts"),
      int("Dead Letters"),
      datetime("Oldest Pending At"),
      datetime("Last Reconciled At"),
      longText("Last Error"),
      ...systemFields(),
    ]),
    table("Audit Log", push, [
      text("Event"),
      datetime("At"),
      text("Actor"),
      text("Action"),
      text("Target Type"),
      text("Target ID"),
      text("Workspace"),
      longText("Details"),
      ...appendOnlySystemFields(),
    ]),
  ],
};

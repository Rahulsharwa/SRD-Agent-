/** Every signed-in page. `[id]` routes are reached from the first link on their list page. */
export const PAGES = [
  "/", "/agent-workflows", "/analytics", "/analytics/api-usage", "/analytics/social",
  "/crm", "/crm/actions", "/crm/pipeline", "/crm/sequences",
  "/imported-leads", "/lead-discovery", "/lead-discovery/campaigns", "/lead-discovery/campaigns/new", "/lead-discovery/saved-searches",
  "/leads", "/meetings", "/onboarding",
  "/outreach/campaigns", "/outreach/campaigns/new", "/outreach/emailit", "/outreach/inbox", "/outreach/notes", "/outreach/tasks",
  "/settings", "/settings/agent-models", "/settings/ai", "/settings/ai-assistants", "/settings/ai-workflows", "/settings/api-keys",
  "/settings/api-usage", "/settings/appearance", "/settings/columns", "/settings/data-sources/baserow", "/settings/data-sources/baserow-workspaces",
  "/settings/email-accounts", "/settings/email-connection", "/settings/email-providers", "/settings/email-rules", "/settings/initial-outreach",
  "/settings/instructions", "/settings/integration-overview", "/settings/knowledge", "/settings/lead-categories", "/settings/members",
  "/settings/monitoring", "/settings/organization", "/settings/organization-intelligence", "/settings/scheduling", "/settings/social-media",
  "/settings/teams", "/settings/tools", "/social", "/social/posts", "/social/schedule", "/tables",
];

/** Detail pages: [list page, link prefix]. */
export const DETAIL_PAGES: Array<[string, RegExp]> = [
  ["/crm", /^\/crm\/records\/[^/]+$/],
  ["/crm/sequences", /^\/crm\/sequences\/[^/]+$/],
  ["/imported-leads", /^\/imported-leads\/[^/]+$/],
  ["/lead-discovery/campaigns", /^\/lead-discovery\/campaigns\/(?!new)[^/]+$/],
  ["/outreach/campaigns", /^\/outreach\/campaigns\/(?!new)[^/]+$/],
  ["/tables", /^\/tables\/[^/]+$/],
];

export const PUBLIC_PAGES = ["/sign-in", "/sign-up", "/login", "/forgot-password", "/reset-password", "/unsubscribe"];

export const BUILDER_STEPS = ["setup", "audience", "brief", "sequence", "preview", "review"] as const;

/** The IMTEX campaign from the QA report, in the QA organization. */
export const IMTEX = process.env.QA_CAMPAIGN_ID ?? "7b642c17-6f20-4d04-b4b2-648132f30277";

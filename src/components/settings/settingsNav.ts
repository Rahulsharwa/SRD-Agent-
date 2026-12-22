import {
  RiBookOpenLine,
  RiBuilding2Line,
  RiCpuLine,
  RiDatabase2Line,
  RiFlowChart,
  RiEqualizerLine,
  RiGroupLine,
  RiShareLine,
  RiKey2Line,
  RiRobot2Line,
  RiTeamLine,
  RiLayoutColumnLine,
  RiMailLine,
  RiPlugLine,
  RiPaletteLine,
  RiPriceTag3Line,
  RiPulseLine,
  RiQuillPenLine,
  type RemixiconComponentType,
} from "@remixicon/react";


export type SettingsTab = { href: string; label: string; icon: RemixiconComponentType };

/** A row in the settings rail. With `tabs`, it opens the first and stays active on any of them. */
export type SettingsNavItem = SettingsTab & { tabs?: SettingsTab[] };

/** Every page a row covers: itself, or its tabs. */
export function itemPages(item: SettingsNavItem): SettingsTab[] {
  return item.tabs ?? [item];
}

/**
 * Every settings screen in the app. Each is its own route under /settings;
 * the pages they replaced redirect here (next.config.ts).
 */
export const SETTINGS_NAV: { label: string; items: SettingsNavItem[] }[] = [
  {
    label: "Organization",
    items: [
      { href: "/settings/organization", label: "General", icon: RiBuilding2Line },
      { href: "/settings/organization-intelligence", label: "Organization intelligence", icon: RiBuilding2Line },
      { href: "/settings/members", label: "Members", icon: RiGroupLine },
      { href: "/settings/teams", label: "Teams", icon: RiTeamLine },
      { href: "/settings/api-keys", label: "API keys", icon: RiKey2Line },
      { href: "/settings/ai-assistants", label: "AI assistants", icon: RiRobot2Line },
    ],
  },
  // Each channel is one row here; its pages — the connected accounts, the
  // integration it runs on, its sending rules (src/lib/channels/rules.ts) —
  // are tabs across the top of the section (SettingsShell).
  {
    label: "Channels",
    items: [
      {
        href: "/settings/email-accounts",
        label: "Email",
        icon: RiMailLine,
        tabs: [
          { href: "/settings/email-accounts", label: "Mailboxes", icon: RiMailLine },
          { href: "/settings/email-connection", label: "Connection", icon: RiPlugLine },
          { href: "/settings/email-providers", label: "Providers", icon: RiPlugLine },
          { href: "/settings/initial-outreach", label: "Initial outreach", icon: RiEqualizerLine },
          { href: "/settings/email-rules", label: "Sending rules", icon: RiEqualizerLine },
        ],
      },
      { href: "/settings/social-media", label: "Social Media", icon: RiShareLine },
    ],
  },
  {
    label: "AI",
    items: [
      { href: "/settings/instructions", label: "Instructions", icon: RiQuillPenLine },
      { href: "/settings/knowledge", label: "Knowledge", icon: RiBookOpenLine },
      { href: "/settings/ai", label: "AI provider", icon: RiCpuLine },
      { href: "/settings/agent-models", label: "AI models", icon: RiCpuLine },
      { href: "/settings/ai-workflows", label: "Visual workflow drafts", icon: RiFlowChart },
    ],
  },
  {
    label: "CRM & leads",
    items: [
      { href: "/settings/lead-categories", label: "Lead categories", icon: RiPriceTag3Line },
      { href: "/settings/columns", label: "Lead columns", icon: RiLayoutColumnLine },
    ],
  },
  {
    label: "Integrations",
    items: [
      { href: "/settings/integration-overview", label: "Connections overview", icon: RiPlugLine },
      { href: "/settings/tools", label: "Tools", icon: RiPlugLine },
      { href: "/settings/api-usage", label: "API usage and cost", icon: RiEqualizerLine },
      { href: "/settings/monitoring", label: "Monitoring", icon: RiPulseLine },
      {
        href: "/settings/data-sources/baserow-workspaces",
        label: "Data sources",
        icon: RiDatabase2Line,
        tabs: [
          { href: "/settings/data-sources/baserow-workspaces", label: "Baserow", icon: RiDatabase2Line },
          { href: "/settings/data-sources/baserow", label: "Imported Leads table", icon: RiDatabase2Line },
        ],
      },
    ],
  },
  {
    label: "Preferences",
    items: [{ href: "/settings/appearance", label: "Appearance", icon: RiPaletteLine }],
  },
];

/** Where "Settings" opens. */
export const SETTINGS_HOME = SETTINGS_NAV[0].items[0].href;



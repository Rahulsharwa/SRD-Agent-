import {
  RiApps2Line,
  RiBookOpenLine,
  RiBuilding2Line,
  RiCpuLine,
  RiDatabase2Line,
  RiFlowChart,
  RiEqualizerLine,
  RiFilter3Line,
  RiGlobalLine,
  RiGroupLine,
  RiShareLine,
  RiKey2Line,
  RiRobot2Line,
  RiTeamLine,
  RiLayoutColumnLine,
  RiLinkedinBoxLine,
  RiMailLine,
  RiPhoneLine,
  RiPlugLine,
  RiPaletteLine,
  RiPriceTag3Line,
  RiQuillPenLine,
  RiWhatsappLine,
  type RemixiconComponentType,
} from "@remixicon/react";

import { isPathVisible, type ModuleState } from "@/lib/modules/modules";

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
      { href: "/settings/organization-intelligence", label: "Organization Intelligence", icon: RiBuilding2Line },
      { href: "/settings/members", label: "Members", icon: RiGroupLine },
      { href: "/settings/modules", label: "Modules", icon: RiApps2Line },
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
      {
        href: "/settings/linkedin-accounts",
        label: "LinkedIn",
        icon: RiLinkedinBoxLine,
        tabs: [
          { href: "/settings/linkedin-accounts", label: "Accounts", icon: RiLinkedinBoxLine },
          { href: "/settings/linkedin-connection", label: "Connection", icon: RiPlugLine },
          { href: "/settings/linkedin-rules", label: "Sending rules", icon: RiEqualizerLine },
        ],
      },
      {
        href: "/settings/whatsapp-accounts",
        label: "WhatsApp",
        icon: RiWhatsappLine,
        tabs: [
          { href: "/settings/whatsapp-accounts", label: "Numbers", icon: RiWhatsappLine },
          { href: "/settings/whatsapp-stations", label: "Calling numbers", icon: RiPhoneLine },
          { href: "/settings/whatsapp-connection", label: "Integrations", icon: RiPlugLine },
          { href: "/settings/whatsapp-rules", label: "Sending rules", icon: RiEqualizerLine },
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
      { href: "/settings/agent-models", label: "AI Models", icon: RiCpuLine },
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
      { href: "/settings/api-usage", label: "API Usage & Cost", icon: RiEqualizerLine },
      {
        href: "/settings/data-sources/baserow",
        label: "Data Sources",
        icon: RiDatabase2Line,
        tabs: [{ href: "/settings/data-sources/baserow", label: "Baserow", icon: RiDatabase2Line }],
      },
    ],
  },
  {
    label: "Preferences",
    items: [{ href: "/settings/appearance", label: "Appearance", icon: RiPaletteLine }],
  },
  // Prospecting (domain lists and qualification campaigns) is slated for
  // removal; it stays reachable here and its routes are unchanged.
  {
    label: "Legacy",
    items: [
      { href: "/domains", label: "Prospecting domains", icon: RiGlobalLine },
      { href: "/campaigns", label: "Qualification campaigns", icon: RiFilter3Line },
    ],
  },
];

/** Where "Settings" opens. */
export const SETTINGS_HOME = SETTINGS_NAV[0].items[0].href;


/**
 * The settings rail an organization sees: the sections of a hidden module
 * (src/lib/modules/modules.ts) are left out, along with any row whose tabs
 * all belong to one.
 */
export function visibleSettingsNav(modules: ModuleState): typeof SETTINGS_NAV {
  return SETTINGS_NAV.map((group) => ({
    ...group,
    items: group.items.flatMap((item): SettingsNavItem[] => {
      if (!item.tabs) return isPathVisible(item.href, modules) ? [item] : [];
      const tabs = item.tabs.filter((tab) => isPathVisible(tab.href, modules));
      if (!tabs.length) return [];
      return [tabs.length === item.tabs.length ? item : { ...item, href: tabs[0].href, tabs }];
    }),
  })).filter((group) => group.items.length);
}

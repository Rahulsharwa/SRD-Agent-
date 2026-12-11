import {
  RiListCheck,
  RiBarChartBoxLine,
  RiBookOpenLine,
  RiBuilding2Line,
  RiBugLine,
  RiLightbulbLine,
  RiShieldCheckLine,
  RiChat3Line,
  RiHistoryLine,
  RiInboxLine,
  RiLinkM,
  RiMegaphoneLine,
  RiChatSmile2Line,
  RiPhoneLine,
  RiSearchLine,
  RiSendPlaneLine,
  RiWebhookLine,
  RiCodeSSlashLine,
  RiGridLine,
  RiLinkedinBoxFill,
  RiMailFill,
  RiRouteLine,
  RiSettings3Line,
  RiShareLine,
  RiCalendarScheduleLine,
  RiArticleLine,
  RiTimeLine,
  RiTodoLine,
  RiUserSearchLine,
  RiWhatsappFill,
  type RemixiconComponentType,
} from "@remixicon/react";
import { HUE } from "@/components/analytics/theme";
import { APP_VERSION, bugReportUrl, SUPPORT_LINKS } from "@/lib/support";
import { SETTINGS_HOME, SETTINGS_NAV, visibleSettingsNav } from "@/components/settings/settingsNav";
import { isPathVisible, type ModuleState } from "@/lib/modules/modules";

/**
 * The app's navigation, shared by the sidebar and the ⌘K palette.
 *
 * Shape: a few labelled sections of links and collapsible groups (one group
 * per outreach channel), plus footer entries pinned to the bottom. A link's
 * `match` lists extra path prefixes that should light it up (a record page
 * belongs to Action required when it is opened directly; see
 * `OPENED_FROM_PREFIXES`).
 */

/** Live counts from GET /api/nav/badges. */
export type NavBadges = {
  actionRequired: number;
  whatsappUnread: number;
  draftsAwaitingReview: number;
  /** Failing mailboxes + disconnected LinkedIn and WhatsApp accounts. */
  accountsNeedingAttention: number;
};
export type NavBadgeKey = keyof NavBadges;

export type NavLink = {
  kind: "link";
  href: string;
  label: string;
  icon: RemixiconComponentType;
  badge?: NavBadgeKey;
  /** "count" shows the number; "dot" only flags that something needs a look. */
  badgeStyle?: "count" | "dot";
  match?: string[];
  /** A fixed label beside the link, such as "Preview" for a module that still shows sample data. */
  tag?: string;
};

export type NavGroup = {
  kind: "group";
  id: string;
  label: string;
  icon: RemixiconComponentType;
  /** Channel identity colour for the group's icon (the Analytics channel colours). */
  color?: string;
  children: NavLink[];
  /** Closed until opened, unless it holds the current page. */
  defaultOpen?: boolean;
  /**
   * Children the sidebar fills in at runtime: "funnelViews" lists the
   * organization's saved Funnel views (the static children stand in until
   * they load, and are what the ⌘K palette offers).
   */
  dynamic?: "funnelViews";
};

export type NavEntry = NavLink | NavGroup;
export type NavSection = { label?: string; entries: NavEntry[] };

const link = (href: string, label: string, icon: RemixiconComponentType, extra: Partial<NavLink> = {}): NavLink => ({ kind: "link", href, label, icon, ...extra });

export const NAV_SECTIONS: NavSection[] = [
  {
    entries: [
      link("/analytics", "Analytics", RiBarChartBoxLine),
      link("/agent-workflows", "Agent Workflows", RiRouteLine),
      {
        kind: "group", id: "lead-discovery", label: "Lead Discovery", icon: RiSearchLine,
        children: [
          link("/lead-discovery", "Discovery overview", RiSearchLine),
          link("/lead-discovery/campaigns", "Discovery campaigns", RiListCheck),
          link("/lead-discovery/saved-searches", "Saved searches", RiHistoryLine, { tag: "Preview" }),
        ],
      },
    ],
  },
  {
    label: "CRM",
    entries: [
      link("/crm/actions", "Action required", RiTodoLine, { badge: "actionRequired", match: ["/crm/records"] }),
      {
        kind: "group",
        id: "funnel",
        label: "Funnel",
        icon: RiRouteLine,
        dynamic: "funnelViews",
        children: [link("/crm/pipeline", "Funnel", RiRouteLine)],
      },
      link("/leads", "Leads", RiUserSearchLine),
      link("/imported-leads", "Imported Leads CRM", RiUserSearchLine),
      link("/leads?tab=companies", "Companies", RiBuilding2Line),
      link("/meetings", "Meetings", RiTimeLine),
    link("/crm/sequences", "Sequences", RiTimeLine),
    ],
  },
  {
    label: "Outreach",
    entries: [
      {
        kind: "group",
        id: "email",
        label: "Email",
        icon: RiMailFill,
        color: HUE.orange,
        children: [
          link("/outreach/campaigns", "Campaigns", RiSendPlaneLine),
          link("/outreach/inbox", "Inbox", RiInboxLine),
          link("/outreach/emailit", "Email connections", RiLinkM),
        ],
      },
      {
        kind: "group",
        id: "linkedin",
        label: "LinkedIn",
        icon: RiLinkedinBoxFill,
        color: HUE.blue,
        children: [
          link("/linkedin/campaigns", "Campaigns", RiMegaphoneLine),
          link("/linkedin/messages", "Messages", RiChat3Line),
          link("/linkedin/search", "Search", RiSearchLine),
        ],
      },
      {
        kind: "group",
        id: "whatsapp",
        label: "WhatsApp",
        icon: RiWhatsappFill,
        color: HUE.green,
        children: [
          link("/whatsapp/campaigns", "Message campaigns", RiChatSmile2Line, { match: ["/whatsapp/"] }),
          link("/calling/campaigns", "Call campaigns", RiPhoneLine, { match: ["/calling/"] }),
          link("/calling/messages", "Messages", RiChat3Line, { badge: "whatsappUnread" }),
        ],
      },
    ],
  },
  {
    label: "Social Media",
    entries: [
      link("/social/posts", "Posts", RiArticleLine),
      link("/social/schedule", "Schedule & Auto Post", RiCalendarScheduleLine),
      link("/analytics/social", "Social analytics", RiShareLine),
    ],
  },
  {
    label: "Data",
    entries: [
      link("/tables", "Tables", RiGridLine),
    ],
  },
];

export const NAV_FOOTER: NavEntry[] = [
  {
    kind: "group",
    id: "developers",
    label: "Developers",
    icon: RiCodeSSlashLine,
    children: [
      link("/linkedin/connections", "Connections", RiLinkM),
      link("/linkedin/jobs", "Job history", RiHistoryLine),
      link("/linkedin/webhooks", "LinkedIn webhooks", RiWebhookLine),
    ],
  },
  link(SETTINGS_HOME, "Settings", RiSettings3Line, { match: ["/settings", "/domains", "/campaigns"], badge: "accountsNeedingAttention", badgeStyle: "dot" }),
];

/**
 * The entries an organization sees: links of a hidden module (LinkedIn,
 * WhatsApp; src/lib/modules/modules.ts) are dropped, and so is a group left
 * with no links.
 */
export function visibleEntries(entries: NavEntry[], modules: ModuleState): NavEntry[] {
  const out: NavEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "link") {
      if (isPathVisible(entry.href, modules)) out.push(entry);
      continue;
    }
    const children = entry.children.filter((child) => isPathVisible(child.href, modules));
    if (children.length) out.push(children.length === entry.children.length ? entry : { ...entry, children });
  }
  return out;
}

export function visibleSections(modules: ModuleState): NavSection[] {
  return NAV_SECTIONS.map((section) => ({ ...section, entries: visibleEntries(section.entries, modules) })).filter((section) => section.entries.length);
}

export function allLinks(): NavLink[] {
  const entries = [...NAV_SECTIONS.flatMap((s) => s.entries), ...NAV_FOOTER];
  return entries.flatMap((e) => (e.kind === "group" ? e.children : [e]));
}

/** The one link that owns `pathname`: the longest matching href or `match` prefix. */
/**
 * Pages that keep the section they were opened from lit: a CRM record opens
 * (often as a modal) from Action required, Leads, the Pipeline or an inbox,
 * and the sidebar should not jump to another item when it does.
 */
const OPENED_FROM_PREFIXES = ["/crm/records"];

/**
 * The sidebar item to light for `pathname`, given the one lit on the page
 * before it. A record page keeps the previous item; opened directly, it
 * falls back to its `match` (Action required).
 */
export function activeHrefFrom(pathname: string, previousHref: string | undefined): string | undefined {
  if (isOpenedFromPage(pathname) && previousHref) return previousHref;
  return activeHref(pathname);
}

/** Whether `pathname` is a page that takes its sidebar item from the page that opened it. */
export function isOpenedFromPage(pathname: string): boolean {
  return OPENED_FROM_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function activeHref(pathname: string): string | undefined {
  let best: { href: string; length: number } | undefined;
  for (const l of allLinks()) {
    for (const prefix of [l.href, ...(l.match ?? [])]) {
      const hit = pathname === prefix || pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
      if (hit && (!best || prefix.length > best.length)) best = { href: l.href, length: prefix.length };
    }
  }
  return best?.href;
}

/** Every destination for the ⌘K palette: nav pages, settings screens, and "create" shortcuts. */
export type PaletteItem = { href: string; label: string; group: string; icon: RemixiconComponentType; keywords?: string; /** Opens in a new tab instead of navigating in the app. */ external?: boolean };

/** Every palette destination; with `modules`, none of a hidden module. */
export function paletteItems(modules?: ModuleState): PaletteItem[] {
  const all = allPaletteItems(modules);
  return modules ? all.filter((item) => item.external || isPathVisible(item.href, modules)) : all;
}

function allPaletteItems(modules?: ModuleState): PaletteItem[] {
  const items: PaletteItem[] = [];
  for (const section of NAV_SECTIONS) {
    for (const e of section.entries) {
      if (e.kind === "link") items.push({ href: e.href, label: e.label, group: section.label ?? "Pages", icon: e.icon });
      // A runtime-filled group (the Funnel's views) is one destination here: its page.
      else if (e.dynamic) for (const c of e.children) items.push({ href: c.href, label: e.label, group: section.label ?? "Pages", icon: c.icon });
      else for (const c of e.children) items.push({ href: c.href, label: `${e.label} · ${c.label}`, group: section.label ?? "Pages", icon: c.icon });
    }
  }
  for (const e of NAV_FOOTER) {
    if (e.kind === "group") for (const c of e.children) items.push({ href: c.href, label: c.label, group: e.label, icon: c.icon });
  }
  for (const g of modules ? visibleSettingsNav(modules) : SETTINGS_NAV) {
    for (const s of g.items) {
      if (!s.tabs) items.push({ href: s.href, label: s.label, group: "Settings", icon: s.icon, keywords: g.label });
      else for (const t of s.tabs) items.push({ href: t.href, label: `${s.label} · ${t.label}`, group: "Settings", icon: t.icon, keywords: g.label });
    }
  }
  items.push(
    { href: "/outreach/campaigns/new", label: "New email campaign", group: "Create", icon: RiMailFill },
    { href: "/linkedin/campaigns/new", label: "New LinkedIn campaign", group: "Create", icon: RiLinkedinBoxFill },
  );
  items.push(
    { href: SUPPORT_LINKS.docs, label: "Documentation", group: "Help", icon: RiBookOpenLine, external: true },
    { href: bugReportUrl(APP_VERSION), label: "Report a bug", group: "Help", icon: RiBugLine, external: true },
    { href: SUPPORT_LINKS.featureRequest, label: "Request a feature", group: "Help", icon: RiLightbulbLine, external: true },
    { href: SUPPORT_LINKS.community, label: "Ask the community", group: "Help", icon: RiChat3Line, external: true },
    { href: SUPPORT_LINKS.security, label: "Report a security issue", group: "Help", icon: RiShieldCheckLine, external: true },
  );
  return items;
}

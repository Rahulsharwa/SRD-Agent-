/**
 * Optional product modules an organization can show or hide (Settings →
 * Organization → Modules). Client-safe: the sidebar, the ⌘K palette, the
 * Settings rail and the page layouts all read the same definitions.
 *
 * Hiding a module removes it from the interface: its navigation, its
 * Settings section and its pages (which show "turned off" instead). It
 * deletes nothing, and nothing changes in the database when it is turned
 * back on.
 */
export const MODULE_KEYS = ["linkedin", "whatsapp"] as const;
export type ModuleKey = (typeof MODULE_KEYS)[number];
export type ModuleState = Record<ModuleKey, boolean>;

export type ModuleInfo = {
  label: string;
  description: string;
  /** Path prefixes that belong to the module. A prefix ending in "-" matches any path starting with it. */
  paths: string[];
};

export const MODULES: Record<ModuleKey, ModuleInfo> = {
  linkedin: {
    label: "LinkedIn",
    description: "LinkedIn campaigns, messages, search, accounts and sending rules.",
    paths: ["/linkedin", "/settings/linkedin-"],
  },
  whatsapp: {
    label: "WhatsApp",
    description: "WhatsApp message and call campaigns, messages, numbers, calling numbers and sending rules.",
    paths: ["/whatsapp", "/calling", "/settings/whatsapp-"],
  },
};

/** Off until an organization turns them on. */
export const DEFAULT_MODULES: ModuleState = { linkedin: false, whatsapp: false };

/** A stored value (any shape) read as a complete state; unknown keys are dropped. */
export function normalizeModules(value: unknown): ModuleState {
  const stored = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const state = { ...DEFAULT_MODULES };
  for (const key of MODULE_KEYS) if (typeof stored[key] === "boolean") state[key] = stored[key] as boolean;
  return state;
}

function matches(pathname: string, prefix: string): boolean {
  if (prefix.endsWith("-")) return pathname.startsWith(prefix);
  return pathname === prefix || pathname.startsWith(`${prefix}/`) || pathname.startsWith(`${prefix}?`);
}

/** The module a path belongs to, if any. */
export function moduleForPath(pathname: string): ModuleKey | null {
  for (const key of MODULE_KEYS) if (MODULES[key].paths.some((prefix) => matches(pathname, prefix))) return key;
  return null;
}

/** Whether a link may be shown: it belongs to no module, or its module is on. */
export function isPathVisible(pathname: string, modules: ModuleState): boolean {
  const key = moduleForPath(pathname);
  return key === null || modules[key];
}

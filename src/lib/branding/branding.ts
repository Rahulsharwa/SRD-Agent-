/**
 * White-label branding: what each organization's own branded workspace
 * looks like, and the neutral identity shown when it has set none.
 *
 * Client-safe and pure (no database, no env): the server resolves an
 * organization's Branding (branding.server.ts) and hands it to the page;
 * client components read it from BrandingProvider, never from here directly.
 *
 * Where it is stored — no schema of its own:
 * - name and logo: `organizations.name` / `organizations.logo` (Better Auth's
 *   columns, edited under Settings → Organization → General)
 * - everything else: the `branding` key of `organizations.metadata` (a JSON
 *   text column), written only through PUT /api/organization/branding, which
 *   keeps every other key (notably `initial`, the platform operator flag).
 */

/** The fields an organization sets under Settings → Organization → Branding. */
export type BrandingSettings = {
  /** Shown in place of the product name: sidebar, browser tab, emails. */
  displayName: string | null;
  /** https URL of an image (.ico, .png or .svg) for the browser tab. */
  faviconUrl: string | null;
  /** #rrggbb — buttons, links and focus rings. */
  primaryColor: string | null;
  /** #rrggbb — the accent beside the primary (the brand tile when there is no logo). */
  secondaryColor: string | null;
  /** https URL of the organization's website (Help menu). */
  websiteUrl: string | null;
  /** Where the organization's people get help (Help menu). */
  supportEmail: string | null;
};

export const BRANDING_FIELDS = ["displayName", "faviconUrl", "primaryColor", "secondaryColor", "websiteUrl", "supportEmail"] as const satisfies readonly (keyof BrandingSettings)[];

export const EMPTY_BRANDING: BrandingSettings = {
  displayName: null,
  faviconUrl: null,
  primaryColor: null,
  secondaryColor: null,
  websiteUrl: null,
  supportEmail: null,
};

/** What a page renders: the organization's branding, or the neutral default where it set nothing. */
export type Branding = {
  /** The display brand name, else the product name. */
  name: string;
  /** The organization's logo (https), or null for the built-in icon. */
  logoUrl: string | null;
  /** The browser-tab icon: the favicon, else the logo, else the built-in icon. */
  faviconUrl: string;
  primaryColor: string | null;
  secondaryColor: string | null;
  websiteUrl: string | null;
  supportEmail: string | null;
  /** False for the neutral default (no organization, or nothing set). */
  custom: boolean;
};

/** The built-in neutral icon (public/icon.svg, public/apple-icon.png). */
export const DEFAULT_ICON_URL = "/icon.svg";
export const DEFAULT_APPLE_ICON_URL = "/apple-icon.png";

export const MAX_DISPLAY_NAME = 60;
const MAX_URL = 2048;
const MAX_EMAIL = 254;

/** Button text on the primary colour is white: it must read at WCAG AA (4.5:1). */
export const MIN_PRIMARY_CONTRAST = 4.5;

// ---------------------------------------------------------------------------
// Validation (one rule per field, used for input and again when reading)
// ---------------------------------------------------------------------------

type FieldResult = { ok: true; value: string | null } | { ok: false; error: string };

const HEX = /^#[0-9a-f]{6}$/i;
// A practical address check (one @, a dot in the domain, no spaces or angle brackets).
const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

function blank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

/** An absolute https URL, or null. Only https: a brand asset is fetched by every member's browser. */
export function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_URL || CONTROL.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function checkText(value: unknown): FieldResult {
  if (blank(value)) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, error: "Must be text." };
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (CONTROL.test(trimmed)) return { ok: false, error: "Contains characters that cannot be shown." };
  if (trimmed.length > MAX_DISPLAY_NAME) return { ok: false, error: `Keep it to ${MAX_DISPLAY_NAME} characters.` };
  return { ok: true, value: trimmed };
}

function checkUrl(value: unknown): FieldResult {
  if (blank(value)) return { ok: true, value: null };
  const url = safeHttpsUrl(value);
  return url ? { ok: true, value: url } : { ok: false, error: "Enter a full https:// address." };
}

function checkColor(value: unknown, minContrast: number | null): FieldResult {
  if (blank(value)) return { ok: true, value: null };
  if (typeof value !== "string" || !HEX.test(value.trim())) return { ok: false, error: "Use a hex colour such as #1f6feb." };
  const hex = value.trim().toLowerCase();
  if (minContrast !== null && contrastWithWhite(hex) < minContrast) {
    return { ok: false, error: "Too light for white button text. Choose a darker colour." };
  }
  return { ok: true, value: hex };
}

function checkEmail(value: unknown): FieldResult {
  if (blank(value)) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, error: "Enter an email address." };
  const trimmed = value.trim();
  if (trimmed.length > MAX_EMAIL || !EMAIL.test(trimmed)) return { ok: false, error: "Enter a valid email address." };
  return { ok: true, value: trimmed };
}

const CHECKS: Record<keyof BrandingSettings, (value: unknown) => FieldResult> = {
  displayName: checkText,
  faviconUrl: checkUrl,
  primaryColor: (value) => checkColor(value, MIN_PRIMARY_CONTRAST),
  secondaryColor: (value) => checkColor(value, null),
  websiteUrl: checkUrl,
  supportEmail: checkEmail,
};

export type BrandingInputResult =
  | { ok: true; value: BrandingSettings }
  | { ok: false; errors: Partial<Record<keyof BrandingSettings, string>> & { form?: string } };

/**
 * Validate a save request. The body is the complete set of fields: a field
 * left out or empty is cleared. Unknown keys are refused, so a typo cannot
 * silently drop a value.
 */
export function parseBrandingInput(input: unknown): BrandingInputResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, errors: { form: "Send the branding fields as a JSON object." } };
  }
  const unknownKeys = Object.keys(input).filter((key) => !(BRANDING_FIELDS as readonly string[]).includes(key));
  if (unknownKeys.length) return { ok: false, errors: { form: `Unknown field: ${unknownKeys.join(", ")}.` } };

  const record = input as Record<string, unknown>;
  const value: BrandingSettings = { ...EMPTY_BRANDING };
  const errors: Partial<Record<keyof BrandingSettings, string>> = {};
  for (const field of BRANDING_FIELDS) {
    const result = CHECKS[field](record[field]);
    if (result.ok) value[field] = result.value;
    else errors[field] = result.error;
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value };
}

// ---------------------------------------------------------------------------
// Reading what is stored
// ---------------------------------------------------------------------------

/**
 * `organizations.metadata` as an object, or null when it is empty. Throws
 * when it holds something other than a JSON object, so a writer never
 * replaces data it could not read.
 */
export function parseOrganizationMetadata(metadata: string | null | undefined): Record<string, unknown> | null {
  if (metadata === null || metadata === undefined || metadata.trim() === "") return null;
  const parsed: unknown = JSON.parse(metadata);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Organization metadata is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** The stored branding settings, each field re-checked; anything unreadable counts as unset. */
export function readBrandingSettings(metadata: string | null | undefined): BrandingSettings {
  let parsed: Record<string, unknown> | null;
  try {
    parsed = parseOrganizationMetadata(metadata);
  } catch {
    return { ...EMPTY_BRANDING };
  }
  const stored = parsed?.branding;
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return { ...EMPTY_BRANDING };
  const settings: BrandingSettings = { ...EMPTY_BRANDING };
  for (const field of BRANDING_FIELDS) {
    const result = CHECKS[field]((stored as Record<string, unknown>)[field]);
    if (result.ok) settings[field] = result.value;
  }
  return settings;
}

/**
 * The metadata JSON with `branding` replaced and every other key kept. Unset
 * fields are left out of what is stored; no fields set removes the key.
 */
export function mergeBrandingIntoMetadata(metadata: string | null | undefined, settings: BrandingSettings): string {
  const existing = parseOrganizationMetadata(metadata) ?? {};
  const stored = Object.fromEntries(BRANDING_FIELDS.filter((field) => settings[field] !== null).map((field) => [field, settings[field]]));
  const next: Record<string, unknown> = { ...existing };
  if (Object.keys(stored).length) next.branding = stored;
  else delete next.branding;
  return JSON.stringify(next);
}

// ---------------------------------------------------------------------------
// Resolving what a page shows
// ---------------------------------------------------------------------------

export type OrganizationBrandingSource = { logo: string | null; metadata: string | null };

/** The neutral identity: the product name and the built-in icon. */
export function defaultBranding(productName: string): Branding {
  return {
    name: productName,
    logoUrl: null,
    faviconUrl: DEFAULT_ICON_URL,
    primaryColor: null,
    secondaryColor: null,
    websiteUrl: null,
    supportEmail: null,
    custom: false,
  };
}

/** One organization's branding over the neutral default; null (no organization) is the default. */
export function resolveBranding(organization: OrganizationBrandingSource | null, productName: string): Branding {
  if (!organization) return defaultBranding(productName);
  const settings = readBrandingSettings(organization.metadata);
  const logoUrl = safeHttpsUrl(organization.logo);
  const custom = logoUrl !== null || BRANDING_FIELDS.some((field) => settings[field] !== null);
  return {
    name: settings.displayName ?? productName,
    logoUrl,
    faviconUrl: settings.faviconUrl ?? logoUrl ?? DEFAULT_ICON_URL,
    primaryColor: settings.primaryColor,
    secondaryColor: settings.secondaryColor,
    websiteUrl: settings.websiteUrl,
    supportEmail: settings.supportEmail,
    custom,
  };
}

// ---------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG contrast ratio of a #rrggbb colour against white. */
export function contrastWithWhite(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const luminance = 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
  return 1.05 / (luminance + 0.05);
}

/**
 * CSS that points the design system's primary tokens at the organization's
 * colours, in light and dark (the same selectors globals.css uses, one
 * element more specific so the order of style sheets does not matter).
 * Empty when no colour is set. Only validated #rrggbb values reach it.
 */
export function brandingCss(branding: Pick<Branding, "primaryColor" | "secondaryColor">): string {
  const primary = branding.primaryColor && HEX.test(branding.primaryColor) ? branding.primaryColor : null;
  const secondary = branding.secondaryColor && HEX.test(branding.secondaryColor) ? branding.secondaryColor : null;
  if (!primary && !secondary) return "";

  const light: string[] = [];
  const dark: string[] = [];
  if (primary) {
    const mix = (pct: number, other: string) => `color-mix(in oklab, ${primary} ${pct}%, ${other})`;
    const alpha = (pct: number) => `color-mix(in srgb, ${primary} ${pct}%, transparent)`;
    light.push(
      `--color-primary-base:${primary}`,
      `--color-primary-fill:${primary}`,
      `--color-primary-dark:${mix(70, "black")}`,
      `--color-primary-darker:${mix(82, "black")}`,
      `--color-primary-light:${mix(20, "white")}`,
      `--color-primary-lighter:${mix(10, "white")}`,
      `--color-primary-alpha-24:${alpha(24)}`,
      `--color-primary-alpha-16:${alpha(16)}`,
      `--color-primary-alpha-10:${alpha(10)}`,
    );
    // Dark mode lightens the base for text on dark surfaces and keeps fills at the brand colour.
    dark.push(
      `--color-primary-base:${mix(72, "white")}`,
      `--color-primary-fill:${primary}`,
      `--color-primary-light:${alpha(16)}`,
      `--color-primary-lighter:${alpha(10)}`,
    );
  }
  light.push(`--color-brand-secondary:${secondary ?? "var(--color-primary-base)"}`);

  const block = (selector: string, decls: string[]) => (decls.length ? `${selector}{${decls.join(";")}}` : "");
  return [
    block("html:root", light),
    block('@media (prefers-color-scheme: dark){html:root:not([data-theme="light"]):not(.light)', dark) + (dark.length ? "}" : ""),
    block("html .dark,html.dark", dark),
  ].join("");
}

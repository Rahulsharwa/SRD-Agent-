/**
 * Where people go for help, in one client-safe place so the app's Help menu
 * and the "How to connect" links agree. No imports.
 *
 * White-label: nothing here names a vendor. The platform's documentation
 * site is NEXT_PUBLIC_DOCS_URL (inlined at build; unset hides every docs
 * link), and each organization's own website and support email come from
 * its branding (src/lib/branding/).
 */

function normalizeBase(value: string | undefined): string | undefined {
  const trimmed = value?.trim().replace(/\/+$/, "");
  return trimmed && /^https?:\/\//i.test(trimmed) ? trimmed : undefined;
}

/** The documentation site the in-app links point into, or undefined for none. */
export const DOCS_URL: string | undefined = normalizeBase(process.env.NEXT_PUBLIC_DOCS_URL);

/**
 * The pages of the platform docs (docs/*.mdx, served at DOCS_URL) the
 * app links to, optionally with a section anchor (Mintlify slugifies the
 * heading). Listed here so a link cannot point at a page that does not
 * exist: support.test.ts checks every entry against docs/.
 */
export const DOCS_PAGES = [
  "email/connect#add-a-mailbox",
  "integrations/google-workspace",
  "integrations/unipile",
  "integrations/cloudflare-r2",
  "integrations/langfuse",
  "linkedin/accounts#add-a-linkedin-account",
  "whatsapp/accounts",
  "whatsapp/accounts#link-a-number",
  "whatsapp/calling#what-you-need",
  "whatsapp/calling#install-the-extension",
  "whatsapp/calling#update-the-extension",
  "integrations/openrouter#set-it-up",
  "integrations/enrichment-providers#connect-a-provider-account",
] as const;

export type DocsPage = (typeof DOCS_PAGES)[number];

/**
 * The URL of one docs page, e.g. `docsPageUrl("integrations/unipile")`, or
 * undefined when no docs site is configured (the link is then not shown).
 */
export function docsPageUrl(page: DocsPage, base: string | undefined = DOCS_URL): string | undefined {
  return base ? `${base}/${page}` : undefined;
}

export type HelpLink = { kind: "docs" | "website" | "support"; label: string; href: string };

/**
 * The Help menu: the docs site when one is configured, then the active
 * organization's own website and support email when it has set them.
 * Nothing about the person or the page goes into a link.
 */
export function helpLinks(
  contact: { websiteUrl: string | null; supportEmail: string | null },
  docsUrl: string | undefined = DOCS_URL,
): HelpLink[] {
  const links: HelpLink[] = [];
  if (docsUrl) links.push({ kind: "docs", label: "Documentation", href: docsUrl });
  if (contact.websiteUrl) links.push({ kind: "website", label: "Website", href: contact.websiteUrl });
  if (contact.supportEmail) links.push({ kind: "support", label: "Contact support", href: `mailto:${contact.supportEmail}` });
  return links;
}

/** package.json's version, inlined at build time by next.config.ts (env.NEXT_PUBLIC_APP_VERSION). */
export const APP_VERSION: string | undefined = process.env.NEXT_PUBLIC_APP_VERSION;

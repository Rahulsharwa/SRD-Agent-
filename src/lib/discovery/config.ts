import { z } from "zod";
import { serpLimits } from "./serp-limits";
import { keywordKey, keywordSpec, materialFilters } from "./keyword";

export const methods = ["keyword", "company", "profile"] as const;
export const discoveryMethod = z.enum(methods);
export type DiscoveryMethod = z.infer<typeof discoveryMethod>;
export const methodInfo = {
  keyword: { label: "AI Keyword Discovery", description: "Plan searches for professional profiles by industry, role and country." },
  company: { label: "Company Employee Discovery", description: "Define the companies and approved job titles for an employee search." },
  profile: { label: "Profile Import & Enrichment", description: "Prepare a draft for a list of professional profile URLs." },
} satisfies Record<DiscoveryMethod, { label: string; description: string }>;

const term = z.string().trim().max(160);
const shared = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000),
  researchMode: z.enum(["manual", "automatic"]),
  maxProfiles: z.number().int().min(1).max(5000),
  budgetUsdCents: z.number().int().min(1).max(10000000).nullable(),
};
export const configuration = z.discriminatedUnion("method", [
  z.strictObject({ ...shared, method: z.literal("keyword"), keywords: z.array(keywordSpec).max(50), maxProfilesPerKeyword: z.number().int().min(0).max(5000).optional(), serp: serpLimits.optional() }),
  z.strictObject({ ...shared, method: z.literal("company"), companies: z.array(term).max(200), titles: z.array(term).max(40),
    equivalents: z.array(z.strictObject({ title: term, equivalent: term })).max(100),
    filters: materialFilters.optional(), maxEmployeesPerCompany: z.number().int().min(1).max(1000) }),
  z.strictObject({ ...shared, method: z.literal("profile"), profileUrls: z.array(z.string().trim().max(500)).max(500) }),
]);
export type DiscoveryConfig = z.infer<typeof configuration>;

export function initialConfiguration(method: DiscoveryMethod): DiscoveryConfig {
  const common = { name: "", description: "", researchMode: "manual" as const, maxProfiles: 100, budgetUsdCents: null };
  if (method === "keyword") return { ...common, method, keywords: [] };
  if (method === "company") return { ...common, method, companies: [], titles: [], equivalents: [], maxEmployeesPerCompany: 50 };
  return { ...common, method, profileUrls: [] };
}

const normalize = (text: string) => text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const duplicate = (strings: string[]) => new Set(strings).size !== strings.length;

export function profileIdentity(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !/^(?:[a-z]{2,3}\.)?linkedin\.com$/i.test(url.hostname)) return null;
    const slug = /^\/in\/([^/]+)\/?$/i.exec(url.pathname)?.[1];
    if (!slug) return null;
    const decoded = decodeURIComponent(slug).normalize("NFKC").toLowerCase();
    return /^[\p{L}\p{N}_-]{1,200}$/u.test(decoded) ? decoded : null;
  } catch { return null; }
}

/** Stage 1 approves planning criteria. Future import approval also binds file bytes and selected rows. */
export function configurationIssues(config: DiscoveryConfig): string[] {
  if (config.method === "keyword") {
    if (!config.keywords.length || config.keywords.some(({ industry, position, countryCode }) => !industry || !position || !countryCode)) {
      return ["Enter at least one keyword with an industry, position and two-letter country code."];
    }
    return duplicate(config.keywords.map(keywordKey))
      ? ["Remove repeated keyword combinations."] : [];
  }
  if (config.method === "company") {
    const titles = new Set(config.titles.map(normalize));
    if (!config.companies.length || !titles.size || config.companies.some((name) => !name) || titles.has("")) {
      return ["Enter at least one company and one campaign-wide title."];
    }
    const other = config.equivalents.map(({ equivalent }) => normalize(equivalent));
    if (duplicate(config.companies.map(normalize)) || duplicate(config.titles.map(normalize))) return ["Remove duplicate companies or titles."];
    if (duplicate(other) || other.some((item) => !item || titles.has(item)) ||
        config.equivalents.some(({ title }) => !titles.has(normalize(title)))) return ["Map each equivalent title once to a campaign title."];
    return [];
  }
  const identities = config.profileUrls.map(profileIdentity);
  if (!identities.length || identities.some((id) => !id)) return ["Enter at least one valid HTTPS LinkedIn profile URL."];
  return duplicate(identities as string[]) ? ["Remove duplicate profile URLs."] : [];
}

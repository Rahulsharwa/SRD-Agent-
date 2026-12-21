import { inferCompanyDomainFromEmail, normalizeCompanyDomain } from "@/lib/leads/identity";
import type { Enrichment } from "./types";

/** Hosts that only redirect, so their domain is not the company's. */
const SHORTENERS = /^(?:bit\.ly|t\.co|lnkd\.in|goo\.gl|tinyurl\.com|ow\.ly|buff\.ly|co\.[a-z]+)$/i;

/**
 * The company a discovered person works for, as the lead database stores it,
 * or null when nothing names a domain. The profile's website comes first
 * (an address may be from a past employer), unless it is only a short link;
 * then a work address stands in. A free-mail address never does.
 */
export function discoveredCompany(enrichment: Pick<Enrichment, "company_name" | "company_website" | "company_linkedin" | "company_industry" | "company_size" | "email_1" | "email_2">) {
  const name = enrichment.company_name?.trim();
  if (!name) return null;
  const website = normalizeCompanyDomain(enrichment.company_website);
  const domain = (website && !SHORTENERS.test(website) ? website : null)
    ?? inferCompanyDomainFromEmail(enrichment.email_1)
    ?? inferCompanyDomainFromEmail(enrichment.email_2);
  if (!domain) return null;
  return {
    name,
    domain,
    linkedinUrl: enrichment.company_linkedin || null,
    raw: Object.fromEntries(Object.entries({
      industry: enrichment.company_industry, size: enrichment.company_size, website: enrichment.company_website,
    }).filter(([, value]) => value)),
  };
}

import type { OrganizationProfile } from "@/lib/organization-intelligence/profile";
import { countryCodeFor, countryName, normalizeTerm } from "./keyword";
import type { CompanyCandidate, StrategistOutput } from "./recommendation-schema";

const entries = (value: string | undefined) => (value ?? "").split(/[,;\n]/).map((item) => item.trim().replace(/^[-•]\s*/, ""))
  .filter((item) => item.length > 1 && item.length <= 160 && !/^(any|all|various|general|worldwide|global|n\/a|unknown)$/i.test(item));
const unique = (values: string[]) => [...new Map(values.map((value) => [normalizeTerm(value), value])).values()];
const excludes = (value: string, list: string[]) => list.some((item) => {
  const normalized = normalizeTerm(value), excluded = normalizeTerm(item);
  return normalized === excluded || (" " + normalized + " ").includes(" " + excluded + " ");
});

export const targetingRequired = "Add organization targeting details";

export function organizationRecommendations(input: {
  method: "keyword" | "company"; profile?: OrganizationProfile | null; candidates?: CompanyCandidate[];
}): StrategistOutput {
  const { profile } = input;
  const empty = { keywords: [], companies: [], missingInformation: [] };
  if (!profile) return { ...empty, missingInformation: [targetingRequired + " and approve an Organization Intelligence revision."] };
  const { company, sales, services } = profile;
  const industries = unique([...entries(sales.industries), ...services.flatMap((service) => entries(service.industries))])
    .filter((value) => !excludes(value, entries(sales.excludedIndustries)));
  const roles = unique([...entries(sales.positions), ...entries(sales.decisionMakers), ...services.flatMap((service) => entries(service.positions))])
    .filter((value) => !excludes(value, entries(sales.excludedRoles)));
  const excludedCountries = entries(sales.excludedCountries).map(countryCodeFor);
  const location = entries(company.location);
  const locality = normalizeTerm(location[0] ?? "");
  const icpWords = normalizeTerm(sales.icp).replace(/[^\p{L}\p{N}]+/gu, " ");
  const targetedLocation = locality && (" " + icpWords + " ").includes(" " + locality + " ")
    ? location.slice(1).map(countryCodeFor).filter(Boolean) : [];
  const markets = [...new Set([...entries(sales.preferredMarkets).map(countryCodeFor), ...targetedLocation])]
    .filter((code): code is string => Boolean(code) && !excludedCountries.includes(code));
  const business = services.map((service) => service.name).filter(Boolean).join(", ") || company.description;
  const missing = [!business.trim() && "a business description or services", (sales.icp.trim().length < 12 || /^(any|all|unknown|n\/a)$/i.test(sales.icp.trim())) && "a specific ICP",
    !industries.length && "target industries", !roles.length && "buyer roles", !markets.length && "target countries"].filter(Boolean);
  if (missing.length) return { ...empty, missingInformation: [targetingRequired + " — " + missing.join(", ") + "."] };

  if (input.method === "company") return { ...empty, companies: (input.candidates ?? []).filter((candidate) =>
    Boolean(candidate.industry && industries.some((industry) => normalizeTerm(industry) === normalizeTerm(candidate.industry!))
      && candidate.geography && markets.includes(countryCodeFor(candidate.geography) ?? "")
      && !excludes(candidate.name, entries(sales.excludedCompanies)))).slice(0, 10).map((candidate) => ({
      ...candidate, confidence: null, evidence: ["profile"],
      rationale: "The supplied industry and market match approved targeting. Company identity and fit require verification.",
    })) };
  const keywords: StrategistOutput["keywords"] = [];
  for (const country of markets) for (const position of roles) for (const industry of industries) {
    const relevant = services.filter((service) => entries(service.industries).some((value) => normalizeTerm(value) === normalizeTerm(industry)));
    const sectorRoles = relevant.flatMap((service) => entries(service.positions));
    if (sectorRoles.length && !sectorRoles.some((role) => normalizeTerm(role) === normalizeTerm(position))) continue;
    const context = (relevant.map((service) => service.name).filter(Boolean).join(", ") || business).slice(0, 155);
    keywords.push({
      industry, position, country: countryName(country), countryCode: country, icpScore: null, confidence: null, evidence: ["profile"],
      rationale: (industry + " and " + position + " are listed in approved targeting for " + context + ". " + countryName(country) +
        " is an approved market. The profile does not provide a calibrated fit score or independent evidence for a confidence score.").slice(0, 600),
    });
    if (keywords.length === 10) return { ...empty, keywords };
  }
  return { ...empty, keywords, missingInformation: keywords.length ? [] : [targetingRequired + " — specify buyer roles for the targeted services."] };
}

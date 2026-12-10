import { z } from "zod";
import { countryCodeFor, materialFilters } from "./keyword";

const term = z.string().trim().min(1).max(160);
const evidence = z.array(z.string().regex(/^(profile|campaign|memory|crm|candidate)(:[a-z0-9-]{1,80})?$/)).max(8);
const common = { rationale: z.string().trim().min(1).max(600), confidence: z.number().int().min(0).max(100).nullable(), evidence };
export const keywordRecommendation = z.strictObject({
  ...common, industry: term, position: term, country: term,
  countryCode: z.string().length(2).optional(), filters: materialFilters.optional(), icpScore: z.number().int().min(0).max(100).nullable(),
}).refine((row) => {
  const code = countryCodeFor(row.country);
  return Boolean(code && (!row.countryCode || row.countryCode.toUpperCase() === code));
}, "Country and country code must agree with the country mapping.");
export const companyRecommendation = z.strictObject({
  ...common, name: term, domain: z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/).max(250).nullable(),
  geography: term.nullable(), industry: term.nullable(),
});
export const companyCandidate = companyRecommendation.pick({ name: true, domain: true, industry: true, geography: true });
export type CompanyCandidate = z.infer<typeof companyCandidate>;
export const strategistOutput = z.strictObject({
  keywords: z.array(keywordRecommendation).max(10), companies: z.array(companyRecommendation).max(10),
  missingInformation: z.array(z.string().trim().min(1).max(300)).max(20),
});
export type StrategistOutput = z.infer<typeof strategistOutput>;

import { z } from "zod";

export const DISCOVERY_SOURCES = [
  { id: "apify", name: "Apify", description: "Lead discovery", href: "/settings/tools" },
  { id: "linkedin", name: "LinkedIn", description: "Professional profiles", href: "/settings/linkedin-connection" },
  { id: "signalhire", name: "SignalHire", description: "Contact enrichment", href: "/settings/tools" },
  { id: "apollo", name: "Apollo", description: "Existing Tables integration", href: "/tables" },
  { id: "companyenrich", name: "CompanyEnrich", description: "Existing Tables integration", href: "/tables" },
] as const;

export const CRITERIA = [
  ["industry", "Industry", "Software"],
  ["jobTitle", "Job title or designation", "Head of Sales"],
  ["country", "Country", "United States"],
  ["location", "City or region", "Austin"],
  ["company", "Company name", "Company"],
  ["website", "Company website", "company.example"],
  ["size", "Company size", "51–200"],
  ["keywords", "Keywords", "Partnerships"],
] as const;

const text = z.string().trim().max(120);
export const criteriaSchema = z.object({
  name: text, source: z.enum(["apify", "linkedin", "signalhire", "apollo", "companyenrich"]),
  industry: text, jobTitle: text, country: text, location: text,
  company: text, website: text, size: text, keywords: text,
});

export const discoveryEntrySchema = z.object({
  kind: z.enum(["saved", "preview"]),
  criteria: criteriaSchema,
}).superRefine(({ kind, criteria }, ctx) => {
  if (kind === "saved" && !criteria.name) ctx.addIssue({ code: "custom", message: "Enter a name for the saved search." });
});

export type SearchCriteria = z.infer<typeof criteriaSchema>;
export type DiscoveryEntry = z.infer<typeof discoveryEntrySchema> & { id: string; createdAt: string };
export type DiscoverySource = { id: SearchCriteria["source"]; status: "connected" | "configured" | "disconnected" };

export const EMPTY_SEARCH: SearchCriteria = {
  name: "", source: "apify", industry: "", jobTitle: "", country: "",
  location: "", company: "", website: "", size: "", keywords: "",
};

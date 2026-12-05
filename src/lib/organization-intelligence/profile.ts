import { z } from "zod";

const DISCOVERY_FIELDS = {
  departments: "Target departments", seniority: "Target seniority", preferredMarkets: "Preferred markets and countries",
  excludedIndustries: "Excluded industries", excludedCompanies: "Excluded companies", excludedRoles: "Excluded roles",
  excludedCountries: "Excluded countries",
} as const;

export const PROFILE_SECTIONS = {
  company: {
    title: "Company",
    fields: {
      name: "Company name", website: "Company website", logo: "Logo URL", industry: "Industry",
      description: "Company description", location: "Headquarters or location",
      background: "Company background", proof: "Published proof and case studies", contact: "Public contact information",
    },
  },
  sales: {
    title: "Sales intelligence",
    fields: {
      icp: "Ideal customer profile", industries: "Target industries", sizes: "Target company sizes",
      positions: "Target job positions", decisionMakers: "Decision-maker profiles", painPoints: "Customer pain points",
      challenges: "Business challenges", valuePropositions: "Value propositions", differentiation: "Competitive differentiation",
      positioning: "Sales positioning", approach: "Recommended approach", cta: "Preferred CTA",
      restrictedClaims: "Restricted claims", avoid: "Topics to avoid",
      ...DISCOVERY_FIELDS,
    },
  },
  communication: {
    title: "Communication preferences",
    fields: {
      language: "Preferred language", tone: "Tone", style: "Writing style", length: "Email length",
      subject: "Subject-line preferences", personalization: "Personalization requirements",
      techniques: "Sales techniques", followUp: "Follow-up style", cta: "CTA style", signature: "Signature",
    },
  },
} as const;

export const SERVICE_FIELDS = {
  name: "Service name", description: "Description", features: "Features", benefits: "Benefits",
  problems: "Problems solved", industries: "Target industries", positions: "Target job positions",
  customers: "Ideal customers", differentiators: "Differentiators", caseStudies: "Supporting case studies",
} as const;

const field = z.string().trim().max(2_000);

function fields<Key extends string>(labels: Record<Key, string>) {
  return Object.fromEntries(Object.keys(labels).map((key) => [key, field])) as Record<Key, typeof field>;
}

export const profileSchema = z.strictObject({
  company: z.strictObject(fields(PROFILE_SECTIONS.company.fields)),
  sales: z.strictObject({
    ...fields(PROFILE_SECTIONS.sales.fields),
    departments: field.default(""), seniority: field.default(""), preferredMarkets: field.default(""),
    excludedIndustries: field.default(""), excludedCompanies: field.default(""), excludedRoles: field.default(""), excludedCountries: field.default(""),
  }),
  communication: z.strictObject(fields(PROFILE_SECTIONS.communication.fields)),
  services: z.array(z.strictObject(fields(SERVICE_FIELDS))).max(20),
});

export const approvalSchema = z.strictObject({
  baseVersion: z.number().int().min(0).max(2_000_000_000),
  profile: profileSchema,
}).superRefine(({ profile }, ctx) => {
  if (!profile.company.name) ctx.addIssue({ code: "custom", message: "Enter the company name." });
  if (profile.services.some((service) => !service.name)) {
    ctx.addIssue({ code: "custom", message: "Enter a name for every service." });
  }
});

export type OrganizationProfile = z.infer<typeof profileSchema>;
export type ProfileRevision = { version: number; profile: OrganizationProfile; approvedAt: string };
export type ProfileHistory = Omit<ProfileRevision, "profile">[];

export function blankFields<Key extends string>(labels: Record<Key, string>): Record<Key, string> {
  return Object.fromEntries(Object.keys(labels).map((key) => [key, ""])) as Record<Key, string>;
}

export function blankProfile(name = ""): OrganizationProfile {
  return {
    company: { ...blankFields(PROFILE_SECTIONS.company.fields), name },
    sales: blankFields(PROFILE_SECTIONS.sales.fields),
    communication: blankFields(PROFILE_SECTIONS.communication.fields),
    services: [],
  };
}

export const websiteProposalSchema = z.strictObject({
  facts: z.array(z.strictObject({
    field: z.enum(["company_name", "industry", "description", "location", "background", "proof", "contact", "industries", "positions", "value_propositions", "positioning", "service"]),
    value: z.string().trim().min(1).max(400),
    // For a service, the value is the name. Details can be added during review.
    quote: z.string().trim().min(12).max(600),
    page: z.number().int().min(0).max(3),
  })).max(50),
  suggestions: z.array(z.strictObject({
    field: z.enum(["industries", "positions"]),
    value: z.string().trim().min(1).max(160),
    quote: z.string().trim().min(12).max(600),
    page: z.number().int().min(0).max(3),
  })).max(12),
});

export type WebsiteProposal = {
  sources: string[];
  facts: z.infer<typeof websiteProposalSchema>["facts"];
  suggestions: z.infer<typeof websiteProposalSchema>["suggestions"];
};

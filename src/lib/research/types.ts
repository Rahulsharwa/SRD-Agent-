/** Shapes of the unified research store (ADR-006 §3). Pure types: safe to import anywhere. */
export type Rating = "High" | "Medium" | "Low" | "Unknown";
export type Assessment<V extends string = Rating> = { value: V; reason: string; evidence: number[] };

/** The research agent's report, the same fields Baserow stores (operations.ts) plus its key facts. */
export type ResearchReport = {
  summary: string; companyResearch: string; contactResearch: string; salesIntelligence: string;
  icpFit: Assessment; temperature: Assessment<"Hot" | "Warm" | "Cold" | "Unknown">; intent: Assessment;
  buyingSignalQuote: string; confidence: "High" | "Medium" | "Low";
  recommendedService: string; salesApproach: string; emailAngle: string;
  gaps: string[]; citedSources: number[];
};

/** A numbered source. `first_party`: our own records (the person, the CRM, the imported row). */
export type ResearchSource = { id: number; kind: "first_party" | "external"; label: string; url?: string; excerpt: string; retrievedAt: string };

/** A short claim the email writer may cite, with the sources it rests on and whether they bear it out. */
export type ResearchFact = { id: string; text: string; sources: number[]; grounded: boolean };

export type Freshness = "fresh" | "ageing" | "expired";
export type Verification = "verified" | "needs_review" | "rejected";

/** What a campaign screen shows about a lead's research. */
export type ResearchSummary = {
  subjectKey: string; origin: "agent" | "baserow"; status: "complete" | "partial" | "failed";
  confidence: "High" | "Medium" | "Low" | null; confidenceScore: number | null;
  verification: Verification; verifiedBy: string | null; verifiedAt: string | null; notes: string[];
  freshness: Freshness; researchedAt: string; expiresAt: string;
  summary: string | null; emailAngle: string | null;
  facts: ResearchFact[]; sources: ResearchSource[]; emailStatus: string | null;
};

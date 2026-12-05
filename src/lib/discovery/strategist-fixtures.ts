import { strategistOutput, type CompanyCandidate, type StrategistOutput } from "./recommendation-schema";

const tracks = [
  ["Industrial Manufacturing", "Procurement Manager"], ["Automotive Components", "Purchase Head"],
  ["Precision Engineering", "Managing Director"], ["Machine Tools", "Operations Director"],
  ["Metal Fabrication", "Plant Head"], ["Industrial Equipment", "Supply Chain Manager"],
  ["Aerospace Manufacturing", "Sourcing Manager"], ["Engineering Services", "Technical Director"],
  ["Automation", "Project Manager"], ["Heavy Engineering", "Chief Operating Officer"],
] as const;

/** Sanitized deterministic model responses. The request is never sent to a provider. */
export function strategistFixture(input: {
  method: "keyword" | "company";
  candidates?: CompanyCandidate[];
  evidence: string[];
  guidance?: string;
  country?: string;
}): StrategistOutput {
  const evidence = input.evidence.slice(0, 3);
  return strategistOutput.parse({
    keywords: input.method === "keyword" ? tracks.map(([industry, position], index) => ({
      industry, position, country: input.country ?? "India", icpScore: 96 - index * 2, confidence: 82 - index * 2, evidence,
      rationale: "Fixture hypothesis for reviewing whether this role fits the supplied targeting context.",
    })) : [],
    companies: input.method === "company" ? (input.candidates ?? []).slice(0, 10).map((candidate, index) => ({
      ...candidate, confidence: 45, evidence: [...new Set([...evidence, "candidate:" + index])],
      rationale: "Supplied candidate for review. Company identity and ICP fit still need verification.",
    })) : [],
    missingInformation: [
      ...(!evidence.includes("profile") ? ["Approve an Organization Intelligence profile to supply business context."] : []),
      ...(input.method === "company" && !input.candidates?.length ? ["Provide candidate company names for review."] : []),
    ],
  });
}

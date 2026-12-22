import "server-only";

import { z } from "zod";
import { getPromptTemplate } from "@/lib/observability/langfuse";
import { contactFields, linkedinUrl, type Lead } from "@/lib/imported-leads/config";
import { prepareLeadAgent } from "@/lib/imported-leads/model";
import { ApiBudgetExceeded } from "@/lib/api-usage/budgets";
import { apifyResearch, BUDGET_PAUSED, signalHireResearch, type SourceEvidence } from "@/lib/imported-leads/research-providers";
import type { ResearchSource } from "./types";

const narrative = z.string().max(1600);
const reason = z.string().min(1).max(600);
const refs = z.array(z.number().int().positive()).max(15);
const rating = z.enum(["High", "Medium", "Low", "Unknown"]);
const assessment = z.object({ value: rating, reason, evidence: refs });
/** The research agent's output: the report Baserow stores, plus the facts an email may cite (ADR-006 §4). */
export const researchReport = z.object({
  summary: narrative.trim().min(1), companyResearch: narrative, contactResearch: narrative, salesIntelligence: narrative,
  icpFit: assessment, temperature: assessment.extend({ value: z.enum(["Hot", "Warm", "Cold", "Unknown"]) }),
  intent: assessment, buyingSignalQuote: z.string().max(600), confidence: z.enum(["High", "Medium", "Low"]),
  recommendedService: narrative, salesApproach: narrative, emailAngle: narrative,
  gaps: z.array(z.string().max(280)).max(12), citedSources: refs,
  facts: z.array(z.object({ text: z.string().trim().min(1).max(300), sources: refs.min(1) })).max(12),
});
export type ResearchOutput = z.infer<typeof researchReport>;
export type NumberedSource = SourceEvidence & { id: number; kind: ResearchSource["kind"] };
export type GatheredResearch = {
  output: ResearchOutput; numbered: NumberedSource[]; notes: string[]; enrichment: Lead["fields"]; profileUrl: string; profileInput: string;
  provenance: { model: string | null; executionId: string | null; agentPromptVersion: number | null; profileVersion: number | null; taskPromptVersion: number | null };
};

/**
 * The one research run (ADR-006 §4), for an imported row or a person: our own
 * records (first-party sources), then Apify and SignalHire, then the research
 * agent's validated report. `write` stores the result inside the same traced,
 * usage-tracked execution; callers decide where (Baserow, the research store).
 */
export async function runResearch<T>(input: {
  contact: Lead; usageLeadId: string; firstParty: SourceEvidence[]; organization: string; signal: AbortSignal;
  /** SignalHire's answer when the caller already has it (the discovery pipeline), so it is not bought twice. */
  signalHire?: { evidence: SourceEvidence | null; note: string };
}, write: (result: GatheredResearch) => Promise<T>): Promise<T> {
  const { contact } = input;
  const [execute, task] = await Promise.all([
    prepareLeadAgent("research", input.organization, input.usageLeadId, input.signal), getPromptTemplate("research/lead-report"),
  ]);
  return execute(async (infer, info) => {
    const identity = Object.fromEntries(contactFields.filter((field) => field !== "Email").map((field) => [field, contact.fields[field] ?? ""]));
    const profileInput = linkedinUrl(contact.fields["LinkedIn URL"]);
    const sources: SourceEvidence[] = [...input.firstParty];
    const apify = await apifyResearch(contact).catch((error: unknown) => ({ evidence: [], profile: "",
      note: error instanceof ApiBudgetExceeded ? BUDGET_PAUSED("Apify") : "Apify could not complete the configured actor run." }));
    sources.push(...apify.evidence.slice(0, 12));
    const profileUrl = profileInput || apify.profile;
    const signalhire = input.signalHire ? { ...input.signalHire, patch: {} } : await signalHireResearch(contact, profileUrl)
      .catch((error: unknown) => ({ evidence: null, patch: {},
        note: error instanceof ApiBudgetExceeded ? BUDGET_PAUSED("SignalHire") : "SignalHire could not enrich this profile." }));
    if (signalhire.evidence?.text) sources.push(signalhire.evidence);
    const numbered: NumberedSource[] = sources.map((source, index) => ({ ...source, id: index + 1, kind: index < input.firstParty.length ? "first_party" : "external" }));
    const external = (id: number) => numbered[id - 1]?.kind === "external";
    const output = await infer({
      schema: researchReport, tool: "submit_lead_research", instructions: task.text,
      input: { contact: identity, sources: numbered.map(({ id, label, url, text, kind }) => ({ id, label, url, text, kind })) },
      validate(result) {
        const classifications = [result.icpFit, result.temperature, result.intent];
        const referenced = [...result.citedSources, ...classifications.flatMap((item) => item.evidence), ...result.facts.flatMap((fact) => fact.sources)];
        if (referenced.some((id) => id > numbered.length)) throw new Error("Unknown evidence citation");
        const quote = result.buyingSignalQuote.trim().toLowerCase();
        // A classification with no evidence is read as Unknown below, so it cannot carry Hot or High.
        const supporting = [result.temperature.value === "Hot" && result.temperature.evidence.length ? result.temperature.evidence : null,
          result.intent.value === "High" && result.intent.evidence.length ? result.intent.evidence : null].filter((value) => value !== null);
        if (supporting.some((ids) => quote.length < 12 || !ids.some((id) => external(id) && numbered[id - 1]!.text.toLowerCase().includes(quote)))) {
          throw new Error("Hot temperature and high intent require a quoted buying signal from an external source");
        }
      },
    });
    // A classification the model could not cite is not one: it stays Unknown
    // rather than failing the whole report.
    for (const item of [output.icpFit, output.temperature, output.intent]) {
      if (item.value !== "Unknown" && item.evidence.length === 0) Object.assign(item, { value: "Unknown" });
    }
    const enrichment: Lead["fields"] = { ...signalhire.patch, ...(profileUrl && !profileInput ? { "LinkedIn URL": profileUrl } : {}) };
    return write({
      output, numbered, enrichment, profileUrl, profileInput, notes: [apify.note, signalhire.note, ...output.gaps].filter(Boolean),
      provenance: { model: info.model, executionId: info.executionId, agentPromptVersion: info.agentPromptVersion,
        profileVersion: info.profileVersion, taskPromptVersion: task.version ?? null },
    });
  });
}

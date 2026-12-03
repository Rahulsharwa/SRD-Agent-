import { createHash } from "node:crypto";
import type { Freshness, ResearchFact, ResearchReport, ResearchSource, Verification } from "./types";

/**
 * Evidence verification, freshness and confidence (ADR-006 §5–6). Deterministic:
 * no model call decides whether research may be used without a person.
 */
export const RESEARCH_TTL_DAYS = 90;
export const RESEARCH_AGEING_DAYS = 30;
export const MIN_GROUNDED_FACTS = 3;
export const MIN_EXTERNAL_SOURCES = 2;
/** Share of a fact's significant words that must appear in the sources it cites. */
export const GROUNDING_THRESHOLD = 0.6;
const DAY = 86_400_000;

const STOP = new Set(["about", "after", "their", "there", "these", "those", "which", "while", "where", "would", "could", "should",
  "being", "other", "every", "within", "across", "through", "based", "using", "also", "into", "from", "with", "that", "this", "have", "they",
  "the", "and", "for", "its", "has", "was", "are", "new", "our", "now", "who", "his", "her", "she", "him", "recently", "currently"]);

/** Numbers, capitalised names and longer words: the parts of a claim a source has to bear out. */
export function significantTokens(text: string): string[] {
  const tokens = new Set<string>();
  for (const match of text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}.&'-]*/gu)) {
    const raw = match[0].replace(/[.'-]+$/, "");
    const word = raw.toLowerCase();
    if (STOP.has(word)) continue;
    if (/\d/.test(raw) || (/^\p{Lu}/u.test(raw) && raw.length >= 3) || word.length >= 5) tokens.add(word);
  }
  return [...tokens];
}

/** A fact is grounded when an external source it cites exists and its cited sources contain most of its significant words. */
export function groundFact(fact: Pick<ResearchFact, "text" | "sources">, sources: readonly ResearchSource[]): boolean {
  const cited = fact.sources.map((id) => sources.find((source) => source.id === id)).filter((source) => source !== undefined);
  if (!cited.length || cited.length !== fact.sources.length || !cited.some((source) => source.kind === "external")) return false;
  const tokens = significantTokens(fact.text);
  if (!tokens.length) return false;
  const haystack = cited.map((source) => `${source.label} ${source.excerpt}`).join(" ").toLowerCase();
  return tokens.filter((token) => haystack.includes(token)).length / tokens.length >= GROUNDING_THRESHOLD;
}

export function freshness(researchedAt: Date, now = new Date()): Freshness {
  const age = now.getTime() - researchedAt.getTime();
  return age > RESEARCH_TTL_DAYS * DAY ? "expired" : age > RESEARCH_AGEING_DAYS * DAY ? "ageing" : "fresh";
}

export function expiresAt(researchedAt: Date) {
  return new Date(researchedAt.getTime() + RESEARCH_TTL_DAYS * DAY);
}

export function confidenceScore(input: { externalSources: number; facts: number; groundedFacts: number; researchedAt: Date; verifiedEmail: boolean; now?: Date }) {
  const sources = [0, 20, 35, 45][Math.min(3, input.externalSources)]!;
  const facts = input.facts ? 30 * Math.min(1, input.groundedFacts / Math.max(input.facts, MIN_GROUNDED_FACTS)) : 0;
  const age = ((input.now ?? new Date()).getTime() - input.researchedAt.getTime()) / DAY;
  const fresh = age <= RESEARCH_AGEING_DAYS ? 15 : age >= RESEARCH_TTL_DAYS ? 0 : 15 * (RESEARCH_TTL_DAYS - age) / (RESEARCH_TTL_DAYS - RESEARCH_AGEING_DAYS);
  return Math.round(sources + facts + fresh + (input.verifiedEmail ? 10 : 0));
}

const LEVELS = ["Low", "Medium", "High"] as const;
export function confidenceLevel(score: number): (typeof LEVELS)[number] {
  return score >= 70 ? "High" : score >= 45 ? "Medium" : "Low";
}
/** The stored confidence: never higher than either the model's own rating or the measured score. */
export function combinedConfidence(model: (typeof LEVELS)[number], score: number) {
  return LEVELS[Math.min(LEVELS.indexOf(model), LEVELS.indexOf(confidenceLevel(score)))]!;
}

/** Whether research may be used without a person (ADR-006 §5), and if not, why. */
export function verificationDecision(input: {
  status: "complete" | "partial" | "failed"; confidence: "High" | "Medium" | "Low" | null; externalSources: number;
  groundedFacts: number; freshness: Freshness;
}): { verification: Verification; notes: string[] } {
  const notes = [
    input.status !== "complete" && (input.status === "failed" ? "Research failed." : "Research is partial: some sources could not be read."),
    input.confidence !== "High" && `Confidence is ${(input.confidence ?? "unknown").toLowerCase()}; automatic use needs high.`,
    input.externalSources < MIN_EXTERNAL_SOURCES && `Only ${input.externalSources} external source${input.externalSources === 1 ? "" : "s"}; ${MIN_EXTERNAL_SOURCES} are needed.`,
    input.groundedFacts < MIN_GROUNDED_FACTS && `Only ${input.groundedFacts} fact${input.groundedFacts === 1 ? "" : "s"} matched their sources; ${MIN_GROUNDED_FACTS} are needed.`,
    input.freshness === "expired" && `Research is older than ${RESEARCH_TTL_DAYS} days.`,
  ].filter((note): note is string => Boolean(note));
  return { verification: notes.length ? "needs_review" : "verified", notes };
}

/** What a person's approval binds to: change any of it and the approval no longer applies. */
export function researchDigest(subjectKey: string, report: ResearchReport | null, facts: readonly ResearchFact[], sources: readonly ResearchSource[]) {
  return createHash("sha256").update(JSON.stringify([subjectKey, report, facts.map(({ id, text, sources }) => [id, text, sources]),
    sources.map(({ id, kind, label, url, excerpt }) => [id, kind, label, url ?? "", excerpt])])).digest("hex");
}

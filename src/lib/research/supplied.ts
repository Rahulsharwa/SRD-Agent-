import type { ResearchReport } from "./types";

/**
 * The supplied-context report (V3 research fallback): when outside research
 * returns nothing usable or fails, a person still has a usable report built
 * only from what we were given — name, designation, company — so planning and
 * writing continue with a role- or account-based angle instead of holding.
 * Pure and deterministic: nothing is inferred beyond the supplied record, no
 * fact is invented, ICP fit is left for the planner to judge from the role,
 * and temperature and buying intent stay Unknown (never implied by fit).
 */
export type SuppliedRecord = { name: string; title: string; company: string; companyDomain: string; industry?: string; location?: string };

/** Marks a supplied-context report, so a later run can replace it with real research. */
export const SUPPLIED_CONTEXT_NOTE = "Supplied context only: outside research found nothing usable.";
/** A supplied-context report is retried after this long (a transient enrichment failure should not stand for 90 days). */
export const SUPPLIED_CONTEXT_RETRY_MS = 24 * 60 * 60_000;

/** How the supplied record may be used in an email (the review's allowed-use table), told to every writer. */
export const SUPPLIED_USE = [
  "Name: greeting only.",
  "Designation: a role-based angle (what people in this role are usually responsible for, as a possibility).",
  "Company: an account-based angle (the company's line of business, as a possibility).",
  "No buying signal, achievement, event or need is stated; a possible need is phrased as an opportunity or a question.",
] as const;

export function suppliedContextReport(record: SuppliedRecord, reason: string): ResearchReport {
  const who = [record.name || null, record.title || null].filter(Boolean).join(", ");
  const at = record.company ? ` at ${record.company}` : "";
  const role = record.title ? `${record.title}${at}` : record.company ? `someone${at}` : "this contact";
  const company = [record.company, record.companyDomain && `(${record.companyDomain})`, record.industry && `in ${record.industry}`].filter(Boolean).join(" ");
  return {
    summary: `${who || "This contact"}${at}. ${SUPPLIED_CONTEXT_NOTE} Use a role- or account-based angle.`,
    companyResearch: company ? `Supplied: ${company}. Nothing else is known about the company.` : "",
    contactResearch: record.title ? `Supplied designation: ${record.title}. Responsibilities are not confirmed; treat any as a hypothesis.` : "",
    salesIntelligence: `Role-based opportunity: what the approved offering could mean for ${role}, stated as a possibility, not a known need.`,
    icpFit: { value: "Unknown", reason: "Judge fit from the supplied designation and company against the approved ICP.", evidence: [] },
    temperature: { value: "Unknown", reason: "No engagement or buying signal is known.", evidence: [] },
    intent: { value: "Unknown", reason: "No buying signal is known; fit is not intent.", evidence: [] },
    buyingSignalQuote: "", confidence: "Low",
    recommendedService: "", salesApproach: "Role- or account-based outcome selling with one easy question.",
    emailAngle: `Role-based: a relevant outcome for ${role}, phrased as a possibility. ${SUPPLIED_USE.join(" ")}`,
    gaps: [reason.slice(0, 280)].filter(Boolean), citedSources: [1],
  };
}

/** Whether a stored report is the supplied-context fallback (its notes carry the marker). */
export function isSuppliedContext(notes: readonly string[]) {
  return notes.includes(SUPPLIED_CONTEXT_NOTE);
}

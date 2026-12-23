import "server-only";

import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { emailDigest } from "@/lib/imported-leads/activity";
import { normalizedEmail, type Lead } from "@/lib/imported-leads/config";
import { researchDigest as importedDigest } from "@/lib/initial-outreach/drafts";
import { initialResearchApprovals } from "@/lib/initial-outreach/schema";
import { leadResearch, type LeadResearchRow } from "./schema";
import type { ResearchFact, ResearchReport, ResearchSource, ResearchSummary } from "./types";
import type { GatheredResearch, NumberedSource } from "./agent";
import { SUPPLIED_CONTEXT_NOTE, suppliedContextReport, type SuppliedRecord } from "./supplied";
import { combinedConfidence, confidenceLevel, confidenceScore, expiresAt, freshness, groundFact, researchDigest, verificationDecision } from "./verify";

export const personSubject = (personId: string) => `person:${personId}`;
export const importedSubject = (tableRef: string, rowId: number) => `baserow:${tableRef}:${rowId}`;

export class ResearchError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type Values = Omit<typeof leadResearch.$inferInsert, "organizationId" | "id" | "createdAt">;

/** Grounds facts, scores confidence and decides verification for a finished run (ADR-006 §5). */
export function buildResearch(input: {
  subjectKey: string; personId: string | null; origin: "agent" | "baserow"; status: "complete" | "partial" | "failed";
  report: ResearchReport | null; numbered: NumberedSource[]; facts: { text: string; sources: number[] }[]; researchedAt: Date;
  verifiedEmail: boolean; notes?: string[]; now?: Date; digest?: string;
}): Values {
  const retrievedAt = input.researchedAt.toISOString();
  const sources: ResearchSource[] = input.numbered.map(({ id, kind, label, url, text }) => ({ id, kind, label, ...(url ? { url } : {}), excerpt: text.slice(0, 2000), retrievedAt }));
  const facts: ResearchFact[] = input.facts.map((fact, index) => ({ id: `research-${index + 1}`, text: fact.text, sources: fact.sources, grounded: groundFact(fact, sources) }));
  const externalSources = sources.filter((source) => source.kind === "external").length;
  const groundedFacts = facts.filter((fact) => fact.grounded).length;
  const score = confidenceScore({ externalSources, facts: facts.length, groundedFacts, researchedAt: input.researchedAt, verifiedEmail: input.verifiedEmail, now: input.now });
  const confidence = input.report ? combinedConfidence(input.report.confidence, score) : confidenceLevel(score);
  const decision = verificationDecision({ status: input.status, confidence, externalSources, groundedFacts, freshness: freshness(input.researchedAt, input.now) });
  return {
    subjectKey: input.subjectKey, personId: input.personId, origin: input.origin, status: input.status, report: input.report, sources, facts,
    confidence, confidenceScore: score, verification: decision.verification, verificationNotes: [...decision.notes, ...(input.notes ?? [])].slice(0, 20),
    verifiedBy: null, verifiedAt: decision.verification === "verified" ? input.now ?? new Date() : null, verifiedDigest: null,
    digest: input.digest ?? researchDigest(input.subjectKey, input.report, facts, sources),
    researchedAt: input.researchedAt, expiresAt: expiresAt(input.researchedAt), lastError: null, updatedAt: new Date(),
  };
}

export async function upsertResearch(values: Values) {
  const [row] = await db.insert(leadResearch).values({ organizationId: currentOrganizationId(), ...values })
    .onConflictDoUpdate({ target: [leadResearch.organizationId, leadResearch.subjectKey], set: values }).returning();
  return row!;
}

/** Stores a person's run (People and CRM leads): the agent wrote it here, so this row is the source of truth. */
export async function storePersonResearch(personId: string, gathered: GatheredResearch, email: { digest: string | null; status: string | null; checkedAt: Date | null }) {
  const providerNotes = gathered.notes.filter((note) => !gathered.output.gaps.includes(note));
  // Partial: no external evidence, or a configured provider failed. An optional provider that is not set up is only a note.
  const failed = providerNotes.some((note) => /could not|returned HTTP|multiple matching/i.test(note));
  const values = buildResearch({
    subjectKey: personSubject(personId), personId, origin: "agent",
    status: failed || !gathered.numbered.some((source) => source.kind === "external") ? "partial" : "complete",
    report: gathered.output, numbered: gathered.numbered, facts: gathered.output.facts, researchedAt: new Date(),
    verifiedEmail: email.status === "Verified", notes: providerNotes,
  });
  return upsertResearch({ ...values, emailDigest: email.digest, emailStatus: email.status, emailCheckedAt: email.checkedAt, ...gathered.provenance });
}

/**
 * The supplied-context fallback (supplied.ts): stored when outside research
 * returned nothing usable or failed, so writing continues from the supplied
 * record. Partial, never verified, no facts; the failure is kept as an
 * enrichment warning. Earlier real research is never replaced by it.
 */
export async function storeSuppliedResearch(personId: string, record: SuppliedRecord, reason: string,
  email: { digest: string | null; status: string | null; checkedAt: Date | null }) {
  const values = buildResearch({
    subjectKey: personSubject(personId), personId, origin: "agent", status: "partial", report: suppliedContextReport(record, reason),
    numbered: [{ id: 1, kind: "first_party", label: "AgentSDR person record", text: JSON.stringify(record) }], facts: [], researchedAt: new Date(),
    verifiedEmail: email.status === "Verified", notes: [SUPPLIED_CONTEXT_NOTE, `Enrichment warning: ${reason}`.slice(0, 300)],
  });
  return upsertResearch({ ...values, emailDigest: email.digest, emailStatus: email.status, emailCheckedAt: email.checkedAt });
}

/** Records a failed run without discarding earlier research. */
export async function recordResearchFailure(personId: string, message: string) {
  const subjectKey = personSubject(personId);
  const [updated] = await db.update(leadResearch).set({ lastError: message.slice(0, 500), updatedAt: new Date() })
    .where(and(inOrg(leadResearch), eq(leadResearch.subjectKey, subjectKey))).returning({ id: leadResearch.id });
  if (updated) return;
  await upsertResearch({ ...buildResearch({ subjectKey, personId, origin: "agent", status: "failed", report: null, numbered: [], facts: [],
    researchedAt: new Date(), verifiedEmail: false }), lastError: message.slice(0, 500) });
}

const text = (value: string | undefined) => value?.trim() ?? "";
const assessment = <V extends string>(value: string | undefined, reason: string | undefined, fallback: V) =>
  ({ value: (text(value) || fallback) as V, reason: text(reason), evidence: [] as number[] });

/**
 * Mirrors an imported lead's Baserow research into the store. Baserow stays the
 * source of truth: the mirror carries its digest, and "verified" only when a
 * person approved that digest (initial_research_approvals), as before.
 */
export async function mirrorImportedResearch(tableRef: string, lead: Lead, extra: { facts?: { text: string; sources: number[] }[]; numbered?: NumberedSource[]; personId?: string | null } = {}) {
  const fields = lead.fields;
  if (!text(fields["Research Summary"]) && text(fields["Research Status"]) !== "Failed") return null;
  const subjectKey = importedSubject(tableRef, lead.id);
  const digest = importedDigest(lead);
  const [existing] = await db.select().from(leadResearch).where(and(inOrg(leadResearch), eq(leadResearch.subjectKey, subjectKey)));
  const [approval] = await db.select().from(initialResearchApprovals)
    .where(and(inOrg(initialResearchApprovals), eq(initialResearchApprovals.leadKey, `${tableRef}:${lead.id}`)));
  const approved = approval?.digest === digest;
  const linked = !extra.personId || existing?.personId === extra.personId;
  if (existing && existing.digest === digest && (existing.verification === "verified") === approved && !extra.facts && linked) return existing;
  let numbered: NumberedSource[] = extra.numbered ?? [];
  if (!extra.numbered) {
    try {
      const parsed = JSON.parse(fields["Research Sources"] || "[]") as { id?: number; label?: string; url?: string; text?: string }[];
      numbered = parsed.filter((source) => typeof source.id === "number" && source.label).map((source) => ({
        id: source.id!, label: source.label!, url: source.url, text: source.text ?? "", kind: source.id === 1 ? "first_party" : "external" }));
    } catch { numbered = []; }
  }
  const status = text(fields["Research Status"]).toLowerCase();
  const confidence = text(fields["Research Confidence"]);
  const report: ResearchReport = {
    summary: text(fields["Research Summary"]), companyResearch: text(fields["Company Research"]), contactResearch: text(fields["Contact Research"]),
    salesIntelligence: text(fields["Sales Intelligence"]), icpFit: assessment(fields["ICP Fit"], fields["ICP Reason"], "Unknown"),
    temperature: assessment(fields["Lead Temperature"], fields["Temperature Reason"], "Unknown"),
    intent: assessment(fields["Buying Intent"], fields["Intent Reason"], "Unknown"), buyingSignalQuote: "",
    confidence: confidence === "High" || confidence === "Medium" ? confidence : "Low",
    recommendedService: text(fields["Recommended Service"]), salesApproach: text(fields["Recommended Sales Approach"]),
    emailAngle: text(fields["Suggested Email Angle"]), gaps: [], citedSources: [],
  };
  const researchedAt = new Date(fields["Researched At"] || Date.now());
  const email = normalizedEmail(fields["Verified Email"]);
  const values = buildResearch({
    subjectKey, personId: extra.personId ?? existing?.personId ?? null, origin: "baserow",
    status: status === "complete" ? "complete" : status === "failed" ? "failed" : "partial", report,
    numbered, facts: extra.facts ?? existing?.facts.map(({ text, sources }) => ({ text, sources })) ?? [],
    researchedAt: Number.isNaN(researchedAt.getTime()) ? new Date() : researchedAt, verifiedEmail: fields["Email Verification"] === "Verified", digest,
  });
  return upsertResearch({
    ...values,
    // Imported research is used without a person only after a person approved this exact digest.
    verification: approved ? "verified" : "needs_review", verifiedBy: approved ? approval!.approvedBy : null,
    verifiedAt: approved ? approval!.approvedAt : null, verifiedDigest: approved ? digest : null,
    verificationNotes: approved ? [] : ["Imported research is used automatically only after a person approves it.", ...values.verificationNotes ?? []],
    emailDigest: email ? emailDigest(email) : null, emailStatus: fields["Email Verification"] ?? null,
    emailCheckedAt: fields["Verified At"] ? new Date(fields["Verified At"]) : null,
  });
}

/** Whether a row may be used without a person now: verified, fresh, and (for a person's approval) still the approved content. */
export function effectiveVerification(row: LeadResearchRow, now = new Date()) {
  if (row.verification !== "verified") return row.verification;
  if (freshness(row.researchedAt, now) === "expired") return "needs_review";
  if (row.verifiedBy && row.verifiedDigest !== row.digest) return "needs_review";
  return "verified";
}

export function summarize(row: LeadResearchRow, now = new Date()): ResearchSummary {
  const verification = effectiveVerification(row, now);
  const age = freshness(row.researchedAt, now);
  const notes = [...row.verificationNotes];
  if (row.verification === "verified" && verification !== "verified") {
    notes.unshift(age === "expired" ? "Research expired: research again before automatic sending." : "Research changed after it was approved.");
  }
  return {
    subjectKey: row.subjectKey, origin: row.origin, status: row.status, confidence: row.confidence, confidenceScore: row.confidenceScore,
    verification, verifiedBy: row.verifiedBy, verifiedAt: row.verifiedAt?.toISOString() ?? null, notes,
    freshness: age, researchedAt: row.researchedAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
    summary: row.report?.summary ?? null, emailAngle: row.report?.emailAngle ?? null,
    facts: row.facts, sources: row.sources, emailStatus: row.emailStatus,
  };
}

/** A person's research: the Baserow mirror when they are imported, otherwise the row researched for them here. */
export async function personResearch(personId: string) {
  const rows = await db.select().from(leadResearch).where(and(inOrg(leadResearch), eq(leadResearch.personId, personId)))
    .orderBy(desc(leadResearch.researchedAt)).limit(4);
  return rows.find((row) => row.origin === "baserow") ?? rows[0] ?? null;
}

/** A person approves research that did not pass automatically. Binds to its digest; imported research uses the Baserow approval. */
export async function approvePersonResearch(personId: string, digest: string, userId: string) {
  const row = await personResearch(personId);
  if (!row || row.origin !== "agent") throw new ResearchError("No research to approve for this person.", 404);
  if (row.digest !== digest) throw new ResearchError("The research changed. Review it again.", 409);
  if (row.status === "failed" || !row.report) throw new ResearchError("Failed research cannot be approved. Research the lead again.", 409);
  if (freshness(row.researchedAt) === "expired") throw new ResearchError("This research has expired. Research the lead again.", 409);
  const [updated] = await db.update(leadResearch).set({ verification: "verified", verifiedBy: userId, verifiedAt: new Date(), verifiedDigest: digest, updatedAt: new Date() })
    .where(and(inOrg(leadResearch), eq(leadResearch.id, row.id), eq(leadResearch.digest, digest))).returning();
  if (!updated) throw new ResearchError("The research changed. Review it again.", 409);
  return updated;
}

export async function rejectPersonResearch(personId: string, userId: string, reason: string, expectedDigest: string) {
  const row = await personResearch(personId);
  if (!row || row.origin !== "agent") throw new ResearchError("No research to reject for this person.", 404);
  if (row.digest !== expectedDigest) throw new ResearchError("The research changed. Review it again.", 409);
  const [updated] = await db.update(leadResearch).set({ verification: "rejected", verifiedBy: userId, verifiedAt: new Date(), verifiedDigest: row.digest,
    verificationNotes: [`Rejected: ${reason.slice(0, 300) || "no reason given"}`, ...row.verificationNotes].slice(0, 20), updatedAt: new Date() })
    .where(and(inOrg(leadResearch), eq(leadResearch.id, row.id), eq(leadResearch.digest, expectedDigest))).returning();
  if (!updated) throw new ResearchError("The research changed. Review it again.", 409);
  return updated;
}

/**
 * What a person's research gives the email writer (ADR-006 §7): grounded facts
 * always (unverified research is then reviewed by D3); the report's core
 * findings only once verified. `approved` also needs a verified recipient.
 */
export async function researchEvidence(personId: string, email: string | null) {
  const row = await personResearch(personId);
  if (!row || row.origin !== "agent" || row.status === "failed" || effectiveVerification(row) === "rejected" || freshness(row.researchedAt) === "expired") return null;
  const verified = effectiveVerification(row) === "verified";
  const current = normalizedEmail(email ?? "");
  const verifiedRecipient = Boolean(current && row.emailStatus === "Verified" && row.emailDigest === emailDigest(current));
  const facts = row.facts.filter((fact) => fact.grounded).map((fact) => ({ id: fact.id, text: fact.text }));
  if (verified && row.report) {
    for (const [id, value] of [["research-summary", row.report.summary], ["research-company", row.report.companyResearch],
      ["research-contact", row.report.contactResearch], ["research-angle", row.report.emailAngle]] as const) {
      if (value.trim()) facts.push({ id, text: value.trim().slice(0, 2500) });
    }
  }
  return { facts, approved: verified && verifiedRecipient, verifiedRecipient, digest: row.digest, row };
}


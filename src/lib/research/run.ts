import "server-only";

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
import { companies, people } from "@/lib/leads/schema";
import { emailDigest } from "@/lib/imported-leads/activity";
import { normalizedEmail, type Lead } from "@/lib/imported-leads/config";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { researchLead } from "@/lib/imported-leads/operations";
import { checkEmailWithProvider, type SourceEvidence } from "@/lib/imported-leads/research-providers";
import { initialOutreachContext } from "@/lib/initial-outreach/drafts";
import { runResearch } from "./agent";
import { freshness } from "./verify";
import { mirrorImportedResearch, personResearch, recordResearchFailure, ResearchError, storePersonResearch, storeSuppliedResearch, summarize } from "./store";
import { isSuppliedContext, SUPPLIED_CONTEXT_RETRY_MS, type SuppliedRecord } from "./supplied";

const baserowLink = z.object({ tableRef: z.string().regex(/^[a-f0-9]{64}$/), rowId: z.number().int().positive() });
const str = (value: unknown) => typeof value === "string" ? value.trim() : "";

/**
 * Researches one person with the shared research agent (ADR-006 §4). An
 * imported person is researched in Baserow, the source of truth for imported
 * leads, and mirrored; everyone else is researched into the store. The
 * recipient's email is checked with the configured verifier when it is new.
 */
export type ResearchInputs = {
  /** Evidence already bought from SignalHire (the discovery pipeline's phase 2). */
  signalHire?: { evidence: SourceEvidence | null; note: string };
  /** The address already verified (phase 3): stored as checked instead of checking again. */
  verifiedEmail?: { email: string; status: string; checkedAt: Date };
};

export async function researchPerson(personId: string, organization: string, signal: AbortSignal, inputs: ResearchInputs = {}) {
  const [row] = await db.select({ person: people, company: companies }).from(people)
    .leftJoin(companies, and(inOrg(companies), eq(people.companyId, companies.id)))
    .where(and(inOrg(people), eq(people.id, personId)));
  if (!row) throw new ResearchError("Person not found.", 404);
  const { person, company } = row;

  const link = baserowLink.safeParse(person.raw.campaignBaserow);
  if (link.success) {
    const context = await initialOutreachContext(link.data.rowId, link.data.tableRef);
    const sourceEmail = normalizedEmail(context.lead.fields.Email ?? "");
    if (!sourceEmail || sourceEmail !== normalizedEmail(person.email ?? "")) {
      throw new ResearchError("The Baserow email changed. Verify the linked contact before refreshing research.", 409);
    }
    const lead = await researchLead(context.connection, context.lead, organization, signal);
    await mirrorImportedResearch(context.connection.tableRef, lead, { personId });
    const current = await personResearch(personId);
    return current ? summarize(current) : null;
  }

  const name = person.fullName || [person.firstName, person.lastName].filter(Boolean).join(" ");
  const linkedin = person.linkedinUrl ? `https://www.linkedin.com/in/${person.linkedinUrl.replace(/^\/+|\/+$/g, "")}` : "";
  const contact: Lead = { id: 0, fields: {
    Name: name, Company: company?.name ?? "", Email: person.email ?? "", "LinkedIn URL": linkedin, Position: person.title ?? "",
    "Company Website": company?.domain ? `https://${company.domain}` : "", Industry: str(company?.custom.industry) || str(person.custom.industry),
    Location: str(person.custom.location) || str(company?.custom.location),
  } };
  const record = { name, title: person.title ?? "", company: company?.name ?? "", companyDomain: company?.domain ?? "", linkedin };

  const email = normalizedEmail(person.email ?? "");
  const previous = await personResearch(personId);
  const checkEmail = async () => {
    if (!email) return { digest: null, status: null, checkedAt: null };
    const digest = emailDigest(email);
    if (inputs.verifiedEmail && normalizedEmail(inputs.verifiedEmail.email) === email) {
      return { digest, status: inputs.verifiedEmail.status, checkedAt: inputs.verifiedEmail.checkedAt };
    }
    // A recent check of the same address stands; anything else is checked again.
    if (previous?.emailDigest === digest && previous.emailStatus && previous.emailCheckedAt && freshness(previous.emailCheckedAt) === "fresh") {
      return { digest, status: previous.emailStatus, checkedAt: previous.emailCheckedAt };
    }
    const result = await checkEmailWithProvider(email).catch(() => null);
    return { digest, status: result?.status ?? null, checkedAt: result ? new Date() : null };
  };

  const supplied: SuppliedRecord = { name, title: record.title, company: record.company, companyDomain: record.companyDomain,
    industry: contact.fields.Industry || undefined, location: contact.fields.Location || undefined };
  try {
    const stored = await runResearch({
      contact, usageLeadId: person.id, organization, signal, signalHire: inputs.signalHire,
      firstParty: [{ label: "AgentSDR person record", url: linkedin || undefined, text: JSON.stringify(record) }],
    }, async (gathered) => storePersonResearch(personId, gathered, await checkEmail()));
    return summarize(stored);
  } catch (error) {
    if (signal.aborted) throw error;
    const message = error instanceof ImportedLeadError || error instanceof ResearchError ? error.message : "Research could not be completed.";
    // Outside research is enrichment, not a gate: with nothing better on file and at least a name and a
    // company or role to go on, the supplied record becomes the report and writing carries on.
    const usable = previous && previous.status !== "failed" && previous.verification !== "rejected" && freshness(previous.researchedAt) !== "expired"
      && !isSuppliedContext(previous.verificationNotes);
    if (!usable && name && (supplied.company || supplied.title)) {
      return summarize(await storeSuppliedResearch(personId, supplied, message, await checkEmail().catch(() => ({ digest: null, status: null, checkedAt: null }))));
    }
    await recordResearchFailure(personId, message);
    throw error;
  }
}

/**
 * A person's research, run only when there is none to use: research is done
 * once per person and shared by every campaign, Lead Discovery, Imported
 * Leads and Baserow. A failed, rejected or expired report is researched again.
 */
export async function ensurePersonResearch(personId: string, organization: string, signal: AbortSignal) {
  const row = await personResearch(personId);
  // A supplied-context fallback stands for a day, then real research is tried again.
  const retryFallback = row && isSuppliedContext(row.verificationNotes) && Date.now() - row.researchedAt.getTime() > SUPPLIED_CONTEXT_RETRY_MS;
  if (row && row.status !== "failed" && row.verification !== "rejected" && freshness(row.researchedAt) !== "expired" && !retryFallback) return summarize(row);
  return researchPerson(personId, organization, signal);
}

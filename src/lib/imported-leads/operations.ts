import "server-only";

import { and, eq, inArray } from "drizzle-orm";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { withApiUsage } from "@/lib/api-usage/track";
import { emailDigest, leadActivity, leadEligibility } from "./activity";
import { baserowConnection, crmTable, withCrmWrite, type BaserowConnection } from "./baserow";
import { contactFields, identityKeys, linkedinUrl, normalizedEmail, reportFields, validateContact, type ContactField, type Lead } from "./config";
import { ContactSequenceHeld, importedLeadFacts, writeContactFirstTouch, writeContactSequence, type ContactSequenceInput } from "@/lib/outreach/v2/contactSequence.server";
import { ImportedLeadError } from "./errors";
import { importedLeadVerifications } from "./schema";
import { checkEmailWithProvider } from "./research-providers";
import { runResearch, type ResearchOutput } from "@/lib/research/agent";
import { mirrorImportedResearch } from "@/lib/research/store";


function contactSnapshot(lead: Lead) {
  return JSON.stringify([...contactFields, "Contact Suppression", "Reply Status"].map((field) => lead.fields[field as keyof Lead["fields"]] ?? ""));
}

async function assertDistinct(connection: BaserowConnection, lead: Lead, patch: Lead["fields"]) {
  const proposed = identityKeys({ ...lead.fields, ...patch });
  const duplicate = (await connection.identityRows()).find(({ id, fields }) => id !== lead.id &&
    identityKeys(fields).some(({ key }) => proposed.some((value) => value.key === key)));
  if (duplicate) throw new ImportedLeadError(`The contact matches CRM lead #${duplicate.id}. Review those records before changing the identity.`, 409);
}

async function refreshContact(connection: BaserowConnection, original: Lead) {
  const current = await connection.row(original.id);
  if (contactSnapshot(original) !== contactSnapshot(current)) throw new ImportedLeadError("Contact information changed during this operation. Reload and try again.", 409);
  return current;
}

export async function leadDetails(id: number) {
  const connection = await baserowConnection();
  await crmTable(connection);
  const lead = await connection.row(id);
  const [eligibility, activity] = await Promise.all([leadEligibility(lead, connection), leadActivity(lead)]);
  return { lead, eligibility, activity, tableRef: connection.tableRef };
}

export async function deleteImportedLeads(ids: number[], tableRef: string) {
  const connection = await baserowConnection();
  if (tableRef !== connection.tableRef) throw new ImportedLeadError("The selected Baserow table changed. Reload the CRM before deleting.", 409);
  await crmTable(connection);
  return withCrmWrite(connection, async (tx) => {
    await tx.delete(importedLeadVerifications).where(and(inOrg(importedLeadVerifications),
      eq(importedLeadVerifications.origin, connection.origin), eq(importedLeadVerifications.tableId, connection.target),
      inArray(importedLeadVerifications.rowId, ids)));
    await connection.deleteRows(ids);
    return { deleted: ids.length };
  });
}

export async function correctContact(connection: BaserowConnection, lead: Lead, edits: Partial<Record<ContactField, string>>) {
  const { values, errors } = validateContact({ ...Object.fromEntries(contactFields.map((field) => [field, lead.fields[field]])), ...edits });
  if (errors.length) throw new ImportedLeadError(errors.join(" "), 400);
  return withCrmWrite(connection, async (tx) => {
    await refreshContact(connection, lead);
    await assertDistinct(connection, lead, values);
    const emailChanged = normalizedEmail(lead.fields.Email) !== values.Email;
    if (emailChanged) {
      await tx.delete(importedLeadVerifications).where(and(inOrg(importedLeadVerifications),
        eq(importedLeadVerifications.origin, connection.origin), eq(importedLeadVerifications.tableId, connection.target),
        eq(importedLeadVerifications.rowId, lead.id)));
    }
    return connection.update(lead.id, {
      ...values,
      ...(emailChanged ? { "Email Verification": "Unverified", "Verified Email": "", "Verified At": "", "Verification Notes": "" } : {}),
    });
  });
}

export async function verifyContact(connection: BaserowConnection, lead: Lead) {
  const email = normalizedEmail(lead.fields.Email);
  if (!email) throw new ImportedLeadError("Enter a valid email address before verification.");
  return withApiUsage({ leadId: `baserow:${connection.target}:${lead.id}`, agent: "research" }, async () => {
    const result = await checkEmailWithProvider(email).catch((error: unknown) => ({
      status: "Failed", note: error instanceof ImportedLeadError ? error.message : "Email verification failed.",
    }));
    const write = await withCrmWrite(connection, async (tx) => {
      await refreshContact(connection, lead);
      const recorded = { emailDigest: emailDigest(email), status: result.status, checkedAt: new Date() };
      await tx.insert(importedLeadVerifications).values({
        organizationId: currentOrganizationId(), origin: connection.origin, tableId: connection.target, rowId: lead.id, ...recorded,
      }).onConflictDoUpdate({
        target: [importedLeadVerifications.organizationId, importedLeadVerifications.origin, importedLeadVerifications.tableId, importedLeadVerifications.rowId],
        set: recorded,
      });
      return connection.update(lead.id, {
        "Email Verification": result.status, "Verification Notes": result.note,
        "Verified Email": result.status === "Verified" ? email : "",
        "Verified At": result.status === "Verified" ? recorded.checkedAt.toISOString() : "",
      }).then((lead) => ({ lead, error: null }), (error: unknown) => ({ lead: null, error }));
    });
    if (!write.lead) throw write.error;
    return { lead: write.lead, eligibility: await leadEligibility(write.lead, connection) };
  });
}

/**
 * Researches an imported lead and writes the report to its Baserow row, the
 * source of truth for imported leads; the research store mirrors it
 * (ADR-006). The run itself is shared with People research (research/agent.ts).
 */
export async function researchLead(connection: BaserowConnection, lead: Lead, organization: string, signal: AbortSignal) {
  const identity = Object.fromEntries(contactFields.filter((field) => field !== "Email").map((field) => [field, lead.fields[field] ?? ""]));
  const profileInput = linkedinUrl(lead.fields["LinkedIn URL"]);
  try {
    const updated = await runResearch({
      contact: lead, usageLeadId: `baserow:${connection.target}:${lead.id}`, organization, signal,
      firstParty: [{ label: "Imported CRM contact", url: profileInput || undefined, text: JSON.stringify(identity) }],
    }, async ({ output, numbered, notes, enrichment: proposed }) => {
      const sources = numbered.map(({ id, label, url, text }) => ({ label, url, text, id }));
      return withCrmWrite(connection, async () => {
        const current = await refreshContact(connection, lead);
        if (current.fields["Researched At"] !== lead.fields["Researched At"]) {
          throw new ImportedLeadError("Another research run already updated this lead. Reload its details.", 409);
        }
        let enrichment = proposed;
        if (Object.keys(enrichment).length) {
          try { await assertDistinct(connection, lead, enrichment); }
          catch (error) {
            if (!(error instanceof ImportedLeadError) || error.status !== 409) throw error;
            notes.push(error.message);
            enrichment = {};
          }
        }
        const row = await connection.update(lead.id, {
          ...enrichment,
          ...(enrichment.Email ? { "Email Verification": "Unverified", "Verified Email": "", "Verified At": "", "Verification Notes": "" } : {}),
          ...researchReportFields(output, sources, notes),
        });
        return { row, facts: output.facts, numbered };
      });
    });
    await mirrorImportedResearch(connection.tableRef, updated.row, { facts: updated.facts, numbered: updated.numbered }).catch((error: unknown) => {
      console.error("[research] could not mirror imported research:", error instanceof Error ? error.message : "unknown error");
    });
    return updated.row;
  } catch (error) {
    if (error instanceof ImportedLeadError && error.status === 422) {
      await withCrmWrite(connection, async () => {
        const current = await refreshContact(connection, lead);
        if (current.fields["Research Summary"]?.trim() || current.fields["Researched At"] !== lead.fields["Researched At"]) return;
        await connection.update(lead.id, { "Research Status": "Failed", "Research Notes": error.message });
      });
    }
    throw error;
  }
}

/** A research report as the Baserow CRM table's report columns (imported leads and the discovery pipeline). */
export function researchReportFields(output: Omit<ResearchOutput, "facts">, sources: { id: number; label: string; url?: string; text: string }[], notes: string[], researchedAt = new Date()): Lead["fields"] {
  const label = (id: number) => sources.find((source) => source.id === id)?.label ?? "source";
  return {
    "Research Summary": output.summary,
    "Company Research": output.companyResearch,
    "Contact Research": output.contactResearch,
    "Sales Intelligence": output.salesIntelligence,
    "ICP Fit": output.icpFit.value,
    "ICP Reason": formatReason(output.icpFit),
    "Lead Temperature": output.temperature.value,
    "Temperature Reason": formatReason(output.temperature),
    "Buying Intent": output.intent.value,
    "Intent Reason": formatReason(output.intent),
    "Intent Evidence": [output.buyingSignalQuote.trim(), ...output.intent.evidence.map((id) => `[${id}] ${label(id)}`)].filter(Boolean).join("\n"),
    "Research Confidence": sources.length < 2 ? "Low" : output.confidence,
    "Recommended Service": output.recommendedService,
    "Recommended Sales Approach": output.salesApproach,
    "Suggested Email Angle": output.emailAngle,
    "Research Sources": JSON.stringify(sources),
    "Research Status": notes.length || sources.length < 2 ? "Partial" : "Complete",
    "Research Notes": notes.join("\n"),
    "Researched At": researchedAt.toISOString(),
  };
}

function formatReason(value: { reason: string; evidence: number[] }) {
  return value.evidence.length ? `${value.reason} (${value.evidence.map((id) => `[${id}]`).join(", ")})` : value.reason;
}

/**
 * The lead's five emails as the Sequence writer would write them (a Corporate
 * sequence starting today), for review only: nothing is saved, sent or enrolled.
 */
export async function previewMessage(connection: BaserowConnection, lead: Lead, organization: string, signal: AbortSignal) {
  const eligibility = await leadEligibility(lead, connection);
  if (eligibility.suppressed) throw new ImportedLeadError("This lead has opted out or is suppressed.");
  if (!lead.fields["Research Summary"]?.trim()) throw new ImportedLeadError("Run lead research before generating a preview.");
  const emails = await writeImportedLeadSequence(connection, lead, organization, signal);
  const [initial, ...followUps] = emails.map(({ subject, bodyText, angle }) => ({ subject, bodyText, angle }));
  return { initial, followUps };
}

/** An imported lead as the V2 writers' contact input. */
function importedLeadContact(connection: BaserowConnection, lead: Lead, organization: string, signal: AbortSignal): ContactSequenceInput {
  const fields = lead.fields;
  const domain = fields["Company Website"]?.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").replace(/^www\./i, "") || null;
  return {
    key: `baserow:${connection.target}:${lead.id}`, organizationName: organization,
    person: { fullName: fields.Name?.trim() || null, title: fields.Position?.trim() || null, email: null },
    company: fields.Company?.trim() || domain ? { name: fields.Company?.trim() || null, domain } : null,
    facts: importedLeadFacts(fields, reportFields),
    factsVerified: ["Complete", "Partial"].includes(fields["Research Status"] ?? ""),
    signal,
  };
}

const readableHold = async <T>(write: () => Promise<T>) => {
  try {
    return await write();
  } catch (error) {
    if (error instanceof ContactSequenceHeld) throw new ImportedLeadError(error.message, 422);
    throw error;
  }
};

/** Runs the Sequence writer for an imported lead (a sample of all five); a held sequence becomes a readable error. */
export function writeImportedLeadSequence(connection: BaserowConnection, lead: Lead, organization: string, signal: AbortSignal) {
  return readableHold(() => writeContactSequence(importedLeadContact(connection, lead, organization, signal)));
}

/** Runs the First-touch writer for an imported lead (the email the composer saves); a hold becomes a readable error. */
export function writeImportedLeadFirstTouch(connection: BaserowConnection, lead: Lead, organization: string, signal: AbortSignal) {
  return readableHold(() => writeContactFirstTouch(importedLeadContact(connection, lead, organization, signal)));
}

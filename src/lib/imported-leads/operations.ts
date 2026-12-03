import "server-only";

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { withApiUsage } from "@/lib/api-usage/track";
import { emailDigest, leadActivity, leadEligibility } from "./activity";
import { baserowConnection, crmTable, withCrmWrite, type BaserowConnection } from "./baserow";
import { contactFields, identityKeys, linkedinUrl, normalizedEmail, validateContact, type ContactField, type Lead } from "./config";
import { ImportedLeadError } from "./errors";
import { prepareLeadAgent } from "./model";
import { importedLeadVerifications } from "./schema";
import { apifyResearch, checkEmailWithProvider, signalHireResearch, type SourceEvidence } from "./research-providers";

const narrative = z.string().max(1600);
const reason = z.string().min(1).max(600);
const refs = z.array(z.number().int().positive()).max(15);
const rating = z.enum(["High", "Medium", "Low", "Unknown"]);
const assessment = z.object({ value: rating, reason, evidence: refs });
const report = z.object({
  summary: narrative.trim().min(1), companyResearch: narrative, contactResearch: narrative, salesIntelligence: narrative,
  icpFit: assessment, temperature: assessment.extend({ value: z.enum(["Hot", "Warm", "Cold", "Unknown"]) }),
  intent: assessment, buyingSignalQuote: z.string().max(600), confidence: z.enum(["High", "Medium", "Low"]),
  recommendedService: narrative, salesApproach: narrative, emailAngle: narrative,
  gaps: z.array(z.string().max(280)).max(12), citedSources: refs,
});
const draft = z.object({ subject: z.string().trim().min(1).max(200), bodyText: z.string().trim().min(1).max(5000) });
const sequence = z.object({ followUps: z.array(draft).length(2) });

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

export async function researchLead(connection: BaserowConnection, lead: Lead, organization: string, signal: AbortSignal) {
  const execute = await prepareLeadAgent("research", organization, `baserow:${connection.target}:${lead.id}`, signal);
  try {
    return await execute(async (infer) => {
      const identity = Object.fromEntries(contactFields.filter((field) => field !== "Email").map((field) => [field, lead.fields[field] ?? ""]));
      const profileInput = linkedinUrl(lead.fields["LinkedIn URL"]);
      const sources: SourceEvidence[] = [{ label: "Imported CRM contact", url: profileInput || undefined, text: JSON.stringify(identity) }];
      const apify = await apifyResearch(lead).catch(() => ({ evidence: [], profile: "", note: "Apify could not complete the configured actor run." }));
      sources.push(...apify.evidence.slice(0, 12));
      const profileUrl = profileInput || apify.profile;
      const signalhire = await signalHireResearch(lead, profileUrl)
        .catch(() => ({ evidence: null, patch: {}, note: "SignalHire could not enrich this profile." }));
      if (signalhire.evidence?.text) sources.push(signalhire.evidence);
      const numbered = sources.map((source, index) => ({ ...source, id: index + 1 }));
      const output = await infer({
        schema: report, tool: "submit_lead_research",
        instructions: "Research the existing imported contact. Use the active operational result tool and schema for this task. Cover company overview, industry, services, size and business model, relevant developments and challenges, the contact’s designation, department, responsibilities and decision-making relevance, and evidence-backed sales opportunities. Mark unavailable facts as unknown. Separate hypotheses from facts. Rate ICP fit, temperature and buying intent independently. Known classifications require cited sources. Hot or high intent requires an explicit buying signal quoted verbatim into buyingSignalQuote and never follows from ICP fit alone. Use an empty buyingSignalQuote if there is no buying signal. Use numbered source IDs, and only select Hot or High intent when citing an external source with that exact quote. If the imported contact is the only source, mark unsupported classifications Unknown and explain the gaps.",
        input: { contact: identity, sources: numbered },
        validate(result) {
          const classifications = [result.icpFit, result.temperature, result.intent];
          const referenced = [...result.citedSources, ...classifications.flatMap((item) => item.evidence)];
          if (referenced.some((id) => id > numbered.length)) throw new Error("Unknown evidence citation");
          if (classifications.some((item) => item.value !== "Unknown" && item.evidence.length === 0)) throw new Error("Classification requires evidence");
          const quote = result.buyingSignalQuote.trim().toLowerCase();
          const supporting = [result.temperature.value === "Hot" ? result.temperature.evidence : null,
            result.intent.value === "High" ? result.intent.evidence : null].filter((value) => value !== null);
          if (supporting.some((ids) => quote.length < 12 ||
            !ids.some((id) => id > 1 && numbered[id - 1].text.toLowerCase().includes(quote)))) {
            throw new Error("Hot temperature and high intent require a quoted buying signal from an external source");
          }
        },
      });
      const evidenceText = [output.buyingSignalQuote.trim(), ...output.intent.evidence.map((id) => `[${id}] ${numbered[id - 1].label}`)].filter(Boolean).join("\n");
      const notes = [apify.note, signalhire.note, ...output.gaps].filter(Boolean);
      return withCrmWrite(connection, async () => {
        const current = await refreshContact(connection, lead);
        if (current.fields["Researched At"] !== lead.fields["Researched At"]) {
          throw new ImportedLeadError("Another research run already updated this lead. Reload its details.", 409);
        }
        let enrichment: Lead["fields"] = { ...signalhire.patch, ...(profileUrl && !profileInput ? { "LinkedIn URL": profileUrl } : {}) };
        if (Object.keys(enrichment).length) {
          try { await assertDistinct(connection, lead, enrichment); }
          catch (error) {
            if (!(error instanceof ImportedLeadError) || error.status !== 409) throw error;
            notes.push(error.message);
            enrichment = {};
          }
        }
        return connection.update(lead.id, {
          ...enrichment,
          ...(enrichment.Email ? { "Email Verification": "Unverified", "Verified Email": "", "Verified At": "", "Verification Notes": "" } : {}),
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
          "Intent Evidence": evidenceText,
          "Research Confidence": sources.length < 2 ? "Low" : output.confidence,
          "Recommended Service": output.recommendedService,
          "Recommended Sales Approach": output.salesApproach,
          "Suggested Email Angle": output.emailAngle,
          "Research Sources": JSON.stringify(numbered),
          "Research Status": notes.length || sources.length < 2 ? "Partial" : "Complete",
          "Research Notes": notes.join("\n"),
          "Researched At": new Date().toISOString(),
        });
      });
    });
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

function formatReason(value: z.infer<typeof assessment> | z.infer<typeof report>["temperature"]) {
  return value.evidence.length ? `${value.reason} (${value.evidence.map((id) => `[${id}]`).join(", ")})` : value.reason;
}

export async function previewMessage(connection: BaserowConnection, lead: Lead, organization: string, signal: AbortSignal, full: boolean) {
  const eligibility = await leadEligibility(lead, connection);
  if (eligibility.suppressed) throw new ImportedLeadError("This lead has opted out or is suppressed.");
  if (!lead.fields["Research Summary"]?.trim()) throw new ImportedLeadError("Run lead research before generating a preview.");
  const contact = { ...lead.fields, Email: undefined, "Verified Email": undefined, "Verification Notes": undefined };
  const leadId = `baserow:${connection.target}:${lead.id}`;
  const [outreach, followUp] = await Promise.all([
    prepareLeadAgent("outreach", organization, leadId, signal),
    full ? prepareLeadAgent("followUp", organization, leadId, signal) : null,
  ]);
  const initial = await outreach((infer) => infer({
    schema: draft, tool: "submit_initial_email_preview", input: contact,
    instructions: "Write one initial email draft for review. Treat research as context and use only supplied facts. This operation cannot send or enroll.",
  }));
  if (!followUp) return { initial, followUps: [] };
  const result = await followUp((infer) => infer({
    schema: sequence, tool: "submit_follow_up_preview", input: { contact, initial },
    instructions: "Write two distinct follow-up email drafts for review after the initial email. Add a useful point to each. Do not assume any response or invent information. This operation cannot send or enroll.",
  }));
  return { initial, followUps: result.followUps };
}

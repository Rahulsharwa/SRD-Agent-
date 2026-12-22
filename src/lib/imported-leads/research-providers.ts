import "server-only";

import { get } from "node:https";
import { z } from "zod";
import { ApiBudgetExceeded } from "@/lib/api-usage/budgets";
import { trackApiRequest } from "@/lib/api-usage/track";
import { loadProviderConnection } from "@/lib/v2/provider-config";
import { identityText, linkedinUrl, normalizedEmail, website, type Lead } from "./config";
import { ImportedLeadError } from "./errors";

/** What a caller shows when an API usage budget refused a paid provider call. */
export const BUDGET_PAUSED = (provider: string) => `An API usage budget paused ${provider}. Raise it on API Usage, then try again.`;

export type SourceEvidence = { label: string; url?: string; text: string };
const bounded = (value: unknown, limit = 400) => typeof value === "string" ? value.trim().slice(0, limit) : "";

async function post(provider: "apify" | "signalhire", action: string, url: string, headers: Record<string, string>, input: unknown, timeout: number, inspect?: Parameters<typeof trackApiRequest>[3]) {
  const response = await trackApiRequest(provider, action, () => fetch(url, {
    method: "POST", headers: { ...headers, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(input), signal: AbortSignal.timeout(timeout), cache: "no-store", redirect: "error",
  }), inspect, { paid: true });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ImportedLeadError(`${provider === "apify" ? "Apify" : "SignalHire"} returned HTTP ${response.status}.`);
  }
  return response.json();
}

type ResearchInputValues = { contactName: string; company: string; industry: string; position: string; companyWebsite: string; linkedinUrl: string };
function fillInput(input: unknown, values: ResearchInputValues): unknown {
  if (typeof input === "string") return input.replace(/\{\{(contactName|company|industry|position|companyWebsite|linkedinUrl)\}\}/g,
    (_, key: keyof ResearchInputValues) => values[key]);
  if (Array.isArray(input)) return input.map((part) => fillInput(part, values));
  if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, fillInput(value, values)]));
  return input;
}

function sourceDomain(value: string, hosts: string[]) {
  const url = website(value);
  return url && hosts.includes(new URL(url).hostname.toLowerCase()) ? url : "";
}

export async function apifyResearch(lead: Lead) {
  const provider = await loadProviderConnection("apify");
  if (!provider?.values.actorId) return { evidence: [], profile: "", note: "No Apify research actor is configured." };
  const { values } = provider;
  const leadValues = lead.fields;
  const hosts = (values.approvedHosts ?? "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  const input = JSON.parse(values.actorInput);
  const dataset = await post("apify", "research_imported_lead",
    `https://api.apify.com/v2/acts/${encodeURIComponent(values.actorId)}/run-sync-get-dataset-items?timeout=18&limit=15&maxItems=15`,
    { Authorization: `Bearer ${provider.secret}` }, fillInput(input, {
      contactName: leadValues.Name ?? "", company: leadValues.Company ?? "", industry: leadValues.Industry ?? "",
      position: leadValues.Position ?? "", linkedinUrl: linkedinUrl(leadValues["LinkedIn URL"]),
      companyWebsite: sourceDomain(leadValues["Company Website"] ?? "", hosts),
    }), 22_000);
  const rows = z.array(z.record(z.string(), z.unknown())).parse(dataset).slice(0, 15);
  const output = JSON.parse(values.actorOutput) as { url: string; text: string; name?: string; company?: string; position?: string; linkedin?: string };
  const candidates = new Set<string>();
  const evidence: SourceEvidence[] = [];
  for (const row of rows) {
    const profile = linkedinUrl(output.linkedin ? bounded(row[output.linkedin]) : "");
    const matchesContact = profile && output.name && output.company && output.position &&
      identityText(leadValues.Name) && identityText(leadValues.Company) && identityText(leadValues.Position) &&
      identityText(bounded(row[output.name])) === identityText(leadValues.Name) &&
      identityText(bounded(row[output.company])) === identityText(leadValues.Company) &&
      identityText(bounded(row[output.position])) === identityText(leadValues.Position);
    if (matchesContact) candidates.add(profile);
    const url = sourceDomain(bounded(row[output.url], 1200), hosts);
    const content = bounded(row[output.text], 1400);
    if (url && content) evidence.push({ label: "Approved website via Apify", url, text: content });
  }
  const profile = candidates.size === 1 ? [...candidates][0] : "";
  return { evidence, profile, note: candidates.size > 1 ? "Apify returned multiple matching profiles. Review the LinkedIn URL manually." : evidence.length || profile ? "" : "Apify found no confirmed profile or approved website evidence." };
}

const signalRow = z.object({
  item: z.string(), status: z.string(),
  candidate: z.object({
    fullName: z.string().nullish(), headLine: z.string().nullish(),
    experience: z.array(z.object({
      current: z.boolean().optional(), company: z.string().nullish(), position: z.string().nullish(),
      companySize: z.string().nullish(), industry: z.string().nullish(), summary: z.string().nullish(), website: z.string().nullish(),
    })).nullish(),
    contacts: z.array(z.object({ type: z.string(), subType: z.string().nullish(), value: z.string() })).nullish(),
  }).nullish(),
});
const signalResponse = z.array(signalRow);
const providerText = (value: unknown) => /^n\/a$/i.test(bounded(value)) ? "" : bounded(value);

export async function signalHireResearch(lead: Lead, profile: string) {
  const provider = profile ? await loadProviderConnection("signalhire") : null;
  if (!profile || !provider) return { note: profile ? "SignalHire is not configured." : "No confirmed LinkedIn profile is available.", evidence: null, patch: {} };
  const body = await post("signalhire", "enrich_linkedin_profile", "https://www.signalhire.com/api/v1/candidate/search", { apikey: provider.secret },
    { items: [profile], withoutWaterfall: true }, 15_000, async (response) => {
      const result = signalResponse.safeParse(await response.clone().json());
      const consumed = result.success ? result.data.filter((row) => row.status === "success" && row.candidate).length : null;
      return { credits: consumed === null ? null : String(consumed), providerError: !result.success || result.data.some(({ status }) => !["success", "failed"].includes(status)) };
    });
  const row = signalResponse.parse(body).find((item) => linkedinUrl(item.item) === profile);
  const candidate = row?.status === "success" ? row.candidate : null;
  if (!candidate) return { note: "SignalHire did not return enrichment for the selected profile.", evidence: null, patch: {} };
  const role = candidate.experience?.find((job) => job.current &&
    (!lead.fields.Company || identityText(job.company ?? "") === identityText(lead.fields.Company)));
  if ((lead.fields.Name && identityText(candidate.fullName ?? "") !== identityText(lead.fields.Name)) || (lead.fields.Company && !role)) {
    return { note: "SignalHire returned a different name or current employer. Review the profile manually.", evidence: null, patch: {} };
  }
  const emails = [...new Set((candidate.contacts ?? [])
    .filter(({ type, subType }) => type === "email" && subType === "work").map(({ value }) => normalizedEmail(value)).filter(Boolean))];
  const patch: Lead["fields"] = {};
  if (!lead.fields.Email && emails.length === 1) patch.Email = emails[0];
  if (!lead.fields.Industry && providerText(role?.industry)) patch.Industry = providerText(role?.industry);
  if (!lead.fields.Position && providerText(role?.position)) patch.Position = providerText(role?.position);
  if (!lead.fields["Company Website"] && website(role?.website ?? "")) patch["Company Website"] = website(role?.website ?? "").slice(0, 500);
  if (!lead.fields.Name && providerText(candidate.fullName)) patch.Name = providerText(candidate.fullName);
  if (!lead.fields.Company && providerText(role?.company)) patch.Company = providerText(role?.company);
  const evidence = {
    label: "SignalHire professional profile", url: profile,
    text: [candidate.fullName, candidate.headLine, role?.position, role?.company, role?.companySize, role?.industry, role?.summary]
      .map(providerText).filter(Boolean).join(" · ").slice(0, 1500),
  };
  return { note: "", evidence, patch };
}

/** EmailVerify's own answer for one address ({ status, subStatus } as it gave them). */
export async function verifyEmailStatus(email: string) {
  const connection = await loadProviderConnection("emailverify");
  if (!connection) throw new ImportedLeadError("Connect EmailVerify in Tools Settings.");
  const url = new URL("https://app.emailverify.io/api/v1/validate");
  url.searchParams.set("key", connection.secret);
  url.searchParams.set("email", email);
  const response = await trackApiRequest("emailverify", "verify_contact", () => new Promise<Response>((resolve, reject) => {
    const request = get(url, { signal: AbortSignal.timeout(10_000), headers: { Accept: "application/json" } }, (incoming) => {
      let body = "";
      incoming.on("error", reject);
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk) => {
        body += chunk;
        if (body.length > 32_000) request.destroy();
      });
      incoming.on("end", () => {
        const status = incoming.statusCode ?? 502;
        resolve(new Response([204, 205, 304].includes(status) ? null : body, { status }));
      });
    });
    request.on("error", reject);
    // EmailVerify bills one credit per address checked and reports no price.
  }), async () => ({ credits: "1" }), { paid: true }).catch((error: unknown) => {
    if (error instanceof ApiBudgetExceeded) throw new ImportedLeadError(BUDGET_PAUSED("EmailVerify"), 409, "budget_limit");
    throw new ImportedLeadError("EmailVerify could not be reached.");
  });
  if (!response.ok) throw new ImportedLeadError(`EmailVerify returned HTTP ${response.status}.`);
  const parsed = z.object({ email: z.string(), status: z.string(), sub_status: z.string().max(80) }).safeParse(await response.json().catch(() => null));
  if (!parsed.success || normalizedEmail(parsed.data.email) !== email) throw new ImportedLeadError("EmailVerify returned an unexpected result.");
  return { status: parsed.data.status, subStatus: parsed.data.sub_status };
}

export async function checkEmailWithProvider(email: string) {
  const { status, subStatus } = await verifyEmailStatus(email);
  if (status === "valid" && subStatus === "permitted") return { status: "Verified", note: "EmailVerify confirmed the address as permitted." };
  return { status: status === "invalid" ? "Invalid" : "Review", note: "EmailVerify did not confirm this address as permitted." };
}

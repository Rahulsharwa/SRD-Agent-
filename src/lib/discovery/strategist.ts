import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { agentModelHistory } from "@/lib/agent-models/store";
import { starterPrompt } from "@/lib/agent-prompts/config";
import { currentPublishedPrompt } from "@/lib/agent-prompts/store";
import { getByokSettings } from "@/lib/ai/byok";
import { apiUsageEvents } from "@/lib/api-usage/schema";
import { db } from "@/lib/db";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { countryCodeFor, countryName, normalizeTerm, type KeywordSpec } from "./keyword";
import { keywordSearch, recentSearchMemory, searchNovelty, type Novelty } from "./memory";
import { companyCandidate, strategistOutput, type CompanyCandidate, type StrategistOutput } from "./recommendation-schema";
import { discoveryCampaigns } from "./schema";
import { DiscoveryError, getDiscoveryCampaign, saveDiscoveryConfiguration } from "./store";
import { strategistFixture } from "./strategist-fixtures";

type ProposedKeyword = StrategistOutput["keywords"][number] & { spec: KeywordSpec; novelty: Novelty };
export type RecommendationPayload = {
  keywords: ProposedKeyword[];
  companies: Array<StrategistOutput["companies"][number] & { verified: false }>;
  warnings: string[];
  evidence: Record<string, string>;
  tokens: { input: number; output: number; simulated: true };
};
type Recommendation = {
  id: string; revision: number; model: string; provider: string; prompt_version: number | null;
  profile_version: number | null; model_version: number | null; payload: RecommendationPayload; created_at: string;
};

export async function recommendationHistory(campaignId: string, revision?: number, requestId?: string) {
  return db.execute<Recommendation>(sql`SELECT id, revision, model, provider, prompt_version, profile_version, model_version, payload, created_at
    FROM discovery_recommendation_sets WHERE organization_id = ${currentOrganizationId()} AND campaign_id = ${campaignId}
    ${revision === undefined ? sql`` : sql`AND revision = ${revision}`}
    ${requestId === undefined ? sql`` : sql`AND id = ${requestId}`}
    ORDER BY created_at DESC LIMIT 20`);
}

export async function generateRecommendations(input: {
  campaignId: string; revision: number; requestId: string; userId: string; candidateNames: string[];
}, modelResponse: (input: Parameters<typeof strategistFixture>[0], context: unknown) => unknown = strategistFixture) {
  const started = Date.now();
  const { campaignId, revision, requestId } = input;
  const previous = (await recommendationHistory(campaignId, revision, requestId))[0];
  if (previous) return previous;
  const [current, profile, prompt, modelHistory, byok, memory, crm] = await Promise.all([
    getDiscoveryCampaign(campaignId), approvedOrganizationProfile(), currentPublishedPrompt("discovery"),
    agentModelHistory("discovery"), getByokSettings(), recentSearchMemory(),
    db.execute<{ category: string; count: number }>(sql`SELECT category_key AS category, count(*)::int AS count FROM crm_records
      WHERE organization_id = ${currentOrganizationId()} AND category_key IS NOT NULL GROUP BY category_key ORDER BY category_key`),
  ]);
  if (current.campaign.revision !== revision) throw new DiscoveryError("This configuration changed. Reload before generating suggestions.");
  if (current.config.method === "profile") throw new DiscoveryError("Profile import does not use recommendations.", 422);

  const [configured] = modelHistory;
  const selected = configured?.settings.primary ?? byok.defaultModel;
  const model = selected?.modelId ?? "fixture/discovery-strategist";
  const provider = selected?.provider ?? "fixture";
  const evidence: Record<string, string> = { campaign: "Current campaign revision " + revision };
  if (profile) evidence.profile = "Approved Organization Intelligence v" + profile.version;
  if (crm.length) evidence.crm = "Workspace CRM qualification aggregates";
  for (const entry of memory) evidence["memory:" + entry.fingerprint] = "Recorded " + entry.kind + " history · " + entry.state;
  const candidatesByName = new Map<string, CompanyCandidate>();
  if (current.config.method === "company") {
    for (const name of current.config.companies) candidatesByName.set(normalizeTerm(name), { name, domain: null, geography: null, industry: null });
    for (const line of input.candidateNames) {
      const [name, domain, geography, industry, ...extra] = line.split("|").map((item) => item.trim());
      const candidate = companyCandidate.safeParse({ name, domain: domain?.toLowerCase() || null, geography: geography || null, industry: industry || null });
      if (!candidate.success || extra.length) throw new DiscoveryError("Use Company | optional domain | geography | industry for each candidate.", 422);
      candidatesByName.set(normalizeTerm(name), candidate.data);
    }
  }
  const candidates = [...candidatesByName.values()];
  candidates.forEach((_, index) => { evidence["candidate:" + index] = "Operator-supplied company"; });

  const warnings = [
    ...(!profile ? ["No approved Organization Intelligence profile. Business facts have not been inferred."] : []),
    ...(profile && !profile.profile.sales.icp ? ["The approved profile has no ICP. Alignment scores are illustrative."] : []),
    ...(profile && !profile.profile.services.length ? ["The approved profile has no products or services."] : []),
  ];
  const instructions = prompt ?? starterPrompt("discovery");
  const context = {
    date: new Date().toISOString(), organization: profile?.profile ?? null, campaign: current.config,
    memory, qualification: crm, evidence, candidates,
    protectedRules: "Recommend preparation only. Use supplied evidence. Never change filters or select an execution, provider operation or recipient.",
    systemPrompt: instructions.systemPrompt, userPrompt: instructions.userPrompt,
  };
  // Production model requests remain disabled. This injectable boundary makes malformed/mock responses testable.
  let response: unknown;
  let modelError = false;
  try {
    response = modelResponse({
      method: current.config.method, candidates, evidence: Object.keys(evidence),
      country: current.config.method === "keyword" && current.config.keywords[0]?.countryCode
        ? countryName(current.config.keywords[0].countryCode) : undefined,
    }, context);
  } catch { modelError = true; }
  const parsed = strategistOutput.safeParse(response);
  const valid = parsed.success && [...parsed.data.keywords, ...parsed.data.companies].every((row) => row.evidence.every((id) => Object.hasOwn(evidence, id)))
    && (current.config.method === "keyword" ? !parsed.data.companies.length
      : !parsed.data.keywords.length && parsed.data.companies.every((company) => {
        const supplied = candidatesByName.get(normalizeTerm(company.name));
        return Boolean(supplied && (["domain", "geography", "industry"] as const).every((field) => company[field] === null || company[field] === supplied[field]));
      }));
  if (!valid || !parsed.success) {
    await db.insert(apiUsageEvents).values({
      organizationId: currentOrganizationId(), provider: "discovery-fixture", agent: "discovery", action: "recommendations",
      campaignId, executionId: requestId, requestId, model, promptVersion: prompt?.version, profileVersion: profile?.version,
      status: modelError ? "transport_error" : "provider_error", errorCode: modelError ? "fixture_model_failure" : "invalid_fixture_output", latencyMs: Date.now() - started,
      pricingSnapshot: { simulated: true, selectedProvider: provider },
    });
    throw new DiscoveryError(modelError ? "The fixture model did not return a result." : "The strategist returned invalid or unsupported evidence. No recommendations were saved.", 422);
  }
  const exclusion = (value?: string) => new Set((value ?? "").split(/[,;\n]/).map(normalizeTerm).filter(Boolean));
  const sales = profile?.profile.sales;
  const excludedCountries = new Set([...exclusion(sales?.excludedCountries)].map(countryCodeFor));
  const excludedRoles = exclusion(sales?.excludedRoles);
  const excludedIndustries = exclusion(sales?.excludedIndustries);
  const excludedCompanies = exclusion(sales?.excludedCompanies);
  const keywords: ProposedKeyword[] = [];
  const seen = new Set<string>();
  for (const row of parsed.data.keywords) {
    const code = countryCodeFor(row.country)!;
    if (excludedCountries.has(code) || excludedRoles.has(normalizeTerm(row.position)) || excludedIndustries.has(normalizeTerm(row.industry))) continue;
    const spec = { industry: row.industry, position: row.position, countryCode: code, filters: row.filters };
    const key = keywordSearch(spec).fingerprint;
    if (seen.has(key)) continue;
    seen.add(key);
    const novelty = await searchNovelty(spec);
    keywords.push({ ...row, country: countryName(code), countryCode: code, spec, novelty });
  }
  const tokens = { input: Math.ceil(JSON.stringify(context).length / 4), output: Math.ceil(JSON.stringify(parsed.data).length / 4), simulated: true as const };
  const payload: RecommendationPayload = { keywords,
    companies: [...new Map(parsed.data.companies.filter((company) => !excludedCompanies.has(normalizeTerm(company.name))).map((company) => [normalizeTerm(company.name), { ...company, verified: false as const }])).values()],
    warnings: [...new Set([...warnings, ...parsed.data.missingInformation])], evidence, tokens };

  return db.transaction(async (tx) => {
    const org = currentOrganizationId();
    const [row] = await tx.select({ revision: discoveryCampaigns.revision }).from(discoveryCampaigns)
      .where(and(inOrg(discoveryCampaigns), eq(discoveryCampaigns.id, campaignId))).for("update");
    if (row?.revision !== revision) throw new DiscoveryError("This configuration changed. Reload before generating suggestions.");
    const [saved] = await tx.execute<Recommendation>(sql`INSERT INTO discovery_recommendation_sets
      (organization_id, id, campaign_id, revision, prompt_version, profile_version, model_version, model, provider, requested_by, payload)
      VALUES (${org}, ${requestId}, ${campaignId}, ${revision}, ${prompt?.version ?? null}, ${profile?.version ?? null},
        ${configured?.version ?? null}, ${model}, ${provider}, ${input.userId}, ${JSON.stringify(payload)}::jsonb)
      ON CONFLICT (id) DO NOTHING
      RETURNING id, revision, model, provider, prompt_version, profile_version, model_version, payload, created_at`);
    if (!saved) {
      const [duplicate] = await tx.execute<Recommendation>(sql`SELECT * FROM discovery_recommendation_sets
        WHERE organization_id = ${org} AND id = ${requestId} AND campaign_id = ${campaignId} AND revision = ${revision}`);
      if (!duplicate) throw new DiscoveryError("This recommendation request is unavailable.", 404);
      return duplicate;
    }
    await tx.insert(apiUsageEvents).values({
      organizationId: org, provider: "discovery-fixture", agent: "discovery", action: "recommendations",
      campaignId, executionId: requestId, requestId, model, promptVersion: prompt?.version, profileVersion: profile?.version,
      inputTokens: tokens.input, outputTokens: tokens.output, totalTokens: tokens.input + tokens.output, latencyMs: Date.now() - started,
      status: "success", pricingSnapshot: { simulated: true, selectedProvider: provider },
    });
    return saved;
  });
}

export async function applyRecommendations(campaignId: string, revision: number, requestId: string, indexes: number[], actor: string) {
  const [set] = await recommendationHistory(campaignId, revision, requestId);
  if (!set) throw new DiscoveryError("Recommendation set unavailable.", 404);
  const { config, campaign } = await getDiscoveryCampaign(campaignId);
  if (campaign.revision !== revision) throw new DiscoveryError("This configuration changed. Reload before selecting suggestions.");
  if (new Set(indexes).size !== indexes.length) throw new DiscoveryError("Choose each suggestion once.", 422);
  if (config.method === "keyword") {
    const rows = indexes.map((index) => set.payload.keywords[index]);
    if (rows.some((row) => !row)) throw new DiscoveryError("Choose valid keyword suggestions.", 422);
    const keywords: KeywordSpec[] = [];
    for (const { spec } of rows) {
      const novelty = await searchNovelty(spec);
      if (novelty.status === "completed" || novelty.status === "exhausted") throw new DiscoveryError("Use an explicit, budgeted refresh for completed searches.", 422);
      keywords.push({ ...spec, ...(novelty.status === "partial" ? { policy: "continue" as const } : {}) });
    }
    return saveDiscoveryConfiguration(campaignId, revision, { ...config, keywords }, actor);
  }
  if (config.method !== "company") throw new DiscoveryError("Recommendation set unavailable.", 404);
  const rows = indexes.map((index) => set.payload.companies[index]);
  if (rows.some((row) => !row)) throw new DiscoveryError("Choose valid company suggestions.", 422);
  const companies = [...new Map([...config.companies, ...rows.map((row) => row.name)].map((name) => [normalizeTerm(name), name])).values()];
  if (companies.length > 200) throw new DiscoveryError("The campaign supports up to 200 companies.", 422);
  return saveDiscoveryConfiguration(campaignId, revision, { ...config, companies }, actor);
}

/**
 * The demo's workspace: Tables (folders, workbooks, sheets with finished
 * enrichment runs). (Prospecting, the storefront dataset and its
 * qualification campaigns, was removed with that feature.)
 *
 * Nothing here calls a provider. Enrichment, AI, HTTP and formula cells are
 * written the way the grid worker leaves them after a successful run: the
 * value, `cellMeta` {status: "success", outcome, provider, costCents, runAt}
 * and an audit row in grid_cell_runs. No grid_jobs row exists, so the grid
 * never starts polling.
 */

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { getByokSettings, saveByokSettings } from "@/lib/ai/byok";
import {
  gridCellRuns,
  gridColumns,
  gridFolders,
  gridProviderCredentials,
  gridProviders,
  gridRows,
  gridTables,
  gridWorkbooks,
} from "@/lib/grid/schema";
import type {
  AiConfig,
  AiOutputConfig,
  CellMeta,
  ColumnConfig,
  ColumnType,
  EnrichmentConfig,
  FormulaConfig,
  HttpConfig,
  IntegrationOutputConfig,
  SelectOption,
  TableView,
} from "@/lib/grid/types";
import { encryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { TEAM } from "./content";
import { HOUR, MINUTE, addMs, count, daysAgo, workTime, type DemoContext } from "./context";


const lcFirst = (s: string) => (s ? s[0].toLowerCase() + s.slice(1) : s);

// ---------------------------------------------------------------------------
// Grid plumbing
// ---------------------------------------------------------------------------

type ColDef = {
  key: string;
  name: string;
  type: ColumnType;
  config?: ColumnConfig;
  dependsOn?: string[];
  autoRun?: boolean;
};

type SheetRow = { cells: Record<string, unknown>; meta: Record<string, CellMeta>; createdAt: Date; updatedAt: Date };

type RunRecord = {
  rowIndex: number;
  columnKey: string;
  provider: string;
  outcome: "hit" | "miss";
  costCents: number;
  latencyMs: number;
  request: unknown;
  response: unknown;
  createdAt: Date;
};

async function createSheet(input: {
  workbookId: string;
  name: string;
  position: number;
  description?: string;
  columns: ColDef[];
  view?: TableView;
  createdAt: Date;
  updatedAt: Date;
}): Promise<string> {
  const [table] = await db
    .insert(gridTables)
    .values({
      organizationId: currentOrg,
      workbookId: input.workbookId,
      name: input.name,
      position: input.position,
      description: input.description ?? null,
      autoRun: true,
      view: input.view ?? {},
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    })
    .returning({ id: gridTables.id });
  await db.insert(gridColumns).values(
    input.columns.map((c, i) => ({
      tableId: table.id,
      key: c.key,
      name: c.name,
      type: c.type,
      config: c.config ?? {},
      dependsOn: c.dependsOn ?? [],
      position: i + 1,
      autoRun: c.autoRun ?? false,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    })),
  );
  return table.id;
}

async function insertSheetRows(tableId: string, rows: SheetRow[], runs: RunRecord[]): Promise<void> {
  const ids: string[] = [];
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const inserted = await db
      .insert(gridRows)
      .values(
        chunk.map((r, j) => ({
          tableId,
          position: i + j + 1,
          cells: r.cells,
          cellMeta: r.meta,
          version: sql<number>`nextval('grid_row_version_seq')`,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        })),
      )
      .returning({ id: gridRows.id });
    ids.push(...inserted.map((x) => x.id));
  }
  for (let i = 0; i < runs.length; i += 200) {
    await db.insert(gridCellRuns).values(
      runs.slice(i, i + 200).map((r) => ({
        tableId,
        rowId: ids[r.rowIndex],
        columnKey: r.columnKey,
        provider: r.provider,
        outcome: r.outcome,
        costCents: String(r.costCents),
        latencyMs: r.latencyMs,
        request: r.request,
        response: r.response,
        createdAt: r.createdAt,
      })),
    );
  }
}

const option = (value: string, color: string): SelectOption => ({ value, label: value, color });

/** A finished run's metadata, as completeJob() writes it. */
const doneMeta = (runAt: Date, provider: string | undefined, costCents: number, outcome: "hit" | "miss" = "hit"): CellMeta => ({
  status: "success",
  outcome,
  ...(provider ? { provider } : {}),
  costCents,
  runAt: runAt.toISOString(),
});

let currentOrg = "";

// ---------------------------------------------------------------------------
// Copy for the account research sheet
// ---------------------------------------------------------------------------

const WHEN = ["this spring", "in March", "last quarter", "over the summer", "earlier this year", "last autumn", "in May", "in June"];

const WHY_BY_FUNDING: Record<string, ((c: Account, w: string) => string)[]> = {
  Seed: [
    (c, w) => `Closed its seed ${w} and is ${c.employees} people, still hiring its first sales roles, so outbound is probably founder-led right now.`,
    (c) => `Only ${c.employees} people but already selling ${lcFirst(c.blurb)}; teams this small usually want pipeline before the next raise.`,
  ],
  "Series A": [
    (c, w) => `Series A ${w} with the team at ${c.employees}; the board will expect a repeatable pipeline motion before a B.`,
    (c) => `Two SDR openings on LinkedIn since the Series A, a sign they are building outbound from scratch in ${c.hq.split(",")[0]}.`,
    (c, w) => `Raised ${w} and is selling ${lcFirst(c.blurb)}; at ${c.employees} people the first outbound hires are usually next.`,
  ],
  "Series B": [
    (c, w) => `Raised a Series B ${w} and is scaling past ${c.employees} people; ${lcFirst(c.blurb)} is a considered purchase, so pipeline coverage is the new bottleneck.`,
    (c) => `New head of sales joined the ${c.hq.split(",")[0]} team this year, usually the moment tooling and process get reviewed.`,
    (c, w) => `Series B ${w}; hiring across sales and CS (${c.employees} people and growing) and needs outbound that scales without more headcount.`,
  ],
  "Series C": [
    (c, w) => `Series C ${w} with ${c.employees} people; now expanding into new regions, which means new pipeline outside the founder network.`,
    (c) => `Running separate SDR teams per segment at ${c.employees} people, a good moment to standardise how those teams prospect.`,
  ],
  Public: [
    (c) => `Public company with about ${c.employees.toLocaleString("en-US")} people; at that size several SDR teams usually prospect in parallel, so a shared view of who to contact pays off quickly.`,
    (c) => `Large, listed and selling ${lcFirst(c.blurb)}; new-logo teams this big tend to measure SDR productivity closely, a natural opening for better prioritisation.`,
  ],
  Private: [
    (c) => `Late-stage private company with about ${c.employees.toLocaleString("en-US")} people; scaling outbound across regions without adding headcount is the usual priority at this stage.`,
    (c) => `Private and growing, selling ${lcFirst(c.blurb)}; teams like this usually run outbound per segment, which makes consistent account research worth standardising.`,
  ],
  "PE-backed": [
    (c) => `Owned by a private-equity sponsor with about ${c.employees.toLocaleString("en-US")} people; efficiency targets usually make cost per meeting a board-level number.`,
    (c) => `Sponsor-backed and selling ${lcFirst(c.blurb)}; replacing manual prospecting with automation is typically an easy case to make here.`,
  ],
  Bootstrapped: [
    (c) => `Profitable and bootstrapped for ${new Date().getFullYear() - c.founded} years; referrals have flattened and outbound is the next lever.`,
    (c) => `Self-funded and ${c.employees} people strong; growth has come from word of mouth, but the market for ${lcFirst(c.blurb)} is getting crowded.`,
  ],
};

const ANGLE_BY_INDUSTRY: Record<string, string[]> = {
  "B2B SaaS": ["Lead with how similar SaaS teams cut research time per account, then offer a 15-minute walkthrough.", "Open on pipeline coverage per rep and ask who owns outbound today."],
  Fintech: ["Open with compliant outreach at scale and mention that every send is logged.", "Lead with speed to first meeting for new enterprise segments."],
  Healthtech: ["Lead with clinic-operations credibility and keep the first email short and plain.", "Reference a peer care-coordination company and ask about referral sources."],
  Logistics: ["Open on lane-by-lane prospecting and how a rep covers more shippers each week.", "Ask who handles seasonal ramp-up outreach."],
  "E-commerce": ["Lead with wholesale buyers and how fast a rep can cover a new retailer list.", "Open on the holiday calendar and the cost of starting late."],
  Cybersecurity: ["Lead with trust: security review is already done, then ask about their mid-market motion.", "Open with the partner-sourced pipeline gap."],
  "Developer tools": ["Open on turning product-qualified signups into booked calls without feeling salesy.", "Lead with how a small team follows up on every team-plan trial."],
  "HR tech": ["Lead with Q4 pipeline for a January buying window.", "Open on how SDRs personalise by headcount and hiring plans."],
  Martech: ["Open with the competitor-acquisition window and offer a side-by-side.", "Lead with sales-assisted motion: who qualifies inbound today?"],
  Edtech: ["Lead with district shortlists and the cost of missing the autumn window.", "Ask who owns partnerships outreach."],
  Proptech: ["Open on property-manager lists by portfolio size.", "Lead with a customer in the same unit-count band."],
  "Climate tech": ["Open on incentives timing and quote-to-install speed.", "Lead with steady lead flow to smooth a lumpy pipeline."],
  Manufacturing: ["Lead with post-show follow-up and a faster path to RFQs.", "Open on the second plant and who is selling the new capacity."],
  Agency: ["Open on new-business consistency after a lost retainer; keep it empathetic.", "Lead with a case study from a similar-sized agency."],
  Insurtech: ["Open on carrier and broker outreach before January renewals.", "Lead with state-by-state launch support."],
  "Legal tech": ["Lead with the 'do more with less' angle for in-house teams.", "Open with the law-firm pilot and ask how they will source the next five."],
};

const MORE_ANGLES: Record<string, string[]> = {
  "B2B SaaS": ["Ask how reps decide which accounts to touch first and offer the ICP scoring sheet as a trade.", "Lead with reply handling: most SaaS teams lose warm replies in the inbox.", "Open with a pipeline-per-rep benchmark from teams their size.", "Reference their pricing change and ask who owns the new sales motion."],
  Fintech: ["Open with a short note on audit trails for every automated message.", "Lead with LinkedIn plus email together for compliance-heavy buyers.", "Ask how they source banking-partner introductions today.", "Reference the compliance hires and offer a security review pack."],
  Healthtech: ["Open with a plain-language note on how clinic ops teams book meetings faster.", "Ask how they handle referral partners and offer a shared tracking sheet.", "Lead with HIPAA-safe handling of lead data, then the demo.", "Reference the health-system win and ask who sells into the next one."],
  Logistics: ["Open with a lane list built from public shipper data.", "Lead with Q4 capacity and why starting in October beats November.", "Ask how brokers split outbound between phone and email.", "Offer a sample list of shippers near the new hub."],
  "E-commerce": ["Open with a retailer shortlist for their wholesale launch.", "Lead with buyer calendars and the cost of a late holiday pitch.", "Ask who owns wholesale outreach and offer a template set.", "Reference their DTC strength and propose a wholesale test."],
  Cybersecurity: ["Lead with the SOC 2 milestone and a mid-market list of buyers who care.", "Open with partner-sourced pipeline and a co-selling template.", "Ask how they qualify inbound from security questionnaires.", "Offer a teardown of their current outbound sequence."],
  "Developer tools": ["Open with a note on following up on every team-plan trial within an hour.", "Lead with open-source contributors who work at target accounts.", "Ask who owns the free-to-paid handoff.", "Reference the team plan launch and offer a trial-signal workflow."],
  "HR tech": ["Open with a January-window plan: who to contact in Q4 and with what.", "Lead with headcount-based personalisation for HR buyers.", "Ask how they reach CHROs versus HR ops managers.", "Offer webinar-attendee follow-up templates."],
  Martech: ["Open with a side-by-side against the acquired competitor.", "Lead with who qualifies inbound leads now that sales is involved.", "Ask how they hand product signups to reps.", "Offer a switching checklist for the competitor's customers."],
  Edtech: ["Open with a district shortlist built from public board agendas.", "Ask who runs partnerships outreach and offer a calendar of budget cycles.", "Lead with the cost of missing the autumn evaluation window.", "Reference the K-12 hire and propose a pilot-follow-up sequence."],
  Proptech: ["Open with property managers grouped by portfolio size.", "Lead with a customer in the same unit-count band.", "Ask how they find portfolio owners beyond the big names.", "Reference the large portfolio win and offer a lookalike list."],
  "Climate tech": ["Open with incentive deadlines and which installers they affect.", "Lead with how steady outbound smooths lumpy project pipeline.", "Ask who qualifies commercial leads before quotes go out.", "Offer a list of facilities teams in their service area."],
  Manufacturing: ["Open with a post-trade-show follow-up cadence.", "Lead with who needs the extra capacity from the second plant.", "Ask how RFQs are triaged and offer a faster path.", "Reference the plant opening and propose a regional list."],
  Agency: ["Open with a quick, empathetic note on rebuilding new-business after a lost retainer.", "Lead with a case study from a similar-sized agency.", "Ask how the new growth lead plans to source pipeline.", "Offer a lookalike client list based on their best retainers."],
  Insurtech: ["Open with broker lists for the new states they filed in.", "Lead with renewal timing and a Q4 outreach plan.", "Ask how carrier introductions happen today.", "Offer a compliance-friendly sequence for state launches."],
  "Legal tech": ["Open with general counsel lists by company size and industry.", "Lead with how law-firm pilots turn into references.", "Ask who owns in-house-legal outreach.", "Offer a short sequence tuned to the budget memo angle."],
};
for (const [k, v] of Object.entries(MORE_ANGLES)) ANGLE_BY_INDUSTRY[k].push(...v);

const STACK = {
  crm: ["HubSpot", "Salesforce", "Pipedrive", "Close"],
  engage: ["Outreach", "Salesloft", "Apollo", "Instantly", "Lemlist"],
  analytics: ["Segment", "Mixpanel", "Amplitude", "Google Analytics 4", "Heap"],
  infra: ["AWS", "Google Cloud", "Vercel", "Cloudflare", "Azure"],
  support: ["Intercom", "Zendesk", "Front", "Help Scout"],
};

type Account = DemoContext["companies"][number];

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

async function seedProviders(ctx: DemoContext): Promise<{ apollo: string; openrouter: string }> {
  const at = daysAgo(ctx, 95);
  const [apollo] = await db
    .insert(gridProviders)
    .values({
      organizationId: ctx.organizationId,
      key: `apollo-${randomUUID()}`,
      name: "Northwind Apollo",
      config: { integrationKey: "apollo", verification: { status: "verified", verifiedAt: at.toISOString() } },
      enabled: true,
      createdAt: at,
      updatedAt: at,
    })
    .returning({ id: gridProviders.id });
  await db.insert(gridProviderCredentials).values({ providerId: apollo.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "demo-apollo-key" }) });

  const [openrouter] = await db
    .insert(gridProviders)
    .values({
      organizationId: ctx.organizationId,
      key: `ai-openrouter-${randomUUID()}`,
      name: "Northwind OpenRouter",
      config: { aiProviderKey: "openrouter", verification: { status: "verified", verifiedAt: at.toISOString() } },
      enabled: true,
      createdAt: at,
      updatedAt: at,
    })
    .returning({ id: gridProviders.id });
  await db
    .insert(gridProviderCredentials)
    .values({ providerId: openrouter.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "demo-openrouter-key", managementKey: "demo-openrouter-management-key" }) });

  const settings = await getByokSettings();
  if (!settings.connectionId) {
    await saveByokSettings({
      connectionId: openrouter.id,
      providers: ["anthropic", "google"],
      modelsByProvider: { anthropic: [AI_MODEL, "anthropic/claude-haiku-4.5"], google: ["google/gemini-2.5-flash"] },
      defaultModel: { provider: "anthropic", modelId: AI_MODEL },
      transcriptionModel: { provider: "google", modelId: "google/gemini-2.5-flash" },
      byokOnlyConfirmed: true,
    });
  }
  count(ctx, "integration accounts for Tables (Apollo, OpenRouter)", 2);
  return { apollo: apollo.id, openrouter: openrouter.id };
}

const AI_MODEL = "anthropic/claude-sonnet-4.5";

function icpScore(ctx: DemoContext, c: Account): number {
  const fit: Record<string, number> = {
    "B2B SaaS": 12, Fintech: 8, "Developer tools": 7, Martech: 10, "HR tech": 8, Cybersecurity: 6, Healthtech: 3, "Legal tech": 5,
    Insurtech: 4, Edtech: 2, Proptech: 4, Logistics: 1, "E-commerce": 0, "Climate tech": -2, Manufacturing: -5, Agency: 6,
  };
  const size = c.employees >= 100 && c.employees <= 700 ? 14 : c.employees > 700 ? 5 : c.employees >= 40 ? 6 : -4;
  const funding: Record<string, number> = { "Series B": 9, "Series A": 7, "Series C": 6, Private: 5, Seed: 2, "PE-backed": 3, Public: 1, Bootstrapped: 0 };
  const raw = 52 + (fit[c.industry] ?? 0) + size + (funding[c.funding] ?? 0) + ctx.rand.int(-9, 13);
  return Math.max(28, Math.min(97, raw));
}

const seenAngles = new Set<string>();

function pickAngle(ctx: DemoContext, c: Account): string {
  const pool = ANGLE_BY_INDUSTRY[c.industry];
  const fresh = pool.filter((a) => !seenAngles.has(a));
  const angle = ctx.rand.pick(fresh.length ? fresh : pool);
  seenAngles.add(angle);
  return angle;
}

function whyNow(ctx: DemoContext, c: Account, seen: Set<string>): { why: string; angle: string } {
  const pool = WHY_BY_FUNDING[c.funding] ?? WHY_BY_FUNDING["Series B"];
  for (let attempt = 0; attempt < 40; attempt++) {
    const why = ctx.rand.pick(pool)(c, ctx.rand.pick(WHEN));
    // Industry hooks stated invented facts ("hiring a RevOps manager right now"); the
    // accounts are real companies now, so the sentence stays general reasoning.
    if (!seen.has(why)) {
      seen.add(why);
      return { why, angle: pickAngle(ctx, c) };
    }
  }
  const why = `${c.name} is ${c.employees} people in ${c.hq.split(",")[0]} and has been growing steadily; outbound is the cheapest next lever.`;
  return { why, angle: pickAngle(ctx, c) };
}

function techStack(ctx: DemoContext): string {
  const parts = [ctx.rand.pick(STACK.crm)];
  if (ctx.rand.chance(0.6)) parts.push(ctx.rand.pick(STACK.engage));
  parts.push(ctx.rand.pick(STACK.analytics));
  if (ctx.rand.chance(0.7)) parts.push(ctx.rand.pick(STACK.infra));
  if (ctx.rand.chance(0.45)) parts.push(ctx.rand.pick(STACK.support));
  return [...new Set(parts)].join(" · ");
}

const STAGE_OPTIONS = [
  option("New", "gray"), option("Researching", "blue"), option("Contacted", "yellow"),
  option("Engaged", "orange"), option("Meeting booked", "green"), option("Not a fit", "red"),
];
const OWNERS = [TEAM.alex.first, TEAM.priya.first, TEAM.jordan.first, TEAM.sam.first, TEAM.lena.first];
const OWNER_OPTIONS = [option("Alex", "purple"), option("Priya", "blue"), option("Jordan", "green"), option("Sam", "orange"), option("Lena", "pink")];

function stageFor(ctx: DemoContext, icp: number): string {
  if (icp >= 85) return ctx.rand.weighted([["Researching", 1], ["Contacted", 3], ["Engaged", 3], ["Meeting booked", 3]] as const);
  if (icp >= 70) return ctx.rand.weighted([["New", 1], ["Researching", 3], ["Contacted", 4], ["Engaged", 2], ["Meeting booked", 1], ["Not a fit", 0.4]] as const);
  if (icp >= 55) return ctx.rand.weighted([["New", 4], ["Researching", 4], ["Contacted", 2], ["Not a fit", 1.5]] as const);
  return ctx.rand.weighted([["New", 3], ["Researching", 2], ["Not a fit", 4]] as const);
}

async function seedAccountsWorkbook(
  ctx: DemoContext,
  folderId: string,
  connections: { apollo: string; openrouter: string },
): Promise<{ accounts: Account[]; contactIds: Set<string> }> {
  const importedAt = workTime(ctx, 41);
  const lastTouched = workTime(ctx, 2);
  const [workbook] = await db
    .insert(gridWorkbooks)
    .values({
      organizationId: ctx.organizationId,
      name: "Q4 target accounts",
      description: "Accounts the team agreed to work this quarter, with research and the people to contact.",
      folderId,
      createdAt: importedAt,
      updatedAt: lastTouched,
    })
    .returning({ id: gridWorkbooks.id });

  const accounts = ctx.rand.shuffle(ctx.companies).slice(0, 60);
  const seenWhy = new Set<string>();
  seenAngles.clear();

  const stageOptions = { options: STAGE_OPTIONS };
  const aiConfig: AiConfig = {
    useCase: "content",
    providerKey: "openrouter",
    modelKey: AI_MODEL,
    upstreamProvider: "anthropic",
    connectionId: connections.openrouter,
    prompt:
      "You are a sales researcher at Northwind. Account: {{company}} ({{website}}), {{industry}}, {{employees}} employees, funding stage {{funding}}. " +
      "In one specific sentence say why this account is worth prioritising now, and suggest the angle for the first email.",
    outputFormat: "fields",
    outputs: [
      { key: "whyNow", name: "Why now", type: "text", description: "One specific sentence on timing." },
      { key: "suggestedAngle", name: "Suggested angle", type: "text", description: "How to open the first email." },
    ],
    outputColumns: { whyNow: "whyNow", suggestedAngle: "suggestedAngle" },
    maxTokens: 400,
  };
  const apolloCompany: EnrichmentConfig = {
    integrationKey: "apollo",
    actionKey: "enrich-company-by-domain",
    handlerKey: "apollo.enrichCompanyByDomain",
    inputs: { domain: { source: "column", columnKey: "website" } },
    outputs: { linkedinUrl: "companyLinkedin" },
    connectionId: connections.apollo,
  };
  const stackHttp: HttpConfig = {
    method: "GET",
    url: "https://api.stackscan.example/v1/technologies?domain={{website}}",
    responsePath: "data.summary",
    providerKey: "stackscan",
    costCents: 0.4,
  };
  const tierFormula: FormulaConfig = { expression: 'IF({{icp}} >= 80, "A", IF({{icp}} >= 60, "B", "C"))' };
  const aiOut = (outputKey: string): AiOutputConfig => ({ sourceColumnKey: "whyNowResearch", outputKey, valueType: "text" });
  const apolloOut: IntegrationOutputConfig = {
    integrationKey: "apollo",
    actionKey: "enrich-company-by-domain",
    sourceColumnKey: "enrichCompanyByDomain",
    outputKey: "linkedinUrl",
    valueType: "url",
  };

  const columns: ColDef[] = [
    { key: "company", name: "Company", type: "text" },
    { key: "website", name: "Website", type: "url" },
    { key: "industry", name: "Industry", type: "text" },
    { key: "employees", name: "Employees", type: "number" },
    { key: "hq", name: "HQ", type: "text" },
    { key: "funding", name: "Funding stage", type: "text" },
    { key: "icp", name: "ICP score", type: "number" },
    { key: "icpTier", name: "ICP tier", type: "formula", config: tierFormula, dependsOn: ["icp"], autoRun: true },
    { key: "stage", name: "Stage", type: "select", config: stageOptions },
    { key: "owner", name: "Owner", type: "select", config: { options: OWNER_OPTIONS } },
    { key: "enrichCompanyByDomain", name: "Enrich company by domain", type: "enrichment", config: apolloCompany, dependsOn: ["website"], autoRun: true },
    { key: "companyLinkedin", name: "Company LinkedIn URL", type: "integration_output", config: apolloOut, dependsOn: ["enrichCompanyByDomain"] },
    { key: "techStack", name: "Tech stack", type: "http", config: stackHttp, dependsOn: ["website"], autoRun: true },
    {
      key: "whyNowResearch", name: "Why now research", type: "ai", config: aiConfig,
      dependsOn: ["company", "website", "industry", "employees", "funding"], autoRun: true,
    },
    { key: "whyNow", name: "Why now", type: "ai_output", config: aiOut("whyNow"), dependsOn: ["whyNowResearch"] },
    { key: "suggestedAngle", name: "Suggested angle", type: "ai_output", config: aiOut("suggestedAngle"), dependsOn: ["whyNowResearch"] },
  ];

  const accountsTable = await createSheet({
    workbookId: workbook.id,
    name: "Accounts",
    position: 1,
    description: "One row per target account.",
    columns,
    view: { pinnedColumns: ["company"], sorts: [{ columnKey: "icp", direction: "desc" }] },
    createdAt: importedAt,
    updatedAt: lastTouched,
  });

  // Each runnable column was added in turn, a while after the import.
  const apolloStart = addMs(importedAt, 6 * MINUTE);
  const stackStart = addMs(importedAt, 31 * MINUTE);
  const aiStart = addMs(importedAt, 58 * MINUTE);
  const rows: SheetRow[] = [];
  const runs: RunRecord[] = [];
  accounts.forEach((c, i) => {
    const icp = icpScore(ctx, c);
    const stage = stageFor(ctx, icp);
    const owner = ctx.rand.weighted([["Alex", 2], ["Priya", 3], ["Jordan", 3], ["Sam", 3], ["Lena", 3]] as const);
    const apolloAt = addMs(apolloStart, i * ctx.rand.int(2500, 6500));
    const stackAt = addMs(stackStart, i * ctx.rand.int(1500, 4500));
    const aiAt = addMs(aiStart, i * ctx.rand.int(5000, 12000));
    const website = `https://${c.domain}`;
    const { why, angle } = whyNow(ctx, c, seenWhy);
    const stack = techStack(ctx);
    const linkedinMiss = ctx.rand.chance(0.07);
    const cells: Record<string, unknown> = {
      company: c.name, website, industry: c.industry, employees: c.employees, hq: c.hq, funding: c.funding,
      icp, icpTier: icp >= 80 ? "A" : icp >= 60 ? "B" : "C", stage, owner,
      enrichCompanyByDomain: linkedinMiss ? null : "Completed",
      ...(linkedinMiss ? {} : { companyLinkedin: `https://www.linkedin.com/company/${c.slug}` }),
      techStack: stack,
      whyNowResearch: "Completed", whyNow: why, suggestedAngle: angle,
    };
    const aiCost = Math.round((0.14 + ctx.rand.next() * 0.3) * 1000) / 1000;
    const meta: Record<string, CellMeta> = {
      icpTier: doneMeta(addMs(importedAt, 90_000), undefined, 0),
      enrichCompanyByDomain: doneMeta(apolloAt, "apollo", linkedinMiss ? 0 : 1, linkedinMiss ? "miss" : "hit"),
      techStack: doneMeta(stackAt, "stackscan", 0.4),
      whyNowResearch: doneMeta(aiAt, `openrouter/${AI_MODEL}@anthropic`, aiCost),
      whyNow: doneMeta(aiAt, `openrouter/${AI_MODEL}@anthropic`, aiCost),
      suggestedAngle: doneMeta(aiAt, `openrouter/${AI_MODEL}@anthropic`, aiCost),
    };
    if (!linkedinMiss) meta.companyLinkedin = meta.enrichCompanyByDomain;
    const edited = ctx.rand.chance(0.45) ? workTime(ctx, ctx.rand.int(1, 30)) : aiAt;
    const updatedAt = new Date(Math.max(edited.getTime(), aiAt.getTime()));
    rows.push({ cells, meta, createdAt: importedAt, updatedAt });
    runs.push(
      {
        rowIndex: i, columnKey: "enrichCompanyByDomain", provider: "apollo", outcome: linkedinMiss ? "miss" : "hit", costCents: linkedinMiss ? 0 : 1,
        latencyMs: ctx.rand.int(380, 1400), request: { domain: c.domain },
        response: linkedinMiss ? { organization: null } : { organization: { name: c.name, primary_domain: c.domain, linkedin_url: `https://www.linkedin.com/company/${c.slug}`, estimated_num_employees: c.employees } },
        createdAt: apolloAt,
      },
      {
        rowIndex: i, columnKey: "techStack", provider: "stackscan", outcome: "hit", costCents: 0.4, latencyMs: ctx.rand.int(220, 900),
        request: { method: "GET", url: `https://api.stackscan.example/v1/technologies?domain=${c.domain}` },
        response: { data: { summary: stack, count: stack.split(" · ").length } },
        createdAt: stackAt,
      },
      {
        rowIndex: i, columnKey: "whyNowResearch", provider: `openrouter/${AI_MODEL}@anthropic`, outcome: "hit", costCents: aiCost,
        latencyMs: ctx.rand.int(1800, 4600),
        request: { model: AI_MODEL, prompt: `Account: ${c.name} (${website}), ${c.industry}, ${c.employees} employees, funding stage ${c.funding}.` },
        response: { whyNow: why, suggestedAngle: angle },
        createdAt: aiAt,
      },
    );
  });
  await insertSheetRows(accountsTable, rows, runs);

  // -- Contacts -------------------------------------------------------------
  const accountIds = new Set(accounts.map((c) => c.id));
  const atAccounts = ctx.people.filter((p) => accountIds.has(p.company.id));
  const unassigned = new Set(ctx.pools.unassigned.map((p) => p.id));
  const ordered = [...atAccounts.filter((p) => unassigned.has(p.id)), ...ctx.rand.shuffle(atAccounts.filter((p) => !unassigned.has(p.id)))];
  const contacts = ctx.rand.shuffle(ordered.slice(0, 80));

  const findPerson: EnrichmentConfig = {
    integrationKey: "apollo",
    actionKey: "find-person-by-email",
    handlerKey: "apollo.findPersonByEmail",
    inputs: { email: { source: "column", columnKey: "email" } },
    outputs: { jobTitle: "jobTitle", linkedinUrl: "linkedinUrl" },
    connectionId: connections.apollo,
  };
  const contactsAt = addMs(importedAt, 3 * HOUR);
  const contactColumns: ColDef[] = [
    { key: "name", name: "Name", type: "text" },
    { key: "firstName", name: "First name", type: "formula", config: { expression: '{{name}}.split(" ")[0]' } satisfies FormulaConfig, dependsOn: ["name"], autoRun: true },
    { key: "company", name: "Company", type: "text" },
    { key: "email", name: "Email", type: "email" },
    {
      key: "emailStatus", name: "Email status", type: "select",
      config: { options: [option("Verified", "green"), option("Catch-all", "yellow"), option("Unknown", "gray")] },
    },
    { key: "seniority", name: "Seniority", type: "select", config: { options: ["C-level", "VP", "Director", "Manager", "Founder"].map((s, i) => option(s, ["red", "purple", "blue", "gray", "orange"][i])) } },
    { key: "findPersonByEmail", name: "Find person by email", type: "enrichment", config: findPerson, dependsOn: ["email"], autoRun: true },
    { key: "jobTitle", name: "Job Title", type: "integration_output", config: { integrationKey: "apollo", actionKey: "find-person-by-email", sourceColumnKey: "findPersonByEmail", outputKey: "jobTitle", valueType: "text" } satisfies IntegrationOutputConfig, dependsOn: ["findPersonByEmail"] },
    { key: "linkedinUrl", name: "LinkedIn URL", type: "integration_output", config: { integrationKey: "apollo", actionKey: "find-person-by-email", sourceColumnKey: "findPersonByEmail", outputKey: "linkedinUrl", valueType: "url" } satisfies IntegrationOutputConfig, dependsOn: ["findPersonByEmail"] },
  ];
  const contactsTable = await createSheet({
    workbookId: workbook.id,
    name: "Contacts",
    position: 2,
    description: "Decision makers at the accounts, found and checked with Apollo.",
    columns: contactColumns,
    view: { pinnedColumns: ["name"] },
    createdAt: contactsAt,
    updatedAt: lastTouched,
  });
  const contactRows: SheetRow[] = [];
  const contactRuns: RunRecord[] = [];
  const apolloContactsStart = addMs(contactsAt, 12 * MINUTE);
  contacts.forEach((p, i) => {
    const at = addMs(apolloContactsStart, i * ctx.rand.int(2200, 5200));
    const miss = ctx.rand.chance(0.06);
    const status = ctx.rand.weighted([["Verified", 78], ["Catch-all", 15], ["Unknown", 7]] as const);
    const linkedin = `https://www.linkedin.com/in/${p.linkedinSlug}`;
    const cells: Record<string, unknown> = {
      name: p.fullName, firstName: p.firstName, company: p.company.name, email: p.email, emailStatus: status, seniority: p.seniority,
      findPersonByEmail: miss ? null : "Completed",
      ...(miss ? {} : { jobTitle: p.title, linkedinUrl: linkedin }),
    };
    const meta: Record<string, CellMeta> = {
      firstName: doneMeta(addMs(contactsAt, 60_000), undefined, 0),
      findPersonByEmail: doneMeta(at, "apollo", miss ? 0 : 1, miss ? "miss" : "hit"),
    };
    if (!miss) {
      meta.jobTitle = meta.findPersonByEmail;
      meta.linkedinUrl = meta.findPersonByEmail;
    }
    contactRows.push({ cells, meta, createdAt: contactsAt, updatedAt: ctx.rand.chance(0.3) ? workTime(ctx, ctx.rand.int(2, 25)) : at });
    contactRuns.push({
      rowIndex: i, columnKey: "findPersonByEmail", provider: "apollo", outcome: miss ? "miss" : "hit", costCents: miss ? 0 : 1,
      latencyMs: ctx.rand.int(420, 1500), request: { email: p.email },
      response: miss ? { person: null } : { person: { first_name: p.firstName, last_name: p.lastName, title: p.title, organization: { name: p.company.name }, linkedin_url: linkedin } },
      createdAt: at,
    });
  });
  // The person's updatedAt must not precede the run that wrote their cells.
  contactRows.forEach((r, i) => { if (r.updatedAt < contactRuns[i].createdAt) r.updatedAt = contactRuns[i].createdAt; });
  await insertSheetRows(contactsTable, contactRows, contactRuns);

  count(ctx, "Tables: accounts (enriched, AI researched)", accounts.length);
  count(ctx, "Tables: contacts", contacts.length);
  return { accounts, contactIds: new Set(contacts.map((p) => p.id)) };
}

const INBOUND_SOURCES: [string, string[]][] = [
  ["Demo request form", [
    "We are rebuilding our outbound motion for next year and want to see how the reply handling works.",
    "Looking to replace a patchwork of sequencers. Can someone walk us through it this week?",
    "Our SDRs spend half their day on research. Interested in the enrichment side.",
    "Evaluating three tools, yours came recommended by a peer. Pricing for about 12 seats?",
  ]],
  ["Pricing page chat", [
    "Is there a plan that includes LinkedIn and email sequences together?",
    "Do you charge per mailbox or per seat?",
    "Does the platform work with our existing HubSpot setup?",
  ]],
  ["Webinar: outbound in Q4", [
    "Attended the whole session. Would love the slides and a chat about the reply classifier.",
    "Asked a question about warm-up during the Q&A, following up here.",
  ]],
  ["G2 comparison page", [
    "Comparing you against two others. What makes your reply drafts different?",
    "Reading reviews, mostly curious about onboarding time.",
  ]],
  ["Referral", [
    "Dana at a customer of yours suggested we talk. We are about 40 reps and need better follow-up.",
    "Referred by a former colleague. Wants a short intro call.",
  ]],
  ["Content download", [
    "Downloaded the cold email benchmarks report.",
    "Grabbed the SDR onboarding template.",
  ]],
];

async function seedInboundWorkbook(ctx: DemoContext, folderId: string | null, used: Set<string>): Promise<void> {
  const createdAt = workTime(ctx, 27);
  const lastTouched = workTime(ctx, 1);
  const [workbook] = await db
    .insert(gridWorkbooks)
    .values({
      organizationId: ctx.organizationId,
      name: "Inbound leads · scoring",
      description: "Form fills and chat requests, scored so the team replies to the right ones first.",
      folderId,
      createdAt,
      updatedAt: lastTouched,
    })
    .returning({ id: gridWorkbooks.id });
  const people = ctx.rand.shuffle(ctx.people.filter((p) => !used.has(p.id))).slice(0, 42);
  people.forEach((p) => used.add(p.id));

  const columns: ColDef[] = [
    { key: "name", name: "Name", type: "text" },
    { key: "email", name: "Email", type: "email" },
    { key: "company", name: "Company", type: "text" },
    { key: "title", name: "Title", type: "text" },
    { key: "source", name: "Source", type: "select", config: { options: INBOUND_SOURCES.map(([s], i) => option(s, ["purple", "blue", "orange", "green", "pink", "gray"][i])) } },
    { key: "message", name: "What they asked", type: "text" },
    { key: "received", name: "Received", type: "date" },
    { key: "score", name: "Fit score", type: "number" },
    {
      key: "priority", name: "Priority", type: "formula", autoRun: true, dependsOn: ["score"],
      config: { expression: 'IF({{score}} >= 70, "Hot", IF({{score}} >= 45, "Warm", "Cold"))' } satisfies FormulaConfig,
    },
    { key: "assignedTo", name: "Assigned to", type: "select", config: { options: OWNER_OPTIONS } },
  ];
  const tableId = await createSheet({
    workbookId: workbook.id, name: "Inbound", position: 1, columns,
    view: { sorts: [{ columnKey: "score", direction: "desc" }] },
    createdAt, updatedAt: lastTouched,
  });
  const rows: SheetRow[] = people.map((p, i) => {
    const [source, messages] = ctx.rand.weighted(INBOUND_SOURCES.map((s) => [s, s[0] === "Demo request form" ? 4 : s[0] === "Content download" ? 3 : 2] as const));
    const score = Math.max(12, Math.min(98, ctx.rand.int(22, 96) + (source === "Demo request form" ? 8 : source === "Content download" ? -14 : 0)));
    const received = workTime(ctx, ctx.rand.int(1, 26));
    const cells = {
      name: p.fullName, email: p.email, company: p.company.name, title: p.title, source,
      message: ctx.rand.pick(messages), received: received.toISOString().slice(0, 10), score,
      priority: score >= 70 ? "Hot" : score >= 45 ? "Warm" : "Cold",
      assignedTo: ctx.rand.pick(OWNERS),
    };
    void i;
    return {
      cells,
      meta: { priority: doneMeta(addMs(received, 4 * MINUTE), undefined, 0) },
      createdAt: received,
      updatedAt: addMs(received, ctx.rand.int(5, 60) * MINUTE),
    };
  });
  await insertSheetRows(tableId, rows, []);
  count(ctx, "Tables: inbound leads", rows.length);
}

const BADGES = ["Attendee", "Speaker", "Sponsor"];
const EVENT_NOTES = [
  "Asked how we handle LinkedIn weekly invite limits. Told her we throttle per account; send the sending-rules page.",
  "Runs 8 SDRs on Outreach, hates the reply triage. Wants to see classification on his own inbox export.",
  "Met after the panel. Wants the Q4 cold email benchmarks deck before Friday.",
  "Renewal with a competitor in February. Said to circle back in early January, not before.",
  "Speaker. Offered an intro to their RevOps lead if we share the playbook from the talk.",
  "Lunch chat. Interested in WhatsApp outreach for the LATAM team, asked about number warm-up.",
  "Asked for pricing for 25 seats and whether mailboxes are included.",
  "Hiring two SDRs next month. Wants to talk before they pick tooling.",
  "Skeptical about AI drafts until we showed the review step. Asked to try it on 20 replies.",
  "Sponsor contact, not a buyer, but knows the VP of Sales at their parent company.",
  "Mutual customer introduced us. Lead with the case study, not the feature list.",
  "Wants a call with his CEO on it. Said to propose two slots next week.",
  "Collected a sticker and left. Probably a student, low priority.",
  "Already using a data vendor; only cares about the CRM sync. Send the HubSpot doc.",
  "Asked about GDPR and data residency. Needs a one-pager for legal.",
  "Said Q1 budget opens on the 15th; wants a quote ready by then.",
  "Brought two colleagues to the booth, all three asked about reporting.",
  "Struggling with deliverability on a new domain. Offered our warm-up checklist.",
  "Founder, 12-person team, doing outbound himself. Wants something cheap and quick to set up.",
  "Interested but her boss decides. Asked for a short deck she can forward.",
  "Left a card with a handwritten note: 'call Tuesday afternoon'.",
  "Compared us to a tool they trialled last year. Wants to know what changed on reply handling.",
  "Asked if we integrate with Salesforce campaigns. We do not. Honest answer given, still wants updates.",
  "Spoke for ten minutes about their event follow-up process; clear pain, no timeline yet.",
];
const FOLLOW_UP_OPTIONS = [option("To send", "gray"), option("Sent", "blue"), option("Replied", "orange"), option("Meeting booked", "green"), option("No fit", "red")];

async function seedEventWorkbook(ctx: DemoContext, folderId: string, used: Set<string>): Promise<void> {
  const createdAt = workTime(ctx, 22);
  const lastTouched = workTime(ctx, 5);
  const [workbook] = await db
    .insert(gridWorkbooks)
    .values({
      organizationId: ctx.organizationId,
      name: "RevOps Summit · attendees",
      description: "Badge scans and notes from the booth, with follow-up status per person.",
      folderId,
      createdAt,
      updatedAt: lastTouched,
    })
    .returning({ id: gridWorkbooks.id });
  const people = ctx.rand.shuffle(ctx.people.filter((p) => !used.has(p.id))).slice(0, 36);
  people.forEach((p) => used.add(p.id));
  const eventDay = workTime(ctx, 23);
  const eventNotes = ctx.rand.shuffle(EVENT_NOTES);
  const columns: ColDef[] = [
    { key: "name", name: "Name", type: "text" },
    { key: "title", name: "Title", type: "text" },
    { key: "company", name: "Company", type: "text" },
    { key: "email", name: "Email", type: "email" },
    { key: "badge", name: "Badge", type: "select", config: { options: BADGES.map((b, i) => option(b, ["gray", "purple", "orange"][i])) } },
    { key: "boothVisit", name: "Visited booth", type: "boolean" },
    { key: "scanned", name: "Scanned on", type: "date" },
    { key: "metBy", name: "Met by", type: "select", config: { options: OWNER_OPTIONS } },
    { key: "followUp", name: "Follow-up", type: "select", config: { options: FOLLOW_UP_OPTIONS } },
    { key: "notes", name: "Notes", type: "text" },
  ];
  const tableId = await createSheet({ workbookId: workbook.id, name: "Attendees", position: 1, columns, createdAt, updatedAt: lastTouched });
  const rows: SheetRow[] = people.map((p) => {
    const badge = ctx.rand.weighted([["Attendee", 24], ["Speaker", 3], ["Sponsor", 4]] as const);
    const booth = badge !== "Attendee" ? ctx.rand.chance(0.5) : ctx.rand.chance(0.75);
    const followUp = booth
      ? ctx.rand.weighted([["To send", 3], ["Sent", 5], ["Replied", 3], ["Meeting booked", 2], ["No fit", 2]] as const)
      : ctx.rand.weighted([["To send", 4], ["Sent", 2], ["No fit", 2]] as const);
    const scanned = new Date(eventDay.getTime() + ctx.rand.int(-4, 4) * HOUR);
    const cells = {
      name: p.fullName, title: p.title, company: p.company.name, email: p.email, badge, boothVisit: booth,
      scanned: scanned.toISOString().slice(0, 10), metBy: ctx.rand.pick(OWNERS), followUp,
      notes: booth && ctx.rand.chance(0.78) ? eventNotes.pop() ?? null : null,
    };
    return { cells, meta: {}, createdAt, updatedAt: ctx.rand.chance(0.7) ? workTime(ctx, ctx.rand.int(5, 20)) : createdAt };
  });
  rows.forEach((r) => { if (r.updatedAt < createdAt) r.updatedAt = createdAt; });
  await insertSheetRows(tableId, rows, []);
  count(ctx, "Tables: event attendees", rows.length);
}

async function seedTables(ctx: DemoContext): Promise<void> {
  const connections = await seedProviders(ctx);

  const [research] = await db
    .insert(gridFolders)
    .values({ organizationId: ctx.organizationId, name: "Account research", createdAt: workTime(ctx, 62), updatedAt: workTime(ctx, 2) })
    .returning({ id: gridFolders.id });
  const [events] = await db
    .insert(gridFolders)
    .values({ organizationId: ctx.organizationId, name: "Events", createdAt: workTime(ctx, 40), updatedAt: workTime(ctx, 5) })
    .returning({ id: gridFolders.id });
  count(ctx, "Tables: folders", 2);

  const { contactIds } = await seedAccountsWorkbook(ctx, research.id, connections);
  const used = new Set(contactIds);
  await seedInboundWorkbook(ctx, null, used);
  await seedEventWorkbook(ctx, events.id, used);
  count(ctx, "Tables: workbooks", 3);
}

// ---------------------------------------------------------------------------

export async function seedWorkspace(ctx: DemoContext): Promise<void> {
  currentOrg = ctx.organizationId;
  await seedTables(ctx);
}

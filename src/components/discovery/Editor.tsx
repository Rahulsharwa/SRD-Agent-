"use client";

import { RiSparklingLine } from "@remixicon/react";
import { defaultSerpLimits } from "@/lib/discovery/serp-limits";
import { Recommendations } from "./Recommendations";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { configuration, configurationIssues, type DiscoveryConfig } from "@/lib/discovery/config";
import type { DiscoveryApprovalStatus } from "@/lib/discovery/schema";
import { Field, FieldGroup } from "./Field";
import { KeywordRows, keywordRows, keywordSpecs, type KeywordRow } from "./KeywordRows";
import { keywordTarget } from "@/lib/discovery/execution/keyword-target";

type Work = "save" | "review" | "approve";
const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
const split = (line: string) => line.split("|").map((value) => value.trim());
const cents = (value: number | null) => value === null ? "" : (value / 100).toFixed(2);

/** Company and profile campaigns keep their one-per-line lists. */
function listText(config: DiscoveryConfig) {
  switch (config.method) {
    case "keyword": return { items: "", titles: "", equivalents: "" };
    case "company": return { items: config.companies.join("\n"), titles: config.titles.join("\n"),
      equivalents: config.equivalents.map((item) => [item.title, item.equivalent].join(" | ")).join("\n") };
    case "profile": return { items: config.profileUrls.join("\n"), titles: "", equivalents: "" };
  }
}

export function DiscoveryEditor({ initial, campaignId, revision, status, canEdit }: {
  initial: DiscoveryConfig; campaignId?: string; revision?: number; status?: DiscoveryApprovalStatus; canEdit: boolean;
}) {
  const router = useRouter();
  const [config, setConfig] = useState(initial);
  const [text, setText] = useState(() => listText(initial));
  const [rows, setRows] = useState<KeywordRow[]>(() => initial.method === "keyword" ? keywordRows(initial.keywords) : []);
  const [budget, setBudget] = useState(cents(initial.budgetUsdCents));
  const [busy, setBusy] = useState<Work | null>(null);
  const [error, setError] = useState("");
  const keyword = config.method === "keyword";
  const serp = (keyword && config.serp) || defaultSerpLimits;
  const keywordsChanged = initial.method === "keyword" && JSON.stringify(keywordSpecs(rows)) !== JSON.stringify(keywordSpecs(keywordRows(initial.keywords)));
  const dirty = keywordsChanged || JSON.stringify(config) !== JSON.stringify(initial)
    || JSON.stringify(text) !== JSON.stringify(listText(initial)) || budget !== cents(initial.budgetUsdCents);
  const issues = campaignId ? configurationIssues(initial) : [];

  function buildConfig() {
    const next = { ...config, budgetUsdCents: budget.trim() ? Math.round(Number(budget) * 100) : null };
    if (next.method === "keyword") next.keywords = keywordSpecs(rows);
    if (next.method === "company") {
      next.companies = lines(text.items);
      next.titles = lines(text.titles);
      next.equivalents = lines(text.equivalents).map((line) => {
        const parts = split(line);
        if (parts.length !== 2) throw new Error("Use Campaign title | Equivalent title on each equivalent line.");
        return { title: parts[0], equivalent: parts[1] };
      });
    }
    if (next.method === "profile") next.profileUrls = lines(text.items);
    const parsed = configuration.safeParse(next);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue.path[0] === "keywords" && typeof issue.path[1] === "number" ? `keyword ${issue.path[1] + 1}` : issue.path.join(".") || "the configuration";
      throw new Error(`Check ${where}: ${issue.message}`);
    }
    return parsed.data;
  }

  async function perform(action: Work, suggest = false) {
    setBusy(action); setError("");
    try {
      const saved = action === "save" ? buildConfig() : undefined;
      const path = "/api/lead-discovery/campaigns" + (campaignId ? `/${campaignId}` : "");
      const response = await fetch(path, { method: campaignId ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(campaignId ? { action, revision, ...(saved ? { config: saved } : {}) } : saved),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) throw new Error(result?.error ?? "Campaign update failed.");
      if (!campaignId) router.push(`/lead-discovery/campaigns/${result.id}${suggest ? "?suggest=keywords" : ""}`);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Campaign update failed.");
    } finally { setBusy(null); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy && canEdit) void perform("save");
  }

  const setSerp = (patch: Partial<typeof serp>) => setConfig({ ...config, serp: { ...serp, ...patch } } as DiscoveryConfig);
  const listLabel = config.method === "company" ? "Companies" : "LinkedIn profile URLs";

  return <section className="space-y-5 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-5">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-label-md">{campaignId ? `Setup · revision ${revision}` : "New campaign"}</h2>
      {campaignId && dirty && <span className="text-paragraph-xs text-warning-dark">Unsaved changes</span>}
    </header>
    <form className="space-y-5" onSubmit={submit}>
      <fieldset disabled={Boolean(busy) || !canEdit} className="min-w-0 space-y-5">
        <FieldGroup title="Campaign">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" className="sm:col-span-2">
              <input className={inputClass} value={config.name} required maxLength={120} placeholder="e.g. L&D leaders in Indian GCCs"
                onChange={(e) => setConfig({ ...config, name: e.target.value })} />
            </Field>
            <Field label="Description" hint="Optional. Who you are looking for and why." className="sm:col-span-2">
              <textarea className={inputClass} rows={2} value={config.description} maxLength={2000}
                onChange={(e) => setConfig({ ...config, description: e.target.value })} />
            </Field>
          </div>
        </FieldGroup>

        {keyword ? <FieldGroup title="Keywords" description="Each row is one Google search for LinkedIn profiles. Rows run in order, each to its limit before the next starts.">
          <KeywordRows rows={rows} onChange={setRows} disabled={Boolean(busy) || !canEdit} />
        </FieldGroup> : <FieldGroup title={listLabel}>
          <Field label={listLabel} hint="One per line.">
            <textarea className={inputClass} rows={5} value={text.items} onChange={(e) => setText({ ...text, items: e.target.value })} />
          </Field>
          {config.method === "company" && <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Titles to find" hint="One per line, used for every company.">
              <textarea className={inputClass} rows={3} value={text.titles} onChange={(e) => setText({ ...text, titles: e.target.value })} />
            </Field>
            <Field label="Equivalent titles" hint="Optional. One per line: Campaign title | Equivalent title">
              <textarea className={inputClass} rows={3} value={text.equivalents} onChange={(e) => setText({ ...text, equivalents: e.target.value })} />
            </Field>
            {([["seniority", "Seniority"], ["department", "Department"], ["location", "Location"], ["companySize", "Company size"]] as const).map(([key, label]) =>
              <Field key={key} label={label}><input className={inputClass} maxLength={160} value={config.filters?.[key] ?? ""}
                onChange={(event) => setConfig({ ...config, filters: { ...config.filters, [key]: event.target.value } })} /></Field>)}
          </div>}
        </FieldGroup>}

        <FieldGroup title="Limits">
          <div className="grid gap-3 sm:grid-cols-3">
            {keyword ? <>
              <Field label="Pages per keyword" hint={`${keywordTarget(serp.maxPagesPerKeyword || 0, config.maxProfilesPerKeyword)} new people per keyword${config.maxProfilesPerKeyword && config.maxProfilesPerKeyword < (serp.maxPagesPerKeyword || 0) * 10 ? " (capped below)" : ": 10 a page"}. Repeats are skipped and made up with further pages.`}>
                <input className={inputClass} type="number" min={1} max={10000} required value={serp.maxPagesPerKeyword || ""}
                  onChange={(event) => setSerp({ maxPagesPerKeyword: event.target.valueAsNumber })} />
              </Field>
              <Field label="Profiles per keyword" hint="Optional lower cap. 0 = pages × 10.">
                <input className={inputClass} type="number" required min={0} max={5000}
                  value={Number.isFinite(config.maxProfilesPerKeyword ?? 0) ? (config.maxProfilesPerKeyword ?? 0) : ""}
                  onChange={(event) => setConfig({ ...config, maxProfilesPerKeyword: event.target.valueAsNumber })} />
              </Field>
            </> : <Field label="Maximum profiles">
              <input className={inputClass} type="number" required min={1} max={5000} value={config.maxProfiles || ""}
                onChange={(e) => setConfig({ ...config, maxProfiles: Number(e.target.value) })} />
            </Field>}
            {config.method === "company" && <Field label="People per company">
              <input className={inputClass} type="number" required min={1} max={1000} value={config.maxEmployeesPerCompany || ""}
                onChange={(e) => setConfig({ ...config, maxEmployeesPerCompany: Number(e.target.value) })} />
            </Field>}
            <Field label="Spending cap (USD)" hint={keyword ? "Optional. A Google page costs about $0.0005." : "Optional."}>
              <input className={inputClass} type="number" min="0.01" max="100000" step="0.01" value={budget} placeholder="No cap"
                onChange={(e) => setBudget(e.target.value)} />
            </Field>
          </div>
        </FieldGroup>

        <details className="group border-t border-stroke-soft-200 pt-4">
          <summary className="cursor-pointer py-1 text-label-sm text-text-sub-600">Advanced</summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {keyword && <Field label="Processing batch size" hint="Apify returns up to 10 results a page; every one is checked.">
              <select className={inputClass} value={serp.resultsPerPage} onChange={(event) => setSerp({ resultsPerPage: Number(event.target.value) })}>
                <option value={2}>2 profiles</option><option value={10}>10 profiles</option>
                {![2, 10].includes(serp.resultsPerPage) && <option value={serp.resultsPerPage}>{serp.resultsPerPage} profiles (saved setting)</option>}
              </select>
            </Field>}
            <Field label="Research">
              <select className={inputClass} value={config.researchMode}
                onChange={(e) => setConfig({ ...config, researchMode: e.target.value === "automatic" ? "automatic" : "manual" })}>
                <option value="manual">Manual</option><option value="automatic">Automatic after CRM sync</option>
              </select>
            </Field>
          </div>
        </details>
      </fieldset>

      {canEdit && <div className="flex flex-wrap items-center gap-2">
        <button className={status === "awaiting_approval" && !dirty ? buttonClass : primaryClass} type="submit" disabled={Boolean(busy) || Boolean(campaignId && !dirty)}>
          {busy === "save" ? "Saving…" : campaignId ? "Save as new revision" : "Create draft"}
        </button>
        {!campaignId && keyword && <button className={buttonClass} type="submit" disabled={Boolean(busy)} onClick={(event) => {
          if (event.currentTarget.form?.reportValidity()) { event.preventDefault(); void perform("save", true); }
        }}><RiSparklingLine className="size-4" aria-hidden />Create and suggest keywords</button>}
      </div>}
      {error && <p role="alert" className="rounded-lg bg-error-lighter p-3 text-paragraph-sm text-error-dark">{error}</p>}
    </form>

    {campaignId && <div className="space-y-2 border-t border-stroke-soft-200 pt-5">
      <h3 className="text-label-md">Approval</h3>
      {dirty ? <p className="text-paragraph-sm text-text-sub-600">Save your changes as a new revision before review.</p>
        : issues.length > 0 ? <ul className="list-disc space-y-1 pl-5 text-paragraph-sm text-text-sub-600">{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>
        : status === "approved" ? <p role="status" className="text-paragraph-sm text-text-sub-600">Revision {revision} is approved and ready to run.</p>
        : <p className="text-paragraph-sm text-text-sub-600">{status === "awaiting_approval" ? `Revision ${revision} is waiting for approval.` : "Submit this revision for review, then approve it to run."}</p>}
      {canEdit && status !== "approved" && <button className={primaryClass} type="button" disabled={Boolean(busy) || dirty || issues.length > 0}
        onClick={() => void perform(status === "awaiting_approval" ? "approve" : "review")}>
        {status === "awaiting_approval" ? "Approve revision" : "Submit for review"}
      </button>}
    </div>}

    {campaignId && revision && config.method !== "profile" && <Recommendations campaignId={campaignId} revision={revision}
      method={config.method} canEdit={canEdit} dirty={dirty} />}
  </section>;
}

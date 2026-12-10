"use client";

import { RiSparklingLine } from "@remixicon/react";
import { countryCodeFor } from "@/lib/discovery/keyword";
import { defaultSerpLimits } from "@/lib/discovery/serp-limits";
import { Recommendations } from "./Recommendations";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { configuration, configurationIssues, type DiscoveryConfig } from "@/lib/discovery/config";
import type { DiscoveryApprovalStatus } from "@/lib/discovery/schema";

type Work = "save" | "review" | "approve";
const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
const split = (line: string) => line.split("|").map((value) => value.trim());

function methodText(config: DiscoveryConfig) {
  switch (config.method) {
    case "keyword": return { items: config.keywords.map((item) => [item.industry, item.position, item.countryCode, ...(item.filters || item.policy ? [item.filters ? JSON.stringify(item.filters).replaceAll("|", "\\u007c") : "", item.policy ?? ""] : [])].join(" | ")).join("\n"), titles: "", equivalents: "" };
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
  const [text, setText] = useState(() => methodText(initial));
  const [keywordFields, setKeywordFields] = useState(() => split(methodText(initial).items.split("\n")[0] ?? ""));
  const [budget, setBudget] = useState(initial.budgetUsdCents === null ? "" : (initial.budgetUsdCents / 100).toFixed(2));
  const [busy, setBusy] = useState<Work | null>(null);
  const [error, setError] = useState("");
  const dirty = JSON.stringify(config) !== JSON.stringify(initial) || JSON.stringify(text) !== JSON.stringify(methodText(initial))
    || budget !== (initial.budgetUsdCents === null ? "" : (initial.budgetUsdCents / 100).toFixed(2));
  const issues = campaignId ? configurationIssues(initial) : [];

  function buildConfig() {
    const parsedBudget = budget.trim() ? Math.round(Number(budget) * 100) : null;
    const next = { ...config, budgetUsdCents: parsedBudget };
    if (next.method === "keyword") next.keywords = lines(text.items).map((line) => {
      const parts = split(line);
      if (parts.length < 3 || parts.length > 5) throw new Error("Use Industry | Position | Country | optional filters | optional policy.");
      return { industry: parts[0], position: parts[1], countryCode: parts[2],
        ...(parts[3] ? { filters: JSON.parse(parts[3]) } : {}),
        ...(parts[4] ? { policy: parts[4] as "new" | "continue" | "refresh" } : {}) };
    });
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
      throw new Error(`Check ${issue.path.join(".") || "the configuration"}: ${issue.message}`);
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
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Campaign update failed.");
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

  const firstKeyword = keywordFields;
  function setKeywordField(index: number, value: string) {
    const [first, ...rest] = text.items.split("\n");
    const parts = split(first);
    while (parts.length < 3) parts.push("");
    parts[index] = value.replace(/[|\r\n]/g, " ");
    setKeywordFields((previous) => Array.from({ length: 3 }, (_, field) => field === index ? parts[index] : previous[field] ?? ""));
    setText({ ...text, items: [parts.join(" | "), ...rest].join("\n") });
  }
  const items = config.method === "keyword" ? "Keyword combinations" : config.method === "company" ? "Companies" : "LinkedIn profile URLs";
  return <section className="space-y-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-5">
    <h2 className="text-label-md">{campaignId ? "Configuration" : "Campaign draft"}</h2>
    <form className="space-y-4" onSubmit={submit}>
      <fieldset disabled={Boolean(busy) || !canEdit} className="grid gap-3 sm:grid-cols-2">
        <label className={config.method === "keyword" ? "sm:col-span-2" : undefined}>Campaign name<input className={inputClass} value={config.name} required maxLength={120}
          onChange={(e) => setConfig({ ...config, name: e.target.value })} /></label>
        {config.method === "keyword" && <>
          {["Industry", "Position", "Country"].map((label, index) => <label key={label} className={index < 2 ? "sm:col-span-2" : undefined}>
            {label}<input className={inputClass} maxLength={160} value={firstKeyword[index] ?? ""} onChange={(event) => setKeywordField(index, event.target.value)} />
          </label>)}
          <label>Country code — automatic<input className={inputClass} readOnly value={countryCodeFor(firstKeyword[2] ?? "") ?? ""} /></label>
          <label>Profile processing batch size<select className={inputClass}
            value={(config.serp ?? defaultSerpLimits).resultsPerPage} onChange={event =>
              setConfig({ ...config, serp: { ...(config.serp ?? defaultSerpLimits), resultsPerPage: Number(event.target.value) } })}>
            <option value={2}>2 profiles</option><option value={10}>10 profiles</option>
            {![2, 10].includes((config.serp ?? defaultSerpLimits).resultsPerPage) &&
              <option value={config.serp?.resultsPerPage}>{config.serp?.resultsPerPage} profiles (saved setting)</option>}
          </select><span className="block text-paragraph-xs">Apify returns up to 10 results per page. Every result is checked.</span></label>
          <label>Maximum pages per keyword<input className={inputClass} type="number" min={1} max={10000} required
            value={(config.serp ?? defaultSerpLimits).maxPagesPerKeyword} onChange={event =>
              setConfig({ ...config, serp: { ...(config.serp ?? defaultSerpLimits), maxPagesPerKeyword: Number(event.target.value) } })} /></label>
        </>}
        <label>Research mode<select className={inputClass} value={config.researchMode}
          onChange={(e) => setConfig({ ...config, researchMode: e.target.value === "automatic" ? "automatic" : "manual" })}>
          <option value="manual">Manual</option><option value="automatic">Automatic after CRM sync</option>
        </select></label>
        <label className="sm:col-span-2">Description<textarea className={inputClass} value={config.description} maxLength={2000}
          onChange={(e) => setConfig({ ...config, description: e.target.value })} /></label>
        {config.method === "keyword" ? <label>Maximum profiles per keyword
          <input className={inputClass} type="number" required min={0} max={5000} value={Number.isFinite(config.maxProfilesPerKeyword ?? config.maxProfiles) ? (config.maxProfilesPerKeyword ?? config.maxProfiles) : ""}
            onChange={event => setConfig({ ...config, maxProfilesPerKeyword: event.target.valueAsNumber })} />
          <span className="block text-paragraph-xs">0 means no profile-count limit.</span>
        </label> : <label>Maximum profiles<input className={inputClass} type="number" required min={1} max={5000} value={config.maxProfiles || ""}
          onChange={(e) => setConfig({ ...config, maxProfiles: Number(e.target.value) })} /></label>}
        <label>Proposed budget (USD)<input className={inputClass} type="number" min="0.01" max="100000" step="0.01" value={budget} placeholder="Not set"
          onChange={(e) => setBudget(e.target.value)} /></label>
        <label className={config.method === "keyword" ? "sm:col-span-2 rounded-lg border border-stroke-soft-200 p-3" : "sm:col-span-2"}>{config.method === "keyword" ? "Ordered keyword batches" : items}
          <span className="block text-paragraph-xs text-text-sub-600">{config.method === "keyword" ? "One per line: Industry | Position | Country. Optional fields: filters as JSON | continue or refresh." : "One per line."}</span>
          <textarea className={inputClass} rows={4} value={text.items} onChange={(e) => {
            setText({ ...text, items: e.target.value });
            if (config.method === "keyword") setKeywordFields(split(e.target.value.split("\n")[0] ?? ""));
          }} />
        </label>
        {config.method === "company" && <>
          <label>Campaign-wide titles<textarea className={inputClass} rows={3} value={text.titles} onChange={(e) => setText({ ...text, titles: e.target.value })} /></label>
          <label>Equivalent titles (optional)<span className="block text-paragraph-xs text-text-sub-600">One per line: Campaign title | Equivalent title</span>
            <textarea className={inputClass} rows={3} value={text.equivalents} onChange={(e) => setText({ ...text, equivalents: e.target.value })} /></label>
          {([["seniority", "Campaign-wide seniority"], ["department", "Campaign-wide department"],
            ["location", "Campaign-wide location"], ["companySize", "Campaign-wide company size"]] as const).map(([key, label]) =>
            <label key={key}>{label}<input className={inputClass} maxLength={160} value={config.filters?.[key] ?? ""}
              onChange={(event) => setConfig({ ...config, filters: { ...config.filters, [key]: event.target.value } })} /></label>)}
          <label>Maximum employees per company<input className={inputClass} type="number" required min={1} max={1000} value={config.maxEmployeesPerCompany || ""}
            onChange={(e) => setConfig({ ...config, maxEmployeesPerCompany: Number(e.target.value) })} /></label>
        </>}
      </fieldset>
      {canEdit && <button className={status === "awaiting_approval" && !dirty ? buttonClass : primaryClass} type="submit" disabled={Boolean(busy) || Boolean(campaignId && !dirty)}>
        {busy === "save" ? "Saving…" : campaignId ? "Save new revision" : "Create draft"}
      </button>}
      {!campaignId && canEdit && config.method === "keyword" && <button className={buttonClass + " flex items-center gap-2"}
        type="submit" disabled={Boolean(busy)} onClick={(event) => {
          if (event.currentTarget.form?.reportValidity()) { event.preventDefault(); void perform("save", true); }
        }}><RiSparklingLine size={17} aria-hidden /> Generate up to 10 keywords</button>}
    </form>
    {campaignId && revision && config.method !== "profile" && <Recommendations campaignId={campaignId} revision={revision}
      method={config.method} canEdit={canEdit} dirty={dirty} />}
    {campaignId && <div className="space-y-2 border-t border-stroke-soft-200 pt-4">
      <h3 className="text-label-sm">Review revision {revision}</h3>
      {dirty && <p className="text-paragraph-sm">Save your edits as a new revision before review.</p>}
      {!dirty && issues.length > 0 && <ul className="list-disc pl-5 text-paragraph-sm">{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}
      {status === "approved" && !dirty && <p role="status" className="text-paragraph-sm">Revision {revision} approved.</p>}
      {canEdit && status !== "approved" && <button className={primaryClass} type="button" disabled={Boolean(busy) || dirty || issues.length > 0}
        onClick={() => void perform(status === "awaiting_approval" ? "approve" : "review")}>
        {status === "awaiting_approval" ? "Approve revision" : "Submit for review"}
      </button>}
    </div>}
    {error && <p role="alert" className="text-paragraph-sm text-error-base">{error}</p>}
  </section>;
}

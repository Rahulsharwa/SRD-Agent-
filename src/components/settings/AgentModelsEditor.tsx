"use client";

import Link from "next/link";
import { useState } from "react";
import { selectionKey, type OpenRouterModelSelection } from "@/lib/ai/openrouter-types";
import { AGENT_MODEL_ROLES, DEFAULT_AGENT_MODEL_CONFIG, type AgentModelConfig, type AgentModelRole } from "@/lib/agent-models/config";
import type { AgentModelChoice, AgentModelHistory } from "@/lib/agent-models/store";
import { Field } from "@/components/settings/SettingsKit";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";

type State = Record<AgentModelRole, AgentModelHistory>;
type TestResult = {
  model: string; validJson: boolean; latencyMs: number; error?: string;
  inputTokens?: number; outputTokens?: number; reasoningTokens?: number; actualCost?: string | null;
  output?: { assessment: string; draft: string; missingInformation: string[] };
};
const roles = Object.keys(AGENT_MODEL_ROLES) as AgentModelRole[];
const panel = "space-y-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4 sm:p-5";

function price(value?: string) {
  if (value === undefined || value === "") return "Unavailable";
  const amount = Number(value) * 1_000_000;
  return Number.isFinite(amount) && amount >= 0 ? `$${amount.toLocaleString("en-US", { maximumFractionDigits: 6 })}` : "Unavailable";
}

export function AgentModelsEditor({ models, history, initialRole = "research" }: { models: AgentModelChoice[]; history: State; initialRole?: AgentModelRole }) {
  const [role, setRole] = useState<AgentModelRole>(initialRole);
  const [versions, setVersions] = useState(history);
  return (
    <div className="max-w-5xl space-y-4">
      <label className="block max-w-sm space-y-1">
        <span className="block text-label-sm">Agent</span>
        <select className={inputClass} value={role} onChange={(event) => setRole(event.target.value as AgentModelRole)}>
          {roles.map((item) => <option key={item} value={item}>{AGENT_MODEL_ROLES[item]}</option>)}
        </select>
      </label>
      <RoleModels key={role} role={role} models={models} history={versions[role]}
        onSave={(version) => setVersions((all) => ({ ...all, [role]: [version, ...all[role]].slice(0, 25) }))} />
    </div>
  );
}

function RoleModels({ role, models, history, onSave }: {
  role: AgentModelRole; models: AgentModelChoice[]; history: AgentModelHistory;
  onSave: (version: AgentModelHistory[number]) => void;
}) {
  const [draft, setDraft] = useState<AgentModelConfig>(history[0]?.settings ?? DEFAULT_AGENT_MODEL_CONFIG);
  const [query, setQuery] = useState("");
  const [author, setAuthor] = useState("");
  const [sample, setSample] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [results, setResults] = useState<TestResult[]>([]);
  const endpoint = `/api/settings/agent-models/${role}`;
  const authors = [...new Set(models.map(({ id }) => id.split("/")[0]))].sort();
  const visible = models.filter((model) => (!author || model.id.startsWith(`${author}/`))
    && `${model.name} ${model.id} ${model.providerName}`.toLowerCase().includes(query.trim().toLowerCase()));
  const choice = (model: AgentModelChoice) => ({ provider: model.provider, modelId: model.id });
  const selected = models.find((model) => draft.primary && selectionKey(choice(model)) === selectionKey(draft.primary));

  async function send(action: "save" | "test" | "compare") {
    setBusy(action);
    setError("");
    setNotice("");
    if (action !== "save") setResults([]);
    try {
      const response = await fetch(action === "save" ? endpoint : `${endpoint}/test`, {
        method: action === "save" ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "save" ? { baseVersion: history[0]?.version ?? 0, settings: draft }
          : { sample, compare: action === "compare", settings: draft }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(data?.error ?? "The request could not be completed.");
      if (action === "save") {
        onSave(data);
        setNotice(`Saved version ${data.version}.`);
      } else setResults(data.results);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request could not be completed.");
    } finally { setBusy(""); }
  }

  function modelSelect(field: "primary" | "alternative" | "fallback", label: string) {
    const current = draft[field];
    const value = current ? selectionKey(current) : "";
    const includeCurrent = current && !visible.some((model) => selectionKey(choice(model)) === value);
    return (
      <Field label={label} htmlFor={`agent-model-${field}`}>
        <select id={`agent-model-${field}`} className={inputClass} value={value} onChange={(event) => {
          const model = models.find((item) => selectionKey(choice(item)) === event.target.value);
          const route: OpenRouterModelSelection | null = model ? choice(model) : null;
          setDraft((current) => ({ ...current, [field]: route }));
        }}>
          <option value="">{field === "primary" ? "Use organization default" : "None"}</option>
          {includeCurrent && <option value={value}>{current.modelId} (current)</option>}
          {visible.map((model) => <option key={selectionKey(choice(model))} value={selectionKey(choice(model))}>{model.name} · {model.id}</option>)}
        </select>
      </Field>
    );
  }

  return (
    <div className="space-y-4">
      <fieldset className={panel} disabled={Boolean(busy)}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Search models" htmlFor="agent-model-search">
            <input id="agent-model-search" className={inputClass} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search name or model ID" />
          </Field>
          <Field label="Model publisher" htmlFor="agent-model-author">
            <select id="agent-model-author" className={inputClass} value={author} onChange={(event) => setAuthor(event.target.value)}>
              <option value="">All publishers</option>
              {authors.map((item) => <option key={item}>{item}</option>)}
            </select>
          </Field>
          {modelSelect("primary", "Primary model")}
          {modelSelect("alternative", "Alternative model")}
          {modelSelect("fallback", "Fallback model")}
        </div>
        {selected && <p className="text-paragraph-sm text-text-sub-600">
          Context {selected.context_length?.toLocaleString() ?? "unavailable"} · Per million tokens {price(selected.pricing?.prompt)} input · {price(selected.pricing?.completion)} output
          {selected.supportedParameters?.includes("reasoning") ? " · Reasoning supported" : ""}
        </p>}
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Temperature" htmlFor="agent-model-temperature" description="Blank uses the model default.">
            <input id="agent-model-temperature" className={inputClass} type="number" min="0" max="2" step="0.1" value={draft.temperature ?? ""}
              onChange={(event) => setDraft({ ...draft, temperature: event.target.value === "" ? null : event.target.valueAsNumber })} />
          </Field>
          <Field label="Maximum output tokens" htmlFor="agent-model-tokens">
            <input id="agent-model-tokens" className={inputClass} type="number" min="16" max="16384" value={draft.maxOutputTokens}
              onChange={(event) => setDraft({ ...draft, maxOutputTokens: Number(event.target.value) })} />
          </Field>
          <Field label="Reasoning effort" htmlFor="agent-model-reasoning" description="Applied on compatible models.">
            <select id="agent-model-reasoning" className={inputClass} value={draft.reasoning}
              onChange={(event) => setDraft({ ...draft, reasoning: event.target.value as AgentModelConfig["reasoning"] })}>
              {["default", "low", "medium", "high"].map((level) => <option key={level}>{level}</option>)}
            </select>
          </Field>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={primaryClass} onClick={() => void send("save")}>Save model settings</button>
          <span className="text-paragraph-xs text-text-sub-600">{history[0] ? `Saved version ${history[0].version}` : "Using default settings"}</span>
          {history.length > 1 && <select className={`${inputClass} max-w-52`} aria-label="Load saved model settings" value=""
            onChange={(event) => { const revision = history.find(({ version }) => String(version) === event.target.value); if (revision) setDraft(revision.settings); }}>
            <option value="">Load a saved version</option>
            {history.map(({ version, savedAt }) => <option key={version} value={version}>Version {version} · {savedAt.slice(0, 10)}</option>)}
          </select>}
        </div>
      </fieldset>
      {role === "discovery" ? <section className={panel}>
        <h3 className="text-label-md">Discovery Strategist sandbox</h3>
        <p className="text-paragraph-sm">Test structured recommendations using sanitized fixtures.</p>
        <Link href="/agent-workflows?agent=discovery" className={buttonClass}>Open fixture sandbox</Link>
      </section> : <fieldset className={panel} disabled={Boolean(busy)}>
        <h3 className="text-label-md">Model playground</h3>
        <Field label="Sample input" htmlFor="agent-model-sample" description="Use fictional inputs. Test requests may incur OpenRouter charges.">
          <textarea id="agent-model-sample" className={inputClass} rows={4} maxLength={3000} value={sample} onChange={(event) => setSample(event.target.value)} />
        </Field>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} disabled={!draft.primary || !sample.trim()} onClick={() => void send("test")}>Test primary</button>
          <button type="button" className={buttonClass} disabled={!draft.primary || !draft.alternative || !sample.trim()} onClick={() => void send("compare")}>Compare models</button>
        </div>
      </fieldset>}
      <div aria-live="polite" className="text-paragraph-sm">
        {busy && <p>Working…</p>}{notice && <p>{notice}</p>}{error && <p role="alert" className="text-error-base">{error}</p>}
      </div>
      {results.length > 0 && <div className="grid gap-3 sm:grid-cols-2">{results.map((result, index) => (
        <section className={panel} key={`${result.model}-${index}`}>
          <h3 className="break-words text-label-md">{result.model}</h3>
          <p className="text-paragraph-sm text-text-sub-600">{result.validJson ? "Valid JSON" : "Invalid result"} · {result.latencyMs} ms · {result.actualCost == null ? "Cost unavailable" : `$${result.actualCost}`}</p>
          {result.validJson && <p className="text-paragraph-sm text-text-sub-600">{result.inputTokens ?? "–"} input · {result.outputTokens ?? "–"} output · {result.reasoningTokens ?? "–"} reasoning tokens</p>}
          {result.error && <p className="text-paragraph-sm text-error-base">{result.error}</p>}
          {result.output && <div className="space-y-2 whitespace-pre-wrap text-paragraph-sm">
            <p>{result.output.assessment}</p><p>{result.output.draft}</p>
            {result.output.missingInformation.length > 0 && <ul className="list-inside list-disc">{result.output.missingInformation.map((item, i) => <li key={i}>{item}</li>)}</ul>}
          </div>}
        </section>
      ))}</div>}
    </div>
  );
}

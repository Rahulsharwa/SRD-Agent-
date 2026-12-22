"use client";

import { useState } from "react";
import { budgetRulesSchema, budgetUnit, formatBudgetAmount, type BudgetRule, type BudgetStatus } from "@/lib/api-usage/budget-config";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { useDialogs } from "@/components/DialogProvider";

const actions: Record<BudgetRule["action"], string> = {
  notify: "Show alert only", pause_scope: "Pause matching requests",
  pause_ai: "Pause all AI requests", approval: "Require admin approval to resume",
};
const fields = ({ period, scope, target, limit, action, unit }: BudgetStatus): BudgetRule => ({ period, scope, target, limit, action, ...(unit ? { unit } : {}) });

export function ApiBudgetsEditor({ initial }: { initial: BudgetStatus[] }) {
  const [statuses, setStatuses] = useState(initial);
  const dialogs = useDialogs();
  const [rules, setRules] = useState<BudgetRule[]>(() => initial.map(fields));
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  function edit(index: number, patch: Partial<BudgetRule>) {
    setRules((current) => current.map((rule, position) => position === index ? { ...rule, ...patch } : rule));
  }

  async function request(key?: string) {
    setNotice("");
    setError("");
    const candidate = budgetRulesSchema.safeParse(rules);
    if (!key && !candidate.success) {
      setError(candidate.error.issues[0]?.message ?? "Check the budget rules.");
      return;
    }
    setWorking(true);
    try {
      const response = await fetch("/api/settings/api-usage", {
        method: key ? "POST" : "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(key ? { key } : rules),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(data)) throw new Error(data?.error ?? "The request failed.");
      setStatuses(data);
      if (!key) setRules(data.map(fields));
      setNotice(key ? "AI requests resumed for this budget period." : "Spending controls saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed.");
    } finally { setWorking(false); }
  }

  return (
    <div className="max-w-4xl space-y-4">
      {statuses.length > 0 && <section className="space-y-2 rounded-xl border border-stroke-soft-200 p-4">
        <h3 className="text-label-md">Current period</h3>
        {statuses.map((status) => {
          const percentage = Math.floor(100 * status.spent / status.limit);
          const level = percentage >= 100 ? "Limit reached" : percentage >= 80 ? "80% alert" : percentage >= 50 ? "50% alert" : "Below 50%";
          return (
            <div key={status.key} className="flex flex-wrap items-center justify-between gap-2 border-t border-stroke-soft-200 py-2 text-paragraph-sm">
              <span className="capitalize">{status.period} · {status.scope === "all" ? "Workspace" : `${status.scope} · ${status.target}`}</span>
              <span>{formatBudgetAmount(status.spent, budgetUnit(status), 4)} / {formatBudgetAmount(status.limit, budgetUnit(status))} · {status.resumed ? "Resume approved" : level}</span>
              {percentage >= 100 && status.action === "approval" && !status.resumed &&
                <button className={buttonClass} type="button" disabled={working} onClick={async () => {
                  if (await dialogs.confirm({ title: "Resume AI requests?", description: "AI requests continue for the rest of this budget period, past its limit.", confirmLabel: "Resume" })) void request(status.key);
                }}>Approve resume</button>}
            </div>
          );
        })}
      </section>}
      <fieldset disabled={working} className="space-y-3 rounded-xl border border-stroke-soft-200 p-4">
        <h3 className="text-label-md text-text-strong-950">Budget rules</h3>
        <p className="text-paragraph-sm text-text-sub-600">Controls use costs recorded for the current UTC period. Requests already running can finish.
          SignalHire and EmailVerify report credits, not prices: limit them with a Provider rule measured in credits.</p>
        {rules.length === 0 && <p className="rounded-lg border border-dashed border-stroke-soft-200 px-3 py-4 text-center text-paragraph-sm text-text-sub-600">No limits yet, so AI requests are never paused for cost. Add a rule to be warned or to pause at a daily or monthly amount.</p>}
        {rules.map((rule, index) => <div key={index} className="grid gap-2 border-t border-stroke-soft-200 pt-3 sm:grid-cols-3">
          <label className="text-label-xs">Period
            <select className={inputClass} value={rule.period} onChange={(event) => edit(index, { period: event.target.value as BudgetRule["period"] })}>
              <option value="daily">Daily</option><option value="monthly">Monthly</option>
            </select>
          </label>
          <label className="text-label-xs">Scope
            <select className={inputClass} value={rule.scope} onChange={(event) => edit(index, { scope: event.target.value as BudgetRule["scope"], target: "", unit: undefined })}>
              <option value="all">Workspace</option><option value="agent">Agent</option><option value="provider">Provider</option>
            </select>
          </label>
          <label className="text-label-xs">Limit ({budgetUnit(rule) === "credits" ? "credits" : "USD"})
            <input className={inputClass} type="number" min="0.01" step={budgetUnit(rule) === "credits" ? "1" : "0.01"} value={rule.limit}
              onChange={(event) => edit(index, { limit: Number(event.target.value) })} />
          </label>
          {rule.scope === "provider" && <label className="text-label-xs">Measured in
            <select className={inputClass} value={budgetUnit(rule)} onChange={(event) => edit(index, { unit: event.target.value === "credits" ? "credits" : undefined })}>
              <option value="usd">USD (reported cost)</option><option value="credits">Provider credits</option>
            </select>
          </label>}
          {rule.scope !== "all" && <label className="text-label-xs">{rule.scope === "agent" ? "Agent key" : "Provider key"}
            <input className={inputClass} value={rule.target} onChange={(event) => edit(index, { target: event.target.value })}
              placeholder={rule.scope === "agent" ? "research, outreach, followUp, reply, configurator" : "openrouter, apify, signalhire, emailverify"} />
          </label>}
          <label className="text-label-xs">At the limit
            <select className={inputClass} value={rule.action} onChange={(event) => edit(index, { action: event.target.value as BudgetRule["action"] })}>
              {Object.entries(actions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <button type="button" className={`${buttonClass} self-end`} onClick={() => setRules((current) => current.filter((_, position) => position !== index))}>Remove rule</button>
        </div>)}
        <div className="flex flex-wrap gap-2">
          <button className={buttonClass} type="button" disabled={rules.length >= 30} onClick={() =>
            setRules((current) => [...current, { period: "monthly", scope: "all", limit: 10, target: "", action: "notify" }])}>Add rule</button>
          <button className={primaryClass} type="button" onClick={() => void request()}>{working ? "Saving…" : "Save spending controls"}</button>
        </div>
        <div aria-live="polite" className="text-paragraph-sm">{notice && <p>{notice}</p>}{error && <p role="alert" className="text-error-base">{error}</p>}</div>
      </fieldset>
    </div>
  );
}

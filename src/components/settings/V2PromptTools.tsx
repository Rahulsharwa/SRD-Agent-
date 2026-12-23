"use client";

import Link from "next/link";
import { useRef } from "react";
import { RiArrowRightLine, RiLockLine } from "@remixicon/react";
import { detectPromptFramework, promptFrameworkIssues, promptFrameworks } from "@/lib/agent-prompts/config";
import { joinPromptSections, splitPromptSections } from "@/lib/agent-prompts/sections";
import { inspectPromptTokens, promptTokenErrors, promptTokenWarnings, PROMPT_VARIABLES, V2_EXPRESSIONS } from "@/lib/agent-prompts/variables";
import { estimateTokens } from "@/lib/agent-prompts/budget";
import { inputClass } from "@/components/v2/controls";

const textArea = `${inputClass} font-mono leading-relaxed`;

export type PipelineStep = { agent: string; label: string; published: number | null };

/** Research → First touch → Follow-up → Reply, read-only: which version of each is live. */
export function V2Pipeline({ steps, current }: { steps: PipelineStep[]; current: string }) {
  return (
    <ol className="grid gap-2 sm:grid-cols-3" aria-label="Campaign email agents">
      {steps.map((step, index) => (
        <li key={step.agent} className="flex items-center gap-1.5">
          <Link href={`/agent-workflows?agent=${step.agent}`} aria-current={step.agent === current ? "step" : undefined}
            className={`min-w-0 flex-1 rounded-lg border px-3 py-2 ${step.agent === current ? "border-primary-base bg-primary-alpha-10" : "border-stroke-soft-200 hover:bg-bg-weak-50"}`}>
            <span className="block text-label-sm">{index + 1}. {step.label}</span>
            <span className="block text-paragraph-xs text-text-sub-600">{step.published ? `Published v${step.published}` : "Not published"}</span>
          </Link>
          {index < steps.length - 1 && <RiArrowRightLine className="hidden shrink-0 text-text-soft-400 xl:block" aria-hidden />}
        </li>
      ))}
    </ol>
  );
}

/**
 * The system prompt as its sections. Editable ones are textareas; protected
 * ones (V2: 3 Available Tools, 10 Output Format) are shown read-only — the
 * server refuses any change to them, and they are stripped before a run.
 */
export function SectionEditor({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled: boolean }) {
  const sections = splitPromptSections(value);
  const focused = useRef<{ index: number; element: HTMLTextAreaElement } | null>(null);

  function update(index: number, body: string) {
    onChange(joinPromptSections(sections.map((section, at) => (at === index ? { ...section, body } : section))));
  }
  function insert(token: string) {
    const target = focused.current;
    if (!target) return;
    const { selectionStart, selectionEnd, value: current } = target.element;
    update(target.index, `${current.slice(0, selectionStart)}${token}${current.slice(selectionEnd)}`);
    requestAnimationFrame(() => { target.element.focus(); target.element.setSelectionRange(selectionStart + token.length, selectionStart + token.length); });
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5" aria-label="Insert a variable at the cursor">
        {Object.entries(PROMPT_VARIABLES).map(([name, description]) => (
          <button key={name} type="button" title={description} disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={() => insert(`{{${name}}}`)}
            className="relative rounded-md border border-stroke-soft-200 px-1.5 py-0.5 font-mono text-paragraph-xs after:absolute after:inset-x-0 after:-inset-y-0.5 after:content-[''] hover:bg-bg-weak-50">{`{{${name}}}`}</button>
        ))}
      </div>
      {sections.map((section, index) => (
        <div key={`${index}-${section.name}`} className="space-y-1">
          {section.heading && <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-label-sm">{section.heading.trim()}</span>
            {section.protected && <span className="flex items-center gap-1 rounded-full bg-bg-weak-50 px-2 py-0.5 text-label-xs"><RiLockLine className="size-3.5" aria-hidden />Fixed by the platform</span>}
          </div>}
          {section.protected
            ? <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-bg-weak-50 p-3 text-paragraph-xs text-text-sub-600">{section.body}</pre>
            : <textarea aria-label={section.heading ? `Section ${section.heading.replace(/^#\s+/, "").trim()}` : "Preamble"} className={textArea} spellCheck={false} disabled={disabled}
              rows={Math.min(18, Math.max(3, section.body.split("\n").length + 1))} value={section.body}
              onFocus={(event) => { focused.current = { index, element: event.currentTarget }; }}
              onChange={(event) => update(index, event.target.value)} />}
          <TokenChips text={section.body} />
        </div>
      ))}
    </div>
  );
}

const KIND_CLASS: Record<string, string> = {
  variable: "bg-success-lighter text-success-base", expression: "bg-information-lighter text-information-base", merge: "bg-bg-weak-50 text-text-sub-600",
  alias: "bg-warning-lighter text-warning-base", unknown: "bg-error-lighter text-error-base", forbidden: "bg-error-lighter text-error-base",
};

/** The `{{ }}` tokens a text uses, coloured by what fills them (variable, expression, send-time merge, alias, unknown). */
export function TokenChips({ text }: { text: string }) {
  const tokens = [...new Map(inspectPromptTokens(text).map((token) => [token.raw, token])).values()];
  if (!tokens.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {tokens.map((token) => <span key={token.raw} title={token.kind} className={`rounded px-1.5 py-0.5 font-mono text-paragraph-xs ${KIND_CLASS[token.kind]}`}>{token.raw}</span>)}
    </div>
  );
}

/** Live checks while typing: size against the framework's limit and a token estimate, sections, tokens. */
export function PromptChecks({ systemPrompt, userPrompt }: { systemPrompt: string; userPrompt: string }) {
  const framework = detectPromptFramework(systemPrompt);
  const v2 = framework === "v2-10";
  const definition = promptFrameworks[framework];
  const errors = [...promptFrameworkIssues(systemPrompt, framework), ...promptTokenErrors(systemPrompt, { field: "system", v2 }), ...promptTokenErrors(userPrompt, { field: "user", v2 })];
  const warnings = [...promptTokenWarnings(systemPrompt), ...promptTokenWarnings(userPrompt)];
  const sent = joinPromptSections(splitPromptSections(systemPrompt, framework).filter((section) => !section.protected));
  return (
    <div className="space-y-1 rounded-lg border border-stroke-soft-200 p-3 text-paragraph-xs" aria-live="polite">
      <p><span className="font-medium">{definition.label}</span> · {systemPrompt.length.toLocaleString("en-US")} / {definition.maxSystemChars.toLocaleString("en-US")} characters
        · about {estimateTokens(sent, userPrompt).toLocaleString("en-US")} tokens sent (protected sections removed, before the record)</p>
      {v2 && <p className="text-text-sub-600">User prompt expressions: <code>{`{{ ${V2_EXPRESSIONS.now} }}`}</code> and <code>{`{{ ${V2_EXPRESSIONS.json} }}`}</code> (the record). Nothing else is evaluated.</p>}
      {errors.map((message) => <p key={message} role="alert" className="text-error-base">{message}</p>)}
      {warnings.map((message) => <p key={message} className="text-warning-base">{message}</p>)}
      {!errors.length && !warnings.length && <p className="text-success-base">Sections and variables check out.</p>}
    </div>
  );
}

export type BuiltRequest = {
  framework: string; editableInstructions: string; userPrompt: string;
  routes: { route: string; model: string; promptTokens: number; contextTokens: number; fits: boolean }[];
};

/** Exactly what a run sends for the chosen record (the live request builder), and whether it fits each model route. */
export function RequestView({ request }: { request: BuiltRequest }) {
  return (
    <div className="space-y-2 text-paragraph-xs">
      <ul className="space-y-0.5">
        {request.routes.length ? request.routes.map((route) => (
          <li key={route.route} className={route.fits ? "" : "text-error-base"}>
            {route.route} · {route.model} · ~{route.promptTokens.toLocaleString("en-US")} of {route.contextTokens.toLocaleString("en-US")} tokens {route.fits ? "fits" : "does not fit"}
          </li>
        )) : <li className="text-text-sub-600">No model route is configured for this role.</li>}
      </ul>
      <details><summary className="cursor-pointer">System instructions sent ({request.editableInstructions.length.toLocaleString("en-US")} characters)</summary>
        <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-bg-weak-50 p-3">{request.editableInstructions}</pre>
      </details>
      <details><summary className="cursor-pointer">User message sent ({request.userPrompt.length.toLocaleString("en-US")} characters)</summary>
        <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-bg-weak-50 p-3">{request.userPrompt}</pre>
      </details>
    </div>
  );
}

export type Validation = { ok: boolean; errors: string[]; warnings: string[] };

export function ValidationView({ validation, label }: { validation: Validation; label?: string }) {
  return (
    <div className="space-y-0.5 text-paragraph-xs">
      <p className={validation.ok ? "text-success-base" : "text-error-base"}>{label ? `${label}: ` : ""}{validation.ok ? "Passes the schema and every server check." : `${validation.errors.length} problem${validation.errors.length === 1 ? "" : "s"}`}</p>
      {validation.errors.map((message) => <p key={message} className="text-error-base">· {message}</p>)}
      {validation.warnings.map((message) => <p key={message} className="text-warning-base">· {message}</p>)}
    </div>
  );
}

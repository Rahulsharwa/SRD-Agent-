"use client";

import { useId, useRef } from "react";
import { RiDeleteBin6Line } from "@remixicon/react";
import { Field } from "@/components/settings/SettingsKit";
import { NODE_LABELS, VARIABLES, type WorkflowNode } from "@/lib/v2/workflow";
import { buttonClass, inputClass } from "../controls";

export function NodeInspector({ node, edge, disabled, expanded, update, remove }: {
  node?: WorkflowNode;
  edge?: boolean;
  disabled: boolean;
  expanded: boolean;
  update: (changes: Partial<WorkflowNode>) => void;
  remove: () => void;
}) {
  const id = useId();
  const prompt = useRef<HTMLTextAreaElement>(null);

  if (!node) {
    return (
      <aside className="border-t border-stroke-soft-200 bg-bg-white-0 p-3 @min-[650px]:border-l @min-[650px]:border-t-0">
        <h3 className="text-label-sm text-text-strong-950">{edge ? "Connection" : "Node configuration"}</h3>
        {edge
          ? <button className={`${buttonClass} mt-3`} disabled={disabled} onClick={remove}><RiDeleteBin6Line aria-hidden /> Remove connection</button>
          : <p className="mt-1 text-paragraph-xs text-text-sub-600">Select a node to edit its settings.</p>}
      </aside>
    );
  }

  const isPrompt = node.kind === "system-prompt" || node.kind === "user-prompt";

  function insert(variable: string) {
    if (!prompt.current || !node) return;
    const editor = prompt.current;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const token = `{{${variable}}}`;
    update({ prompt: node.prompt.slice(0, start) + token + node.prompt.slice(end), variables: [...new Set([...node.variables, variable])] });
    requestAnimationFrame(() => {
      editor.focus();
      editor.setSelectionRange(start + token.length, start + token.length);
    });
  }

  return (
    <aside className={`border-t border-stroke-soft-200 bg-bg-white-0 p-3 @min-[650px]:overflow-y-auto @min-[650px]:border-l @min-[650px]:border-t-0 ${expanded ? "" : "@min-[650px]:max-h-[430px]"}`}>
      <h3 className="mb-3 text-label-sm text-text-strong-950">{NODE_LABELS[node.kind]} configuration</h3>
      <fieldset disabled={disabled} className="space-y-3">
        <Field label="Node name" htmlFor={`${id}-name`}>
          <input id={`${id}-name`} className={inputClass} maxLength={100} value={node.name} onChange={(event) => update({ name: event.target.value })} />
        </Field>
        <Field label="Description" htmlFor={`${id}-desc`}>
          <textarea id={`${id}-desc`} className={inputClass} rows={2} maxLength={1500} value={node.description} onChange={(event) => update({ description: event.target.value })} />
        </Field>
        {isPrompt && (
          <>
            <Field label={NODE_LABELS[node.kind]} htmlFor={`${id}-prompt`}>
              <textarea ref={prompt} id={`${id}-prompt`} className={`${inputClass} font-mono leading-relaxed`}
                spellCheck={false} rows={8} maxLength={15000} value={node.prompt} onChange={(event) => update({ prompt: event.target.value })} />
              <p className="text-right text-paragraph-xs text-text-sub-600">{node.prompt.length.toLocaleString()} characters</p>
            </Field>
            <details className="rounded-lg border border-stroke-soft-200 p-2">
              <summary className="cursor-pointer py-1 text-label-xs text-text-sub-600">Insert a variable</summary>
              <div className="mt-2 flex flex-wrap gap-1">
                {VARIABLES.map((variable) => <button type="button" key={variable} onClick={() => insert(variable)}
                  className="rounded bg-bg-weak-50 px-1.5 py-1 font-mono text-paragraph-xs text-primary-base hover:underline">{variable}</button>)}
              </div>
            </details>
          </>
        )}
        {node.kind === "model" && (
          <>
            <Field label="AI model" htmlFor={`${id}-model`} description="Leave blank to inherit the organization’s default model.">
              <input id={`${id}-model`} className={inputClass} placeholder="openai/gpt-4.1-mini" maxLength={160}
                value={node.model} onChange={(event) => update({ model: event.target.value })} />
            </Field>
            <Field label="Temperature" htmlFor={`${id}-temperature`}>
              <input id={`${id}-temperature`} className={inputClass} type="number" min={0} max={2} step={0.1}
                value={node.temperature} onChange={(event) => update({ temperature: Number(event.target.value) })} />
            </Field>
          </>
        )}
        <Field label="Input variables" htmlFor={`${id}-variables`} description="Separate variable names with commas.">
          <input key={`${node.id}:${node.variables.join(",")}`} id={`${id}-variables`} className={inputClass} defaultValue={node.variables.join(", ")}
            onBlur={(event) => {
              const variables = event.target.value.split(",").map((entry) => entry.trim()).filter(Boolean);
              if (variables.join(",") !== node.variables.join(",")) update({ variables });
            }} />
        </Field>
        {!isPrompt && (
          <Field label={node.kind === "condition" ? "Conditions and rules" : node.kind === "approval" ? "Approval requirements" : "Node settings"} htmlFor={`${id}-settings`}>
            <textarea id={`${id}-settings`} className={inputClass} rows={3} maxLength={6000} value={node.settings} onChange={(event) => update({ settings: event.target.value })} />
          </Field>
        )}
        <Field label="Output configuration" htmlFor={`${id}-output`}>
          <textarea id={`${id}-output`} className={inputClass} rows={2} maxLength={2000} value={node.output} onChange={(event) => update({ output: event.target.value })} />
        </Field>
        <button type="button" className={buttonClass} onClick={remove}><RiDeleteBin6Line aria-hidden /> Remove node</button>
      </fieldset>
    </aside>
  );
}

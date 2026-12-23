"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RiArrowRightLine, RiGitBranchLine } from "@remixicon/react";
import { Field } from "@/components/settings/SettingsKit";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { agentDefinition, agentDisplayName, isRetiredAgent, listedAgents, MAX_SYSTEM_PROMPT_CHARS, promptDraft, starterPrompt, type AgentId, type PromptDraft } from "@/lib/agent-prompts/config";
import type { PromptProposal } from "@/lib/agent-prompts/preview";
import type { PromptRevision, PromptWorkspace } from "@/lib/agent-prompts/store";
import { useDialogs } from "@/components/DialogProvider";
import { isV2Agent } from "@/lib/agent-prompts/v2/agents";
import { PromptChecks, RequestView, SectionEditor, V2Pipeline, ValidationView, type BuiltRequest, type PipelineStep, type Validation } from "./V2PromptTools";

const panel = "space-y-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4 sm:p-5";
const textArea = `${inputClass} font-mono leading-relaxed`;
type Preview = { id: string; model: string; profileVersion: number | null; promptVersion: number | null; output: unknown; validation?: Validation };
type Action = "save" | "approve" | "publish" | "restore" | "proposal" | "preview";
type Fixture = { key: string; label: string; sample: string };
type FixtureTest = { passed: boolean; results: (Validation & { key: string; label: string })[] };

export function AgentPromptEditor({ agent, initial, agentModel, configuratorModel, profileVersion, pipeline }: {
  agent: AgentId; initial: PromptWorkspace; agentModel: string | null; configuratorModel: string | null; profileVersion: number | null;
  /** V2 agents: the four email agents and their published versions. */
  pipeline?: PipelineStep[];
}) {
  const v2 = isV2Agent(agent);
  const [fixtures, setFixtures] = useState<Fixture[]>([]);
  const [built, setBuilt] = useState<BuiltRequest | null>(null);
  const [fixtureTest, setFixtureTest] = useState<FixtureTest | null>(null);
  const [workspace, setWorkspace] = useState(initial);
  const dialogs = useDialogs();
  const router = useRouter();
  const [viewed, setViewed] = useState(initial.current);
  const [draft, setDraft] = useState<PromptDraft>(initial.current ?? starterPrompt(agent));
  const [instructions, setInstructions] = useState("");
  const [sample, setSample] = useState("");
  const [proposal, setProposal] = useState<PromptProposal | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const panelHeading = useRef<HTMLHeadingElement>(null);
  const definition = agentDefinition(agent);
  const stages = [
    definition.inputLabel, "Retrieve approved context", definition.label, "Run selected model",
    "Submit tool result", "Validate output", "Record execution", definition.reviewLabel,
  ];
  const endpoint = `/api/agent-workflows/${agent}`;
  useEffect(() => {
    if (!v2) return;
    void fetch(`${endpoint}?fixtures=1`).then((response) => response.json()).then((data: { fixtures?: Fixture[] }) => setFixtures(data.fixtures ?? [])).catch(() => undefined);
  }, [endpoint, v2]);
  const status = viewed?.publishedAt ? "Published" : viewed?.approvedAt ? "Approved" : "Draft";
  const dirty = !viewed || ["systemPrompt", "userPrompt", "summary"].some((key) => draft[key as keyof PromptDraft] !== viewed[key as keyof PromptDraft]);

  function openRevision(revision: PromptRevision) {
    setViewed(revision);
    setDraft({ systemPrompt: revision.systemPrompt, userPrompt: revision.userPrompt, summary: revision.summary });
  }

  async function request<T>(url: string, body?: object): Promise<T> {
    const response = await fetch(url, body ? {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    } : undefined);
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error ?? "Could not complete the request.");
    return data;
  }

  async function inspect(version: number) {
    setBusy("history");
    setError("");
    setNotice("");
    try {
      openRevision(await request<PromptRevision>(`${endpoint}?version=${version}`));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not open the version."); }
    finally { setBusy(""); }
  }

  /** V2: what publishing would rewrite, and the fixture test it needs first. */
  async function confirmPublish() {
    if (!viewed) return;
    setError("");
    const impact = await request<{ drafts: number; approved: number; fixtureTestPassed: boolean | null }>(`${endpoint}?impact=${viewed.version}`).catch(() => null);
    if (!impact) { setError("Could not check what publishing would change."); return; }
    if (impact.fixtureTestPassed === false) { setError("Run the package fixture test on this version, and have it pass, before publishing."); return; }
    const ok = await dialogs.confirm({ title: `Publish version ${viewed.version}?`,
      description: impact.drafts ? `${impact.drafts} unsent draft${impact.drafts === 1 ? " was" : "s were"} written with another version${impact.approved ? ` (${impact.approved} approved)` : ""}. They will be written again with this one before they send.`
        : "No unsent drafts are affected.", confirmLabel: "Publish" });
    if (ok) void perform("publish");
  }

  async function showRequest() {
    setError("");
    const target = viewed && !dirty ? { version: viewed.version } : { draft };
    setBusy("request");
    try { setBuilt((await request<{ request: BuiltRequest }>(endpoint, { action: "request", target, sample })).request); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not build the request."); }
    finally { setBusy(""); }
  }

  async function testFixtures() {
    if (!viewed) return;
    setError("");
    setNotice("");
    setFixtureTest(null);
    setBusy("fixtureTest");
    try {
      const data = await request<{ result: FixtureTest; workspace: PromptWorkspace }>(endpoint, { action: "fixtureTest", version: viewed.version });
      setFixtureTest(data.result);
      setWorkspace(data.workspace);
      setNotice(data.result.passed ? `Version ${viewed.version} passed every package fixture.` : `Version ${viewed.version} did not pass every fixture.`);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not run the fixture test."); }
    finally { setBusy(""); }
  }

  async function perform(action: Action) {
    setError("");
    setNotice("");
    const baseVersion = workspace.current?.version ?? 0;
    const target = viewed && !dirty ? { version: viewed.version } : { draft };
    if (action === "save" || ((action === "proposal" || action === "preview") && "draft" in target)) {
      const validated = promptDraft.safeParse(draft);
      if (!validated.success) {
        setError(validated.error.issues[0]?.message ?? "Check the prompts and change summary.");
        return;
      }
    }
    if ((action === "approve" || action === "publish" || action === "restore") && !viewed) return;
    const body = action === "save" ? { action, baseVersion, draft }
      : action === "proposal" ? { action, target, instructions }
        : action === "preview" ? { action, target, sample }
          : { action, version: viewed?.version, ...(action === "restore" ? { baseVersion } : {}) };
    setBusy(action);
    if (action === "proposal") setProposal(null);
    if (action === "preview") setPreview(null);
    try {
      const data = await request<{
        workspace: PromptWorkspace; revision?: PromptRevision; result?: Preview & { proposal?: PromptProposal };
      }>(endpoint, body);
      setWorkspace(data.workspace);
      if (data.revision) {
        openRevision(data.revision);
        setNotice(action === "publish" ? `Published version ${data.revision.version}.`
          : action === "approve" ? `Approved version ${data.revision.version}.` : `Saved draft version ${data.revision.version}.`);
      }
      if (action === "proposal" && data.result?.proposal) {
        setProposal(data.result.proposal);
        setNotice("Review the proposal before loading it into your draft.");
      }
      if (action === "preview" && data.result) setPreview(data.result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not complete the action.");
      if (action === "preview" || action === "proposal") {
        const newest = await request<PromptWorkspace>(endpoint).catch(() => null);
        if (newest) setWorkspace(newest);
      }
    } finally { setBusy(""); }
  }

  return (
    <div className="mx-auto max-w-[1320px] space-y-4">
      <nav aria-label="Agent workflows" className="grid grid-cols-2 gap-2 lg:grid-cols-3">
        {listedAgents.map(({ id, job }) => (
          <Link key={id} href={`/agent-workflows?agent=${id}`} aria-current={id === agent ? "page" : undefined}
            className={`rounded-lg border px-3 py-2.5 text-label-sm ${id === agent ? "border-primary-base bg-primary-alpha-10 text-primary-base" : "border-stroke-soft-200 hover:bg-bg-weak-50"}`}
            onClick={(event) => {
              if (id === agent) return;
              if (busy) { event.preventDefault(); return; }
              if (dirty && JSON.stringify(draft) !== JSON.stringify(starterPrompt(agent))) {
                event.preventDefault();
                void dialogs.confirm({ title: "Discard unsaved changes?", description: "Your edits to this agent's prompt are not saved.", confirmLabel: "Discard and leave", variant: "error" })
                  .then((ok) => { if (ok) router.push(`/agent-workflows?agent=${id}`); });
              }
            }}>
            <span className="block">{agentDisplayName(id)}</span>
            <span className={`block text-paragraph-xs ${id === agent ? "text-primary-base" : "text-text-sub-600"}`}>{job}</span>
          </Link>
        ))}
      </nav>
      {isRetiredAgent(agent) && (
        <p className="rounded-lg bg-warning-lighter px-3 py-2 text-paragraph-sm text-warning-dark">
          The Sequence writer now writes every new AI campaign. This agent only writes campaigns created before it; its versions stay so those keep working.{" "}
          <Link href="/agent-workflows?agent=v2Sequence" className="text-label-sm underline">Open the Sequence writer</Link>
        </p>
      )}
      <section className={panel} aria-labelledby="agent-flow-heading">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 id="agent-flow-heading" className="flex items-center gap-2 text-label-md"><RiGitBranchLine aria-hidden />{agentDisplayName(agent)} preview flow</h2>
            <p className="mt-1 text-paragraph-sm text-text-sub-600">{definition.objective}</p>
          </div>
          <span className="rounded-full bg-bg-weak-50 px-2.5 py-1 text-label-xs">{v2 ? "V2.0 ten sections · " : ""}Sandbox · review only</span>
        </div>
        {v2 && pipeline ? <V2Pipeline steps={pipeline} current={agent} /> : <ol className="grid gap-2 sm:grid-cols-4 xl:grid-cols-8">
          {stages.map((stage, index) => (
            <li key={stage} className="flex items-center gap-1.5">
              {index === 2
                ? <button className={`${primaryClass} w-full`} onClick={() => panelHeading.current?.focus()} type="button">{stage}</button>
                : <span className="min-w-0 flex-1 rounded-lg border border-stroke-soft-200 px-3 py-2 text-label-sm">{stage}</span>}
              {index < stages.length - 1 && <RiArrowRightLine className="hidden shrink-0 text-text-soft-400 xl:block" aria-hidden />}
            </li>
          ))}
        </ol>}
        <div className="flex flex-wrap gap-x-5 gap-y-1 border-t border-stroke-soft-200 pt-3 text-paragraph-xs text-text-sub-600">
          <span>Agent model · {agentModel ?? "Choose a model"}</span>
          <span>Configurator model · {configuratorModel ?? "Choose a model"}</span>
          <span>Approved knowledge · {profileVersion ? `v${profileVersion}` : "No approved profile"}</span>
          <span>Active prompt · {workspace.publishedVersion ? `v${workspace.publishedVersion}` : "Awaiting publication"}</span>
        </div>
      </section>
      <div aria-live="polite" className="text-paragraph-sm">
        {notice && <p>{notice}</p>}{error && <p role="alert" className="text-error-base">{error}</p>}
      </div>
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(280px,0.65fr)]">
        <fieldset disabled={Boolean(busy)} className={panel}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 tabIndex={-1} ref={panelHeading} className="text-label-md">Prompt configuration</h2>
            <span className="rounded-full bg-bg-weak-50 px-2 py-1 text-label-xs">
              {viewed ? `v${viewed.version} · ${status}${dirty ? " · unsaved edits" : ""}` : "Unsaved draft"}
            </span>
          </div>
          {v2 ? <div className="space-y-2">
            <h3 className="text-label-sm">System prompt</h3>
            <p className="text-paragraph-xs text-text-sub-600">Edit any section except the two the platform fixes. Click a variable to insert it at the cursor.</p>
            <SectionEditor value={draft.systemPrompt} disabled={Boolean(busy)} onChange={(systemPrompt) => setDraft({ ...draft, systemPrompt })} />
          </div> : <Field label="System prompt" htmlFor="agent-system-prompt" description="Keep all six sections. Runtime variables include {{organization_name}} and {{current_datetime}}.">
            <textarea id="agent-system-prompt" className={textArea} rows={13} spellCheck={false} maxLength={MAX_SYSTEM_PROMPT_CHARS}
              value={draft.systemPrompt} onChange={(event) => setDraft({ ...draft, systemPrompt: event.target.value })} />
            <span className="text-paragraph-xs text-text-sub-600">{draft.systemPrompt.length.toLocaleString()} characters</span>
          </Field>}
          <Field label="User prompt" htmlFor="agent-user-prompt">
            <textarea id="agent-user-prompt" className={textArea} rows={6} spellCheck={false} maxLength={12000}
              value={draft.userPrompt} onChange={(event) => setDraft({ ...draft, userPrompt: event.target.value })} />
            <span className="text-paragraph-xs text-text-sub-600">{draft.userPrompt.length.toLocaleString()} characters</span>
          </Field>
          <PromptChecks systemPrompt={draft.systemPrompt} userPrompt={draft.userPrompt} />
          <Field label="Change summary" htmlFor="agent-change-summary">
            <input id="agent-change-summary" className={inputClass} maxLength={600} value={draft.summary}
              onChange={(event) => setDraft({ ...draft, summary: event.target.value })} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <button className={primaryClass} type="button" disabled={!dirty} onClick={() => void perform("save")}>Save new draft</button>
            <button className={buttonClass} type="button" disabled={dirty || !viewed || Boolean(viewed.approvedAt)} onClick={() => void perform("approve")}>Approve version</button>
            <button className={buttonClass} type="button" disabled={dirty || !viewed?.approvedAt || Boolean(viewed?.publishedAt)} onClick={() => void (v2 ? confirmPublish() : perform("publish"))}>Publish approved version</button>
            <button className={buttonClass} type="button" disabled={!viewed || dirty} onClick={() => void perform("restore")}>Restore as new draft</button>
          </div>
        </fieldset>
        <div className="space-y-4">
          <fieldset disabled={Boolean(busy)} className={panel}>
            <h2 className="text-label-md">AI configurator</h2>
            <Field label="How should this agent work?" htmlFor="agent-config-instructions">
              <textarea id="agent-config-instructions" className={inputClass} rows={5} maxLength={5000} value={instructions}
                onChange={(event) => setInstructions(event.target.value)} placeholder="Describe the behavior, tone, or decision rules you want." />
            </Field>
            <button className={buttonClass} type="button" disabled={(agent !== "discovery" && !configuratorModel) || !instructions.trim()} onClick={() => void perform("proposal")}>Generate proposal</button>
            {proposal && <div className="space-y-2 border-t border-stroke-soft-200 pt-3 text-paragraph-sm">
              <p className="font-medium">{proposal.summary}</p>
              {proposal.missingInformation.length > 0 && <div><span>Missing information</span><ul className="list-inside list-disc">
                {proposal.missingInformation.map((item, index) => <li key={index}>{item}</li>)}
              </ul></div>}
              <details><summary className="cursor-pointer">Review proposed prompts</summary>
                <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words text-paragraph-xs">{proposal.systemPrompt}</pre>
                <pre className="mt-2 overflow-auto whitespace-pre-wrap break-words text-paragraph-xs">{proposal.userPrompt}</pre>
              </details>
              <button className={buttonClass} type="button" onClick={() => {
                const { systemPrompt, userPrompt, summary } = proposal;
                setDraft({ systemPrompt, userPrompt, summary });
                setProposal(null);
                setNotice("Proposal loaded into the editor. Save it as a draft when ready.");
              }}>Load into editor</button>
            </div>}
          </fieldset>
          <fieldset disabled={Boolean(busy)} className={panel}>
            <h2 className="text-label-md">Sandbox test</h2>
            <Field label="Sample input" htmlFor="agent-preview-input" description={agent === "discovery" ? "Runs against a sanitized fixture. No provider request or charge." : "Use fictional data. Model requests may incur provider charges."}>
              <textarea id="agent-preview-input" className={inputClass} rows={4} maxLength={40_000} value={sample} onChange={(event) => setSample(event.target.value)} />
            </Field>
            <div className="flex flex-wrap gap-2">
              <button className={buttonClass} type="button" disabled={(agent !== "discovery" && !agentModel) || !sample.trim()} onClick={() => void perform("preview")}>Run preview</button>
              {v2 ? fixtures.map((fixture) => (
                <button key={fixture.key} className={buttonClass} type="button" onClick={() => { setSample(fixture.sample); setBuilt(null); }}>{fixture.label}</button>
              )) : <button className={buttonClass} type="button" onClick={() => setSample(definition.exampleInput)}>Use example</button>}
              {v2 && <button className={buttonClass} type="button" disabled={!sample.trim()} onClick={() => void showRequest()}>Show request</button>}
            </div>
            {built && <RequestView request={built} />}
            {busy && <p role="status" className="text-paragraph-sm text-text-sub-600">Working…</p>}
            {preview && <div className="space-y-2">
              <p className="text-paragraph-xs text-text-sub-600">{preview.model} · {preview.promptVersion ? `Prompt v${preview.promptVersion}` : "Unsaved draft"} · {preview.profileVersion ? `Knowledge v${preview.profileVersion}` : "No approved knowledge"}</p>
              {preview.validation && <ValidationView validation={preview.validation} />}
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-bg-weak-50 p-3 text-paragraph-xs">{JSON.stringify(preview.output, null, 2)}</pre>
            </div>}
          </fieldset>
          {v2 && <fieldset disabled={Boolean(busy)} className={panel}>
            <h2 className="text-label-md">Package fixture test</h2>
            <p className="text-paragraph-xs text-text-sub-600">Runs the saved version on each package fixture for this agent (preview only; one model request each) and checks every result. A V2 version publishes only after its latest test passed.</p>
            <button className={buttonClass} type="button" disabled={!viewed || dirty || !agentModel} onClick={() => void testFixtures()}>
              {viewed ? `Test v${viewed.version} against ${fixtures.length || "the"} fixtures` : "Save a version first"}
            </button>
            {fixtureTest && <div className="space-y-2">{fixtureTest.results.map((result) => <ValidationView key={result.key} label={result.label} validation={result} />)}</div>}
          </fieldset>}
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <section className={panel}>
          <h2 className="text-label-md">Prompt versions</h2>
          {workspace.history.length ? <ul className="divide-y divide-stroke-soft-200 text-paragraph-sm">{workspace.history.map((row) => (
            <li key={row.version} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span>v{row.version} · {workspace.publishedVersion === row.version ? "Active" : row.publishedAt ? "Published" : row.approvedAt ? "Approved" : "Draft"} · {row.summary}</span>
              <button className={buttonClass} type="button" disabled={Boolean(busy)} onClick={async () => {
                if (dirty && !(await dialogs.confirm({ title: `Open version ${row.version}?`, description: "Your unsaved edits will be discarded.", confirmLabel: "Discard and open", variant: "error" }))) return;
                void inspect(row.version);
              }}>Open v{row.version}</button>
            </li>
          ))}</ul> : <p className="text-paragraph-sm text-text-sub-600">No saved versions yet.</p>}
        </section>
        <section className={panel}>
          <h2 className="text-label-md">Recent executions</h2>
          {workspace.runs.length ? <ul className="divide-y divide-stroke-soft-200 text-paragraph-xs">{workspace.runs.map((run) => (
            <li key={run.id} className="space-y-0.5 py-2">
              <p className="font-medium capitalize">{run.purpose.replace("_", " ")} · {run.status}</p>
              <p>{run.model} · {run.promptVersion ? `Prompt v${run.promptVersion}` : "Unsaved prompt"} · {run.profileVersion ? `Knowledge v${run.profileVersion}` : "No approved profile"}</p>
              <p className="break-all text-text-sub-600">{run.startedAt.slice(0, 19).replace("T", " ")} UTC · {run.id}</p>
            </li>
          ))}</ul> : <p className="text-paragraph-sm text-text-sub-600">No executions yet.</p>}
        </section>
      </div>
    </div>
  );
}

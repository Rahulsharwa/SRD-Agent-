"use client";

import { useEffect, useState } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import { RiArrowGoBackLine, RiArrowGoForwardLine, RiFullscreenExitLine, RiFullscreenLine, RiGitBranchLine, RiSaveLine } from "@remixicon/react";
import {
  AGENTS, saveWorkflowSchema, workflowNode,
  type AgentId, type NodeKind, type WorkflowDocument, type WorkflowEdge, type WorkflowGraph, type WorkflowNode, type WorkflowStatus,
} from "@/lib/v2/workflow";
import { buttonClass, inputClass, primaryClass } from "../controls";
import { NodeInspector } from "./NodeInspector";
import { NodePalette, WorkflowCanvas } from "./WorkflowCanvas";
import { useDialogs } from "@/components/DialogProvider";

type Selection = { node?: string; edge?: string };
type History = { past: WorkflowGraph[]; graph: WorkflowGraph; future: WorkflowGraph[] };

export function WorkflowEditor({ documents }: { documents: Record<AgentId, WorkflowDocument> }) {
  const [agent, setAgent] = useState<AgentId>("first-outreach");
  const [saved, setSaved] = useState(documents);

  return (
    <div className="space-y-4">
      <ReactFlowProvider key={agent}>
        <AgentEditor agent={agent} initial={saved[agent]} onAgent={setAgent}
          onSaved={(document) => setSaved((items) => ({ ...items, [agent]: document }))} />
      </ReactFlowProvider>
    </div>
  );
}

function AgentEditor({ agent, initial, onAgent, onSaved }: {
  agent: AgentId;
  initial: WorkflowDocument;
  onAgent: (agent: AgentId) => void;
  onSaved: (doc: WorkflowDocument) => void;
}) {
  const [document, setDocument] = useState(initial);
  const dialogs = useDialogs();
  const [history, setHistory] = useState<History>({ past: [], graph: initial.graph, future: [] });
  const [selection, setSelection] = useState<Selection>({ node: initial.graph.nodes.find((node) => node.kind === "system-prompt")?.id });
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [restoreVersion, setRestoreVersion] = useState("");
  const { graph, past, future } = history;
  const dirty = JSON.stringify(graph) !== JSON.stringify(document.graph);
  const activeAgent = AGENTS.find(({ id }) => id === agent)!;
  const node = graph.nodes.find(({ id }) => id === selection.node);
  const edge = graph.edges.some(({ id }) => id === selection.edge);
  const endpoint = `/api/settings/v2/workflows/${agent}`;

  useEffect(() => {
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent) { event.preventDefault(); }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function commit(change: (current: WorkflowGraph) => WorkflowGraph) {
    setHistory(({ graph: current, past, future }) => {
      const next = change(current);
      if (next === current) return { graph: current, past, future };
      return { past: [...past.slice(-49), current], graph: next, future: [] };
    });
  }

  function undo() {
    setHistory(({ past, graph, future }) => {
      const version = past.at(-1);
      return version ? { past: past.slice(0, -1), graph: version, future: [graph, ...future] } : { past, graph, future };
    });
  }

  function redo() {
    setHistory(({ past, graph, future }) => future.length
      ? { past: [...past, graph], graph: future[0], future: future.slice(1) }
      : { past, graph, future });
  }

  function add(kind: NodeKind, position?: WorkflowNode["position"]) {
    if (graph.nodes.length >= 60) { setError("This workflow already has 60 nodes."); return; }
    const id = crypto.randomUUID();
    const near = node?.position ?? (graph.nodes.at(-1)?.position ?? { x: -188, y: 0 });
    const item = workflowNode(kind, id, position ?? { x: near.x + 188, y: near.y });
    commit((current) => ({ ...current, nodes: [...current.nodes, item] }));
    setSelection({ node: id });
  }

  function connect(connection: Omit<WorkflowEdge, "id">) {
    if (graph.edges.length >= 180) { setError("This workflow already has 180 connections."); return; }
    const id = crypto.randomUUID();
    commit((current) => ({ ...current, edges: [...current.edges, { id, ...connection }] }));
  }

  function reconnect(id: string, connection: Omit<WorkflowEdge, "id">) {
    commit((current) => ({ ...current, edges: current.edges.map((edge) => edge.id === id ? { id, ...connection } : edge) }));
  }

  function move(id: string, position: WorkflowNode["position"]) {
    commit((current) => {
      const target = current.nodes.find((item) => item.id === id);
      if (!target || (target.position.x === position.x && target.position.y === position.y)) return current;
      return { ...current, nodes: current.nodes.map((item) => item.id === id ? { ...item, position } : item) };
    });
  }

  function update(changes: Partial<WorkflowNode>) {
    commit((current) => ({ ...current, nodes: current.nodes.map((item) => item.id === selection.node ? { ...item, ...changes } : item) }));
  }

  function remove() {
    commit((current) => ({
      ...current,
      nodes: current.nodes.filter(({ id }) => id !== selection.node),
      edges: current.edges.filter(({ id, source, target }) => id !== selection.edge && source !== selection.node && target !== selection.node),
    }));
    setSelection({});
  }

  async function save(status: WorkflowStatus) {
    const candidate = saveWorkflowSchema.safeParse({ graph, status, baseVersion: document.version });
    setNotice("");
    setError("");
    if (!candidate.success) { setError(candidate.error.issues[0].message); return; }
    setBusy(true);
    try {
      const response = await fetch(endpoint, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(candidate.data) });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(data?.error ?? "Could not save the workflow.");
      const saved: WorkflowDocument = data;
      setDocument(saved);
      setHistory((current) => ({ ...current, graph: saved.graph }));
      onSaved(saved);
      setNotice(status === "published" ? "Published configuration saved." : "Draft saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the workflow.");
    } finally {
      setBusy(false);
    }
  }

  async function restore(version: string) {
    if (!version) return;
    if (dirty && !(await dialogs.confirm({ title: "Replace your unsaved changes?", description: "The saved version replaces what you have not saved.", confirmLabel: "Replace", variant: "error" }))) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`${endpoint}?version=${encodeURIComponent(version)}`);
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(data?.error ?? "Could not load the saved version.");
      commit(() => data);
      setSelection({});
      setRestoreVersion("");
      setNotice(`Version ${version} loaded. Save it as a new draft to keep it.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the saved version.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <nav aria-label="Agent workflows" className="grid gap-2 sm:grid-cols-3">
        {AGENTS.map((item) => (
          <button key={item.id} type="button" aria-pressed={item.id === agent} disabled={busy}
            onClick={async () => {
              if (item.id === agent) return;
              if (dirty && !(await dialogs.confirm({ title: "Discard unsaved changes?", description: "Open another workflow and lose what you have not saved.", confirmLabel: "Discard and open", variant: "error" }))) return;
              onAgent(item.id);
            }}
            className={`rounded-xl border px-3 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-primary-base ${item.id === agent ? "border-primary-base bg-primary-alpha-10" : "border-stroke-soft-200 bg-bg-white-0 hover:bg-bg-weak-50"}`}>
            <span className="block text-label-sm text-text-strong-950">{item.name}</span>
            <span className="mt-1 block text-paragraph-xs text-text-sub-600">{item.description}</span>
          </button>
        ))}
      </nav>
      {expanded && <div className="fixed inset-0 z-[70] bg-overlay" aria-hidden />}
      <section aria-label={`${activeAgent.name} workflow editor`}
        className={`@container overflow-hidden rounded-xl border border-stroke-soft-200 bg-bg-white-0 ${expanded ? "fixed inset-2 z-[71] flex flex-col shadow-regular-md sm:inset-6" : ""}`}>
        <header className="flex flex-wrap items-center gap-2 border-b border-stroke-soft-200 px-3 py-3">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <RiGitBranchLine className="size-5 text-primary-base" aria-hidden />
            <input aria-label="Workflow name" value={graph.name} maxLength={120} disabled={busy}
              onChange={(event) => commit((current) => ({ ...current, name: event.target.value }))}
              className={`${inputClass} w-auto max-w-full sm:w-52`} />
            <span className={`rounded-full px-2 py-1 text-label-xs ${document.status === "published" && !dirty ? "bg-success-lighter text-success-dark" : "bg-bg-weak-50 text-text-sub-600"}`}>
              {document.status === "published" && !dirty ? "Published" : "Draft"} · {document.version ? `v${document.version}` : "starter"}
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <button type="button" className={buttonClass} aria-label={expanded ? "Exit expanded editor" : "Expand editor"} aria-pressed={expanded}
              onClick={() => setExpanded(!expanded)}>{expanded ? <RiFullscreenExitLine aria-hidden /> : <RiFullscreenLine aria-hidden />}</button>
            <button type="button" className={buttonClass} aria-label="Undo" disabled={busy || !past.length} onClick={undo}><RiArrowGoBackLine aria-hidden /></button>
            <button type="button" className={buttonClass} aria-label="Redo" disabled={busy || !future.length} onClick={redo}><RiArrowGoForwardLine aria-hidden /></button>
            <button type="button" className={buttonClass} disabled={busy || (document.status === "published" && !dirty)} onClick={() => void save("published")}>Publish</button>
            <button type="button" className={primaryClass} disabled={busy || (!dirty && document.version > 0)} onClick={() => void save("draft")}><RiSaveLine aria-hidden /> Save draft</button>
          </div>
        </header>
        <div className={`grid @min-[650px]:grid-cols-[112px_minmax(0,1fr)_205px] @min-[900px]:grid-cols-[145px_minmax(0,1fr)_260px] ${expanded ? "min-h-0 flex-1 overflow-auto" : ""}`}>
          <NodePalette add={add} disabled={busy} />
          <WorkflowCanvas graph={graph} selection={selection} onSelect={setSelection} onAdd={add}
            onConnect={connect} onReconnect={reconnect} onMove={move} disabled={busy} expanded={expanded} />
          <NodeInspector key={node?.id ?? "selection"} node={node} edge={edge} disabled={busy} expanded={expanded} update={update} remove={remove} />
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-stroke-soft-200 p-3">
          <div className="space-y-0.5 text-paragraph-xs text-text-sub-600" aria-live="polite">
            <p>{graph.nodes.length} nodes · {graph.edges.length} connections{document.publishedVersion ? ` · Published v${document.publishedVersion}` : ""}</p>
            {busy && <p>Working…</p>}
            {dirty && <p className="font-medium text-warning-dark">Unsaved changes</p>}
            {notice && <p>{notice}</p>}
            {error && <p role="alert" className="text-error-base">{error}</p>}
          </div>
          {document.history.length > 0 && (
            <div className="flex gap-2">
              <select aria-label="Saved versions" value={restoreVersion} disabled={busy} className={inputClass} onChange={(event) => setRestoreVersion(event.target.value)}>
                <option value="">Saved versions</option>
                {document.history.map(({ version, status }) => <option key={version} value={version}>v{version} · {status}</option>)}
              </select>
              <button type="button" className={buttonClass} disabled={busy || !restoreVersion} onClick={() => void restore(restoreVersion)}>Restore</button>
            </div>
          )}
        </footer>
      </section>
    </>
  );
}

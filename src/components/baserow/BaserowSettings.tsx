"use client";

import { useState } from "react";
import * as Button from "@/components/alignui/button";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { Callout } from "@/components/settings/SettingsKit";
import type { PublicConnection } from "@/lib/baserow/connections";
import type { ConnectAllResult, WorkspaceView } from "@/lib/baserow/structure.server";
import { ConnectionsSection } from "./ConnectionsSection";
import { SyncHealthSection } from "./SyncHealthSection";
import { baserowApi, host, useAction } from "./kit";
import { WorkspaceCard } from "./WorkspaceCard";

type State = { views: WorkspaceView[]; connections: PublicConnection[] };

/**
 * Settings → Integrations → Data sources → Baserow. Connections, then one
 * card per workspace purpose (Access, Leads & CRM, Campaigns & Analytics,
 * Social Media): which connection and database it uses, its structure
 * against the blueprint, Fix automatically, and the Kuma prompt.
 * Loading the page never calls Baserow; Check structure does.
 */
export function BaserowSettings({ initial }: { initial: State }) {
  const [state, setState] = useState(initial);
  const reload = async () => setState(await baserowApi<State>("structure"));
  const replace = async (next?: WorkspaceView) => {
    if (!next) return reload();
    // Keep the live result (it lists the customer's own fields) and refresh everything else.
    const fresh = await baserowApi<State>("structure");
    setState({ ...fresh, views: fresh.views.map((v) => (v.purpose === next.purpose ? { ...v, result: next.result, plan: next.plan } : v)) });
  };

  return (
    <div className="flex flex-col gap-6">
      <ConnectAll state={state} onDone={(r) => setState((s) => ({ ...s, views: r.views }))} onReload={reload} />
      <ConnectionsSection connections={state.connections} onChange={reload} />
      {state.views.map((view) => (
        <WorkspaceCard key={view.purpose} view={view} connections={state.connections} onChange={replace} />
      ))}
      <SyncHealthSection />
    </div>
  );
}

const SHORT: Record<WorkspaceView["purpose"], string> = { access: "Access", leads_crm: "Leads & CRM", campaigns: "Campaigns & Analytics", social: "Social Media" };
const STATUS_WORD: Record<string, string> = { ok: "OK", missing_fields: "missing fields", broken: "needs fixing", missing: "not found in Baserow" };

/**
 * One button: reuse Social Media's Baserow sign-in for every AgentSDR
 * workspace and check them all. Shown while Social Media has a Baserow
 * connection; the copy is a separate connection (named "Baserow Cloud").
 */
function ConnectAll({ state, onDone, onReload }: { state: State; onDone: (r: ConnectAllResult) => void; onReload: () => Promise<void> }) {
  const { busy, error, notice, run } = useAction();
  const social = state.connections.find((c) => c.storage === "social" && c.status !== "disconnected");
  if (!social) return null;
  const unassigned = state.views.filter((v) => v.purpose !== "social" && (!v.workspace || !v.connection || v.connection.status === "disconnected"));
  return (
    <Frame>
      <FrameHeader
        title="Connect every workspace"
        description={`Use Social Media's Baserow sign-in (${social.accountEmail ?? "token"} on ${host(social.origin)}) for Access, Leads & CRM and Campaigns & Analytics, then check each one's tables, fields and rows. Nothing in Baserow changes.`}
        actions={
          <Button.Root size="small" variant={unassigned.length ? "primary" : "neutral"} mode={unassigned.length ? "filled" : "stroke"} disabled={busy !== null}
            onClick={() => void run("all", () => baserowApi<ConnectAllResult>("structure/connect-all", { method: "POST" }), (r) => {
              onDone(r);
              void onReload();
              return `Connected with ${r.connection.name}. ` + r.workspaces.map((w) => `${SHORT[w.purpose]}: ${w.error ?? `${STATUS_WORD[w.status ?? ""] ?? w.status}, ${w.tables ?? 0} tables, ${w.rows ?? 0} rows`}`).join(" · ");
            })}>
            {busy === "all" ? "Connecting and checking…" : unassigned.length ? "Connect all workspaces" : "Check all workspaces"}
          </Button.Root>
        }
      />
      {(error || notice) && (
        <FramePanel>
          {error && <Callout tone="error">{error}</Callout>}
          {notice && <Callout tone="success">{notice}</Callout>}
        </FramePanel>
      )}
    </Frame>
  );
}

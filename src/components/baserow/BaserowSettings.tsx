"use client";

import { useState } from "react";
import type { PublicConnection } from "@/lib/baserow/connections";
import type { WorkspaceView } from "@/lib/baserow/structure.server";
import { ConnectionsSection } from "./ConnectionsSection";
import { baserowApi } from "./kit";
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
      <ConnectionsSection connections={state.connections} onChange={reload} />
      {state.views.map((view) => (
        <WorkspaceCard key={view.purpose} view={view} connections={state.connections} onChange={replace} />
      ))}
    </div>
  );
}

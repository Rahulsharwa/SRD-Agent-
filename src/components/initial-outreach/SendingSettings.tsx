"use client";

import { useState } from "react";
import { buttonClass, inputClass } from "@/components/v2/controls";
import { crmRequest } from "@/components/imported-leads/client";
import type { initialSendingSettings } from "@/lib/initial-outreach/settings";

type Settings = Awaited<ReturnType<typeof initialSendingSettings>>;
type Choice = Settings["mode"] | "inherit";

export function SendingSettings({ initial, initialCampaign }: { initial: Settings; initialCampaign: string }) {
  const [settings, setSettings] = useState(initial);
  const [target, setTarget] = useState(initialCampaign);
  const [mode, setMode] = useState<Choice>(initialCampaign ? initial.campaigns.find((item) => item.id === initialCampaign)?.override ?? "inherit" : initial.mode);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    setStatus("");
    try {
      const result = await crmRequest<Settings>("/api/settings/initial-outreach", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ campaignId: target || null, mode }),
      });
      setSettings(result);
      setStatus("Sending preference saved.");
    } catch (error) { setStatus(error instanceof Error ? error.message : "Could not save sending preference."); }
    finally { setBusy(false); }
  }
  return <form className="max-w-xl space-y-4 rounded-xl border border-stroke-soft-200 p-5" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <fieldset disabled={busy} className="space-y-4">
      <label className="block space-y-1">Applies to
        <select className={inputClass} value={target} onChange={(event) => {
          const id = event.target.value;
          setTarget(id);
          setMode(id ? settings.campaigns.find((item) => item.id === id)?.override ?? "inherit" : settings.mode);
          setStatus("");
        }}>
          <option value="">Workspace default</option>
          {settings.campaigns.map(({ id, name, status }) => <option key={id} value={id}>{name} · {status}</option>)}
        </select>
      </label>
      <label className="block space-y-1">Initial sending mode
        <select className={inputClass} value={mode} onChange={(event) => setMode(event.target.value as Choice)}>
          {target && <option value="inherit">Use workspace default</option>}
          <option value="manual">Manual approval</option>
          <option value="automatic">Automatic sending</option>
        </select>
      </label>
      <p className="text-paragraph-sm text-text-sub-600">Automatic generation and sending requires an active campaign and an eligible recipient.</p>
      <button className={buttonClass} type="submit">Save sending mode</button>
    </fieldset>
    {status && <p role="status" className="text-paragraph-sm">{status}</p>}
  </form>;
}

"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useDialogs } from "@/components/DialogProvider";
import { crmRequest } from "@/components/imported-leads/client";
import { buttonClass, inputClass } from "@/components/v2/controls";
import type { EmailitConnectionView } from "@/lib/outreach/emailit/connections";

type Config = { mailboxId: string | null; connections: EmailitConnectionView[]; fingerprint: string; approved: boolean; analytics: Record<string, number | null> };

export function CampaignConfiguration({ campaignId, updatedAt }: { campaignId: string; updatedAt?: string }) {
  const router = useRouter();
  const dialogs = useDialogs();
  const [config, setConfig] = useState<Config>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const uri = `/api/outreach/campaigns/${campaignId}/emailit`;
  useEffect(() => {
    const controller = new AbortController();
    void crmRequest<Config>(uri, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setConfig(data);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setNotice(error instanceof Error ? error.message : "Could not load campaign email configuration.");
    });
    return () => controller.abort();
  }, [uri, updatedAt]);

  async function read() { setConfig(await crmRequest<Config>(uri)); }
  async function act(payload?: object) {
    setBusy(true);
    setNotice("");
    try {
      if (payload) {
        await crmRequest(uri, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        router.refresh();
      }
      await read();
      if (payload) setNotice("Campaign configuration saved.");
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not load configuration."); }
    finally { setBusy(false); }
  }
  return <section className="my-4 space-y-3 rounded-xl border border-stroke-soft-200 p-4">
    <div className="flex flex-wrap items-center gap-2"><h2 className="mr-auto text-label-md">Campaign email configuration</h2>
      <Link href="/outreach/emailit" className={buttonClass}>Manage email connections</Link>
      <button type="button" className={buttonClass} disabled={busy} onClick={() => void act()}>{config ? "Refresh" : "Manage provider"}</button></div>
    {config && <div className="space-y-3">
      <label className="block max-w-sm space-y-1 text-label-sm">Email provider
        <select className={inputClass} value={config.mailboxId ?? ""} disabled={busy} onChange={(event) => void act({ action: "provider", mailboxId: event.target.value || null })}>
          <option value="">Google Workspace</option>
          {config.connections.map((connection) => <option value={connection.id} key={connection.id}>Emailit · {connection.name} · {connection.status}</option>)}
        </select>
      </label>
      {config.mailboxId && <>
        <div className="flex flex-wrap items-center gap-3"><span>{config.approved ? "Saved sequence approved" : "Sequence approval required"}</span>
          <button type="button" className={buttonClass} disabled={busy || config.approved} onClick={async () => {
            if (await dialogs.confirm({ title: "Approve the saved Emailit sequence?", description: "Review the campaign’s saved subject lines, message bodies and timing. Only recipients with recorded permission can receive it.", confirmLabel: "Approve sequence" })) {
              await act({ action: "approve", fingerprint: config.fingerprint });
            }
          }}>Approve sequence</button>
        </div>
        <p className="text-paragraph-sm">Record permission for each recipient from the Leads tab. Sequence edits require fresh approval.</p>
        <details className="space-y-2"><summary className="cursor-pointer text-label-sm">Emailit analytics</summary>
          <dl className="grid gap-2 sm:grid-cols-3 lg:grid-cols-4">
            {Object.entries(config.analytics).map(([label, value]) => <div key={label} className="rounded-lg bg-bg-weak-50 p-2">
              <dt className="text-paragraph-xs">{label}</dt><dd className="text-label-md">{value ?? "—"}</dd>
            </div>)}
          </dl>
        </details>
      </>}
    </div>}
    {notice && <p role="status" className="text-paragraph-sm">{notice}</p>}
  </section>;
}

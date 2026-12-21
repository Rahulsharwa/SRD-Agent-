"use client";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useDialogs } from "@/components/DialogProvider";
import { crmRequest } from "@/components/imported-leads/client";
import { buttonClass, inputClass } from "@/components/v2/controls";
import type { EmailitConnectionView } from "@/lib/outreach/emailit/connections";

type Config = { mailboxId: string | null; connections: EmailitConnectionView[]; fingerprint: string; approved: boolean; analytics: Record<string, number | null> };

export function CampaignConfiguration({ campaignId, updatedAt, children }: { campaignId: string; updatedAt?: string; children?: ReactNode }) {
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
  return <section className="mt-6 rounded-xl border border-stroke-soft-200 bg-bg-white-0 shadow-regular-xs">
    <div className="flex flex-wrap items-center gap-2 border-b border-stroke-soft-200 px-5 py-4">
      <div className="mr-auto"><h2 className="text-label-md text-text-strong-950">Sending setup</h2>
        <p className="mt-0.5 text-paragraph-xs text-text-sub-600">Which provider sends this campaign, and how meetings get booked.</p></div>
      <Link href="/outreach/emailit" className={buttonClass}>Email connections</Link>
      <button type="button" className={buttonClass} disabled={busy} onClick={() => void act()}>{config ? "Refresh" : "Load provider"}</button>
    </div>
    <div className="grid gap-5 px-5 py-4 lg:grid-cols-2">
      <div className="space-y-3">
        {!config && !notice && <p className="text-paragraph-sm text-text-soft-400" aria-busy="true">Loading provider…</p>}
        {config && <label className="block max-w-sm space-y-1"><span className="text-label-sm text-text-strong-950">Email provider</span>
          <select className={inputClass} value={config.mailboxId ?? ""} disabled={busy} onChange={(event) => void act({ action: "provider", mailboxId: event.target.value || null })}>
            <option value="">Google Workspace</option>
            {config.connections.map((connection) => <option value={connection.id} key={connection.id}>Emailit · {connection.name} · {connection.status}</option>)}
          </select>
        </label>}
        {config?.mailboxId && <>
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex items-center gap-2 text-label-sm text-text-strong-950">
              <span aria-hidden className={`size-2 rounded-full ${config.approved ? "bg-success-base" : "bg-warning-base"}`} />
              {config.approved ? "Saved sequence approved" : "Sequence needs approval"}
            </span>
            {!config.approved && <button type="button" className={buttonClass} disabled={busy} onClick={async () => {
              if (await dialogs.confirm({ title: "Approve the saved Emailit sequence?", description: "Review the campaign’s saved subject lines, message bodies and timing. Only recipients with recorded permission can receive it.", confirmLabel: "Approve sequence" })) {
                await act({ action: "approve", fingerprint: config.fingerprint });
              }
            }}>Approve sequence</button>}
          </div>
          <p className="text-paragraph-xs text-text-sub-600">Record permission for each recipient from the Leads tab. Editing the sequence needs a fresh approval.</p>
          <details><summary className="cursor-pointer py-1 text-label-sm text-text-sub-600">Emailit analytics</summary>
            <dl className="mt-2 grid gap-2 sm:grid-cols-3">
              {Object.entries(config.analytics).map(([label, value]) => <div key={label} className="rounded-lg bg-bg-weak-50 p-2">
                <dt className="text-paragraph-xs text-text-sub-600">{label}</dt><dd className="text-label-md text-text-strong-950 tabular-nums">{value ?? "—"}</dd>
              </div>)}
            </dl>
          </details>
        </>}
        {notice && <p role="status" className="text-paragraph-sm text-text-sub-600">{notice}</p>}
      </div>
      {children && <div className="border-t border-stroke-soft-200 pt-4 lg:border-l lg:border-t-0 lg:pl-5 lg:pt-0">{children}</div>}
    </div>
  </section>;
}

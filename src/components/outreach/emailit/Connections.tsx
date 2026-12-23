"use client";

import Link from "next/link";
import { useRef, useState, type ReactNode } from "react";
import { useDialogs } from "@/components/DialogProvider";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { crmRequest } from "@/components/imported-leads/client";
import type { EmailitConnectionView } from "@/lib/outreach/emailit/connections";
import { requiredEmailitWebhookEvents } from "@/lib/outreach/emailit/constants";

const blank = { name: "", workspaceId: "", senderName: "", senderEmail: "", inboundDomain: "", replyTo: "", webhookId: "", apiKey: "", signingSecret: "" };
const actions = [
  ["test", "Test connection"], ["sending", "Verify sending domain"], ["dns", "Verify inbound DNS"], ["incoming", "Test incoming email"],
  ["webhook", "Test webhook"], ["testEmail", "Send test email"], ["recover", "Recover incoming mail"], ["retry", "Retry failed events"],
] as const;

export function EmailitConnections({ initial }: { initial: EmailitConnectionView[] }) {
  const dialogs = useDialogs();
  const connectionName = useRef<HTMLInputElement>(null);
  const [connections, setConnections] = useState(initial);
  const [id, setId] = useState("");
  const [values, setValues] = useState(blank);
  const [testRecipient, setTestRecipient] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const selected = connections.find((item) => item.id === id);
  const endpoint = "/api/outreach/emailit";
  function select(row?: EmailitConnectionView) {
    setId(row?.id ?? "");
    setValues(row ? { ...row, apiKey: "", signingSecret: "" } : blank);
    setTestRecipient(row?.senderEmail ?? "");
  }
  async function execute(action: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (["testEmail", "disconnect"].includes(action) && !await dialogs.confirm({
        title: action === "testEmail" ? "Send a test email?" : "Disconnect Emailit?",
        description: action === "disconnect" ? "Campaigns using this connection will pause sending until it is reconnected." : `This sends one email from ${selected?.senderEmail ?? "the configured sender"} to ${testRecipient}.`,
      })) return;
      const result = await crmRequest<EmailitConnectionView & { queued?: number; processed?: number }>(endpoint, {
        method: action === "save" ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "save" ? { ...values, id: id || undefined } : { id, action, ...(action === "testEmail" ? { to: testRecipient } : {}) }),
      });
      if (result.name) {
        setConnections((list) => [...list.filter((row) => row.id !== result.id), result]);
        select(result);
      }
      setNotice(action === "incoming" ? "Incoming mail confirmed." : action === "webhook" ? "Signed webhook test completed." : action === "save"
        ? "Connection saved. Run the verification checks." : action === "testEmail" ? "Emailit accepted the test email."
        : action === "recover" ? `${result.queued} messages scheduled for reconciliation.` : action === "retry" ? `${result.processed} events retried.`
        : action === "dns" ? result.dnsVerified ? "Inbound MX record verified." : "Inbound MX record not verified. Check the host, target, and priority shown below."
        : action === "sending" ? result.sendingVerified ? "Sending domain verified." : "API key verified; the sending domain is not verified yet. Check its SPF, DKIM, and return-path DNS records in Emailit."
        : action === "test" ? result.apiVerified ? "Emailit API connection verified." : "Emailit API connection not verified."
        : "Emailit connection updated.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not complete the action."); }
    finally { setBusy(false); }
  }
  async function copyWebhookUrl(url: string | null) {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setNotice("Public webhook URL copied.");
    } catch {
      setError("Could not copy the webhook URL. Select and copy it manually.");
    }
  }
  type Key = Exclude<keyof typeof blank, "webhookId">;
  const field = (key: Key, label: string, hint?: string) => <label key={key} className="space-y-1">
    <span className="text-label-sm text-text-strong-950">{label}</span>
    <input ref={key === "name" ? connectionName : undefined} className={inputClass} type={key === "apiKey" || key === "signingSecret" ? "password" : key === "senderEmail" ? "email" : "text"}
      autoComplete="off" value={values[key]} onChange={(event) => setValues({ ...values, [key]: event.target.value })}
      placeholder={key === "apiKey" ? "Leave blank to use the saved key" : key === "signingSecret" && id ? "Leave blank to keep the saved secret" : undefined}
      required={["name", "senderEmail", "inboundDomain"].includes(key)} />
    {hint && <span className="block text-paragraph-xs text-text-sub-600">{hint}</span>}
  </label>;
  const group = (title: string, description: string, children: ReactNode) => <div className="grid gap-4 border-t border-stroke-soft-200 pt-5 first:border-t-0 first:pt-0 lg:grid-cols-[14rem_1fr]">
    <div><h3 className="text-label-sm text-text-strong-950">{title}</h3><p className="mt-1 text-paragraph-xs text-text-sub-600">{description}</p></div>
    <div className="grid gap-3 sm:grid-cols-2">{children}</div>
  </div>;
  const webhookUrl = selected?.webhookUrl ?? "";
  return <div className="space-y-6">
    <div className="grid gap-3 sm:grid-cols-2">
      <section className="flex flex-col gap-3 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4 shadow-regular-xs">
        <div><h2 className="text-label-md text-text-strong-950">Google Workspace</h2>
          <p className="mt-1 text-paragraph-sm text-text-sub-600">Send, receive and reply through the Gmail API.</p></div>
        <div className="mt-auto flex flex-wrap gap-2"><Link className={buttonClass} href="/settings/email-connection">Connect Google Workspace</Link>
          <Link className={buttonClass} href="/settings/email-accounts">Manage mailboxes</Link></div>
      </section>
      <section className="flex flex-col gap-3 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4 shadow-regular-xs">
        <div><h2 className="text-label-md text-text-strong-950">Emailit</h2>
          <p className="mt-1 text-paragraph-sm text-text-sub-600">Send, receive and reply through the Emailit API. {connections.length ? `${connections.length} ${connections.length === 1 ? "connection" : "connections"} saved.` : "Not connected yet."}</p></div>
        <div className="mt-auto"><button type="button" className={buttonClass} onClick={() => { select(); connectionName.current?.focus(); }} disabled={busy}>New Emailit connection</button></div>
      </section>
    </div>
    <form className="rounded-xl border border-stroke-soft-200 bg-bg-white-0 shadow-regular-xs" onSubmit={(event) => { event.preventDefault(); void execute("save"); }}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stroke-soft-200 px-5 py-4">
        <h2 className="text-label-md text-text-strong-950">{selected ? `Edit ${selected.name}` : "New Emailit connection"}</h2>
        {connections.length > 0 && <label className="flex items-center gap-2 text-label-sm text-text-sub-600">Connection
          <select className={inputClass} value={id} onChange={(event) => select(connections.find((row) => row.id === event.target.value))}>
            <option value="">New connection</option>{connections.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select>
        </label>}
      </div>
      <fieldset disabled={busy} className="space-y-5 p-5">
        {group("Sender", "Who the emails come from, and where replies land when the thread has no Reply-To.", <>
          {field("name", "Connection name")}
          {field("senderName", "Sender name")}
          {field("senderEmail", "Sender email")}
          {field("replyTo", "Fallback Reply-To (optional)")}
        </>)}
        {group("Emailit account", "Find these in Emailit under API keys and Webhooks.", <>
          {field("apiKey", "Full Access API key")}
          {field("workspaceId", "Workspace ID (optional)")}
          {field("signingSecret", "Webhook signing secret (optional)")}
        </>)}
        {group("Incoming mail", "Replies arrive here through an MX record on this subdomain.", <>
          {field("inboundDomain", "Inbound subdomain", "For example reply.yourdomain.com")}
        </>)}
        <details className="group border-t border-stroke-soft-200 pt-5">
          <summary className="cursor-pointer py-1 text-label-sm text-text-strong-950">Webhook (optional)</summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="space-y-1"><span className="text-label-sm text-text-strong-950">Endpoint URL</span>
              <input className={inputClass} value={webhookUrl || "Save the connection on a public HTTPS host to get one"} readOnly aria-readonly="true" />
            </label>
            <label className="space-y-1"><span className="text-label-sm text-text-strong-950">Webhook ID (optional)</span>
              <input className={inputClass} value={values.webhookId} onChange={(event) => setValues({ ...values, webhookId: event.target.value })} placeholder="Add later in Emailit" />
            </label>
            <div className="space-y-1 text-paragraph-xs text-text-sub-600 sm:col-span-2">
              <p>Sending works without a webhook. Once the app runs on a public HTTPS origin (BETTER_AUTH_URL), save this connection and copy the endpoint into Emailit with these events:</p>
              <p className="text-text-strong-950">{requiredEmailitWebhookEvents.join(" · ")}</p>
            </div>
          </div>
        </details>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3 border-t border-stroke-soft-200 px-5 py-4">
        <button type="submit" className={primaryClass} disabled={busy}>{busy ? "Saving…" : "Save connection"}</button>
        {notice && <p role="status" className="text-paragraph-sm text-text-sub-600">{notice}</p>}
        {error && <p role="alert" className="text-paragraph-sm text-error-base">{error}</p>}
      </div>
    </form>
    {selected && <section className="rounded-xl border border-stroke-soft-200 bg-bg-white-0 text-paragraph-sm shadow-regular-xs">
      <div className="border-b border-stroke-soft-200 px-5 py-4"><h2 className="text-label-md text-text-strong-950">Connection checks</h2>
        <p className="mt-1 text-paragraph-xs text-text-sub-600">Run these after saving. Each one checks a single part of the setup.</p></div>
      <dl className="grid gap-x-6 gap-y-3 px-5 py-4 sm:grid-cols-2 lg:grid-cols-4">
        {([["Connection", selected.status], ["API", selected.apiVerified ? "Verified" : "Pending"], ["Sending domain", `${selected.sendingDomain} · ${selected.sendingVerified ? "verified" : "pending"}`], ["Webhook", selected.webhookAt ? "Active" : "Not set up"]] as const)
          .map(([label, value]) => <div key={label}><dt className="text-label-xs text-text-soft-400">{label}</dt><dd className="mt-0.5 text-label-sm text-text-strong-950 first-letter:uppercase">{value}</dd></div>)}
      </dl>
      <div className="space-y-3 border-t border-stroke-soft-200 px-5 py-4 text-text-sub-600">
        <p><span className="text-label-sm text-text-strong-950">MX record</span> · {selected.inboundDomain} → inbound.emailitmail.com · priority 10 · TTL auto</p>
        <p>To test incoming mail, send an email to {selected.replyTo || `test@${selected.inboundDomain}`}, then run Test incoming email.</p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="block w-full max-w-sm space-y-1"><span className="text-label-sm text-text-strong-950">Test email recipient</span>
            <input className={inputClass} type="email" autoComplete="email" value={testRecipient} onChange={(event) => setTestRecipient(event.target.value)} required />
          </label>
          <button type="button" className={buttonClass} onClick={() => void copyWebhookUrl(selected.webhookUrl)} disabled={!selected.webhookUrl || busy}>Copy webhook URL</button>
        </div>
      </div>
      <div className="flex flex-wrap gap-2 border-t border-stroke-soft-200 px-5 py-4">
        {actions.map(([action, label]) => <button className={buttonClass} type="button" disabled={busy || selected.status === "disabled"} key={action} onClick={() => void execute(action)}>{label}</button>)}
        <button className={`${buttonClass} ml-auto`} type="button" disabled={busy} onClick={() => void execute(selected.status === "disabled" ? "reconnect" : "disconnect")}>
          {selected.status === "disabled" ? "Reconnect" : "Disconnect"}
        </button>
      </div>
    </section>}
  </div>;
}

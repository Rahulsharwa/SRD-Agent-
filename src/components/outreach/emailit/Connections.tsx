"use client";

import Link from "next/link";
import { useRef, useState } from "react";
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
  return <div className="space-y-4">
    <div className="grid gap-3 sm:grid-cols-2">
      <section className="space-y-2 rounded-xl border border-stroke-soft-200 p-4"><h2 className="text-label-md">Google Workspace</h2>
        <p className="text-paragraph-sm">Gmail API · Send, receive and reply</p><Link className={buttonClass} href="/settings/email-connection">Connect Google Workspace</Link>{" "}
        <Link className={buttonClass} href="/settings/email-accounts">Manage Gmail mailboxes</Link>
      </section>
      <section className="space-y-2 rounded-xl border border-stroke-soft-200 p-4"><h2 className="text-label-md">Emailit</h2>
        <p className="text-paragraph-sm">Email API · Send, receive and reply</p><button type="button" className={buttonClass} onClick={() => { select(); connectionName.current?.focus(); }} disabled={busy}>Connect Emailit</button>
      </section>
    </div>
    <form className="space-y-4 rounded-xl border border-stroke-soft-200 p-4" onSubmit={(event) => { event.preventDefault(); void execute("save"); }}>
      <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-label-sm">Connection
          <select className={inputClass} value={id} onChange={(event) => select(connections.find((row) => row.id === event.target.value))}>
            <option value="">New connection</option>{connections.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select>
        </label>
        {([
          ["name", "Connection name"], ["workspaceId", "Workspace ID (optional)"], ["senderName", "Sender name"], ["senderEmail", "Sender email"],
          ["inboundDomain", "Inbound subdomain"], ["replyTo", "Fallback Reply-To (optional)"],
          ["apiKey", "Full Access API key"], ["signingSecret", "Webhook signing secret (optional)"],
        ] as const).map(([key, label]) => <label key={key} className="space-y-1 text-label-sm">{label}
          <input ref={key === "name" ? connectionName : undefined} className={inputClass} type={key === "apiKey" || key === "signingSecret" ? "password" : "text"}
            autoComplete="off" value={values[key]} onChange={(event) => setValues({ ...values, [key]: event.target.value })}
            placeholder={key === "apiKey" ? "Leave blank to use the saved key" : key === "signingSecret" && id ? "Leave blank to keep the saved secret" : undefined}
            required={["name", "senderEmail", "inboundDomain"].includes(key)} />
        </label>)}
        <div className="grid gap-3 rounded-lg border border-stroke-soft-200 p-3 sm:col-span-2 sm:grid-cols-2">
          <label className="space-y-1 text-label-sm">Endpoint URL · AgentSDR backend webhook
            <input className={inputClass} value={id ? connections.find((row) => row.id === id)?.webhookUrl ?? "" : "Save connection and configure a public HTTPS host"} readOnly aria-readonly="true" />
          </label>
          <label className="space-y-1 text-label-sm">Webhook ID (optional)
            <input className={inputClass} value={values.webhookId} onChange={(event) => setValues({ ...values, webhookId: event.target.value })}
              placeholder="Add later in Emailit" />
          </label>
          <div className="space-y-2 text-paragraph-xs text-text-sub-600 sm:col-span-2">
            <p>Webhook setup is optional. Email sending can run without it. After hosting AgentSDR, set BETTER_AUTH_URL to its public HTTPS origin, save this connection, then copy the generated endpoint into Emailit.</p>
            <p className="text-label-sm">Required events (configure after creation)</p>
            <p>{requiredEmailitWebhookEvents.join(" · ")}</p>
          </div>
        </div>
      </fieldset>
      <button type="submit" className={primaryClass} disabled={busy}>Save connection</button>
    </form>
    {selected && <section className="space-y-4 rounded-xl border border-stroke-soft-200 p-4 text-paragraph-sm">
      <h2 className="text-label-md">Connection checks</h2>
      <p>Connection {selected.status} · API {selected.apiVerified ? "verified" : "pending"} · Outgoing {selected.sendingVerified ? "verified" : "pending"} · Webhook {selected.webhookAt ? "active" : "optional"}</p>
      <p>Sending domain · {selected.sendingDomain}</p>
      <div className="space-y-2 rounded-lg border border-stroke-soft-200 p-3">
        <p className="text-label-sm">Emailit webhook registration</p>
        <p className="break-all">Endpoint URL · {selected.webhookUrl || "Set BETTER_AUTH_URL to your public HTTPS host, then save this connection to generate the endpoint."}</p>
        <button type="button" className={buttonClass} onClick={() => void copyWebhookUrl(selected.webhookUrl)} disabled={!selected.webhookUrl || busy}>Copy endpoint URL</button>
        <p className="text-label-sm">Required events (configure after creation)</p>
        <p>{requiredEmailitWebhookEvents.join(" · ")}</p>
      </div>
      <p>MX · {selected.inboundDomain} · inbound.emailitmail.com · Priority 10 · TTL Auto</p>
      <p>Send a real inbound test to {selected.replyTo || `test@${selected.inboundDomain}`}, then run Test incoming email.</p>
      <label className="block max-w-md space-y-1 text-label-sm">Test email recipient
        <input className={inputClass} type="email" autoComplete="email" value={testRecipient} onChange={(event) => setTestRecipient(event.target.value)} required />
      </label>
      <div className="flex flex-wrap gap-2">
        {actions.map(([action, label]) => <button className={buttonClass} type="button" disabled={busy || selected.status === "disabled"} key={action} onClick={() => void execute(action)}>{label}</button>)}
        <button className={buttonClass} type="button" disabled={busy} onClick={() => void execute(selected.status === "disabled" ? "reconnect" : "disconnect")}>
          {selected.status === "disabled" ? "Reconnect" : "Disconnect"}
        </button>
      </div>
    </section>}
    {notice && <p role="status">{notice}</p>}{error && <p role="alert" className="text-error-base">{error}</p>}
  </div>;
}

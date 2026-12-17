"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useDialogs } from "@/components/DialogProvider";
import { crmRequest } from "@/components/imported-leads/client";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { renderEmailHtml, type EmailContent, type ProviderChoice } from "@/lib/initial-outreach/content";
import type { ComposerState, PublicInitialDraft } from "@/lib/initial-outreach/drafts";

const tabs = ["HTML Preview", "Plain Text", "Source HTML"] as const;
type Reply = { id: string; from: string; text: string; date: string | null };
type Suggestion = { step: number; angle: string; subject: string; bodyText: string };
type Result = { content?: EmailContent; followUps?: Suggestion[]; version?: PublicInitialDraft; replies?: Reply[]; approved?: boolean };
const senderId = (choice: ProviderChoice) => choice.mailboxId ?? "emailit";

export function Composer({ id, canSend }: { id: number; canSend: boolean }) {
  const dialogs = useDialogs();
  const [state, setState] = useState<ComposerState>();
  const [version, setVersion] = useState<PublicInitialDraft>();
  const [content, setContent] = useState<EmailContent>();
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [replies, setReplies] = useState<Reply[]>();
  const [sender, setSender] = useState("");
  const [format, setFormat] = useState<"text" | "html">("html");
  const [campaign, setCampaign] = useState("");
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<typeof tabs[number]>("HTML Preview");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const endpoint = `/api/imported-leads/${id}/initial-outreach`;

  function openVersion(record: PublicInitialDraft) {
    setVersion(record);
    setContent(record.content);
    setSender(senderId(record.choice));
    if (record.choice.provider === "gmail") setFormat(record.choice.format);
    setCampaign(record.campaignId ?? "");
    setEditing(false);
    setReplies(undefined);
  }

  useEffect(() => {
    const controller = new AbortController();
    crmRequest<ComposerState>(endpoint, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setState(data);
        if (data.versions[0]) openVersion(data.versions[0]);
        else if (data.senders.length === 1) setSender(data.senders[0].mailboxId ?? "emailit");
      })
      .catch((cause) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [endpoint]);

  if (!state) return <p className={error ? "text-error-base" : ""} role={error ? "alert" : "status"}>{error || "Loading composer…"}</p>;
  const chosen = state.senders.find((item) => (item.mailboxId ?? "emailit") === sender);
  const choice: ProviderChoice | undefined = chosen?.provider === "emailit" ? { provider: "emailit", format: "multipart", ...(chosen.mailboxId ? { mailboxId: chosen.mailboxId } : {}) }
    : chosen?.mailboxId ? { provider: "gmail", format, mailboxId: chosen.mailboxId } : undefined;
  const eligibleToSend = choice?.provider === "emailit"
    ? Boolean(campaign && state.eligibility.emailitInitial?.campaignId === campaign)
    : state.eligibility.eligible;
  const latest = state.versions[0];
  const viewIsLatest = latest?.id === version?.id;
  const hasAttempt = Boolean(latest && !["draft", "approved", "rejected"].includes(latest.status));
  const dirty = Boolean(content && (!version || JSON.stringify(content) !== JSON.stringify(version.content)
    || JSON.stringify(choice) !== JSON.stringify(version.choice) || campaign !== (version.campaignId ?? "")));
  const drafted = Boolean(version && viewIsLatest && !dirty);
  const selectedCampaign = state.settings.campaigns.find((item) => item.id === campaign);
  const automatic = selectedCampaign?.status === "active" && (selectedCampaign.override ?? state.settings.mode) === "automatic";
  const visible = version?.finalContent ?? content;

  async function action(name: string) {
    if (!state || busy) return;
    setBusy(name);
    setError("");
    setNotice("");
    try {
      if (name === "send" || name === "automatic" || name === "approveResearch") {
        const research = name === "approveResearch";
        const confirmed = await dialogs.confirm({
          title: research ? "Approve the current lead research?" : `Send to ${state.recipient}?`,
          description: research ? "Confirm you reviewed the lead’s research and sources." : name === "automatic"
            ? "This will generate and send one initial email using the active campaign’s automatic mode."
            : "This will send the approved version and append the unsubscribe link.",
          confirmLabel: research ? "Approve research" : "Send email", variant: research ? "primary" : "error",
        });
        if (!confirmed) return;
      }
      const payload = {
        action: name, tableRef: state.tableRef, digest: state.digest, draftId: version?.id,
        baseVersion: latest?.version ?? 0, content, choice, campaignId: campaign || null,
      };
      const result = await crmRequest<Result>(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      if (typeof result.approved === "boolean") setState({ ...state, approved: result.approved });
      if (result.content) { setContent(result.content); setSuggestions(result.followUps ?? []); setVersion(undefined); setEditing(false); setTab("HTML Preview"); }
      if (result.version) {
        const updated = result.version;
        setState({ ...state, versions: [updated, ...state.versions.filter((item) => item.id !== updated.id)].sort((a, b) => b.version - a.version) });
        openVersion(updated);
        setNotice(`Version ${updated.version} · ${updated.status}.`);
      }
      if (result.replies) setReplies(result.replies);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not complete the action.");
      if (name === "send" || name === "automatic") {
        const refreshed = await crmRequest<ComposerState>(endpoint).catch(() => undefined);
        if (refreshed) {
          setState(refreshed);
          if (refreshed.versions[0]) openVersion(refreshed.versions[0]);
        }
      }
    } finally { setBusy(""); }
  }

  async function copy() {
    if (!visible) return;
    const body = tab === "Plain Text" ? visible.Body_Text : visible.Body_HTML;
    try { await navigator.clipboard.writeText(body); setNotice("Copied."); }
    catch { setError("Clipboard access is unavailable."); }
  }

  return <section className="space-y-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-label-md">Initial Outreach Composer</h2>
      {canSend && <Link className={buttonClass} href="/settings/initial-outreach">Sending modes</Link>}
    </div>
    {!state.approved && <div className="flex flex-wrap items-center gap-2 text-paragraph-sm">
      <p>{state.researchAvailable ? "Review the lead research before generating an email." : "Run research before composing an initial email."}</p>
      {state.researchAvailable && <a href="#lead-research" className={buttonClass}>View research</a>}
      {state.researchAvailable && <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={() => void action("approveResearch")}>Approve research</button>}
    </div>}
    <fieldset disabled={Boolean(busy) || hasAttempt} className="grid gap-3 sm:grid-cols-3">
      <div><p className="text-label-sm">Recipient</p><p className="text-paragraph-sm break-all">{state.recipient || "No email address"}</p></div>
      <label className="space-y-1 text-label-sm">Sender and provider
        <select className={inputClass} value={sender} onChange={(event) => setSender(event.target.value)}>
          <option value="">Select sender</option>
          {state.senders.map((item) => <option key={item.mailboxId ?? "emailit"} value={item.mailboxId ?? "emailit"}>
            {item.provider === "gmail" ? "Gmail" : item.mailboxId ? "Emailit" : "Emailit settings"} · {item.email}
          </option>)}
        </select>
      </label>
      <label className="space-y-1 text-label-sm">Sending format
        <select className={inputClass} value={choice?.format ?? ""} disabled={chosen?.provider !== "gmail"} onChange={(event) => setFormat(event.target.value === "text" ? "text" : "html")}>
          {chosen?.provider === "emailit" ? <option value="multipart">HTML + plain text</option> : <>
            {!choice && <option value="">Choose sender</option>}<option value="html">HTML</option><option value="text">Plain Text</option>
          </>}
        </select>
      </label>
      <label className="space-y-1 text-label-sm">Campaign
        <select className={inputClass} value={campaign} onChange={(event) => setCampaign(event.target.value)}>
          <option value="">{choice?.provider === "emailit" ? "Select the consented campaign" : "Standalone manual email"}</option>
          {state.settings.campaigns.map((row) => <option key={row.id} value={row.id}>{row.name} · {row.status}</option>)}
        </select>
      </label>
    </fieldset>
    {canSend && !eligibleToSend && <p className="text-paragraph-sm text-text-sub-600">{choice?.provider === "emailit" && state.eligibility.emailitInitial ? "Select the active campaign where this recipient has recorded consent." : state.eligibility.reasons.join(" ") || "Emailit requires a pending enrollment with recorded consent in the selected active campaign."}</p>}
    {version && <div className="flex flex-wrap gap-3 text-paragraph-sm">
      <span>Version {version.version} · {version.status}</span><span>{version.sender} → {version.recipient}</span>
      <span>{version.choice.provider === "gmail" ? "Gmail" : "Emailit"} · {version.choice.format}</span>
      {version.providerId && <span>Provider email ID {version.providerId}</span>}
      {version.messageId && <span className="break-all">Message-ID {version.messageId}</span>}
      {version.providerStatus && <span>Provider status {version.providerStatus}</span>}
      {version.providerCreatedAt && <span>{new Date(version.providerCreatedAt).toLocaleString()}</span>}
      {version.providerId && !version.syncedAt && <span>Baserow history pending</span>}
    </div>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className={primaryClass} disabled={Boolean(busy) || !state.approved || state.eligibility.suppressed || hasAttempt} onClick={() => void action("generate")}>{content ? "Regenerate" : "Generate email"}</button>
      {canSend && automatic && <button type="button" className={buttonClass} disabled={Boolean(busy) || !state.approved || !choice || !eligibleToSend || hasAttempt} onClick={() => void action("automatic")}>Generate and send</button>}
      {content && !hasAttempt && <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={() => setEditing(!editing)}>{editing ? "Finish editing" : "Edit"}</button>}
      {content && !hasAttempt && <button type="button" className={buttonClass} disabled={Boolean(busy) || !dirty || !choice || !state.approved} onClick={() => void action("save")}>Save new version</button>}
      {drafted && version && version.status === "draft" && <button type="button" className={buttonClass} disabled={Boolean(busy) || !state.approved} onClick={() => void action("approve")}>Approve</button>}
      {drafted && version && ["approved", "draft"].includes(version.status) && <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={() => void action("reject")}>Reject</button>}
      {canSend && drafted && version && version.status === "approved" && <button type="button" className={primaryClass} disabled={Boolean(busy) || !eligibleToSend || !state.approved} onClick={() => void action("send")}>Send</button>}
      {canSend && version && (version.providerId || ["sending", "uncertain"].includes(version.status)) && <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={() => void action("refresh")}>Refresh delivery</button>}
      {canSend && version?.choice.provider === "gmail" && version.threadId && <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={() => void action("replies")}>Load Gmail replies</button>}
    </div>
    {state.versions.length > 0 && <label className="block max-w-xs space-y-1 text-label-sm">Version history
      <select className={inputClass} value={version?.id ?? ""} disabled={Boolean(busy)} onChange={(event) => {
        const row = state.versions.find((item) => item.id === event.target.value);
        if (row) openVersion(row);
      }}>
        {!version && <option value="">Unsaved version</option>}
        {state.versions.map((row) => <option key={row.id} value={row.id}>Version {row.version} · {row.status}</option>)}
      </select>
    </label>}
    {busy && <p role="status">Working…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="text-error-base">{error}</p>}
    {!visible && <p className="rounded-xl bg-bg-weak-50 p-4 text-paragraph-sm text-text-sub-600">The email subject and message preview appear here after generation.</p>}
    {visible && <div className="space-y-3 rounded-xl border border-stroke-soft-200 bg-bg-weak-50 p-4">
      {editing && content ? <fieldset disabled={Boolean(busy)} className="space-y-3">
        <label className="block space-y-1 text-label-sm">Subject
          <input className={inputClass} value={content.subject} maxLength={200} onChange={(event) => setContent({ ...content, subject: event.target.value })} />
        </label>
        <label className="block space-y-1 text-label-sm">Message
          <textarea rows={8} className={inputClass} maxLength={6000} value={content.Body_Text} onChange={(event) =>
            setContent({ ...content, Body_Text: event.target.value, Body_HTML: renderEmailHtml(event.target.value) })} />
        </label>
      </fieldset> : <p className="break-words font-medium">{visible.subject}</p>}
      <p className="text-paragraph-sm">{[visible.quality_score !== undefined ? `Draft quality ${visible.quality_score}/100` : "", visible.personalization_summary, visible.recommended_sales_angle].filter(Boolean).join(" · ")}</p>
      <div className="flex flex-wrap gap-2">
        {tabs.map((item) => <button type="button" key={item} className={item === tab ? primaryClass : buttonClass} aria-pressed={tab === item} onClick={() => setTab(item)}>{item}</button>)}
        <button type="button" className={buttonClass} onClick={() => void copy()}>Copy</button>
      </div>
      {tab === "HTML Preview" ? <iframe title="Email HTML preview" sandbox="" srcDoc={visible.Body_HTML} className="min-h-60 w-full rounded-lg border border-stroke-soft-200 bg-white" />
        : <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-stroke-soft-200 p-3 text-paragraph-sm">{tab === "Plain Text" ? visible.Body_Text : visible.Body_HTML}</pre>}
    </div>}
    {suggestions.length > 0 && <details className="rounded-xl border border-stroke-soft-200 p-4">
      <summary className="cursor-pointer text-label-sm">Suggested follow-ups ({suggestions.length}) · written with this email, not sent from here</summary>
      <ol className="mt-3 space-y-3">
        {suggestions.map((item) => <li key={item.step} className="space-y-1 border-t border-stroke-soft-200 pt-3 text-paragraph-sm">
          <p className="text-label-sm">Follow-up {item.step - 1} · {item.angle}</p>
          <p className="break-words font-medium">{item.subject}</p>
          <p className="whitespace-pre-wrap break-words text-text-sub-600">{item.bodyText}</p>
        </li>)}
      </ol>
    </details>}
    {replies && <div className="space-y-3"><h3 className="text-label-sm">Gmail replies</h3>
      {replies.length === 0 ? <p>No replies in the thread.</p> : replies.map((reply) => <article className="space-y-1 border-t border-stroke-soft-200 pt-2 text-paragraph-sm" key={reply.id}>
        <p>{reply.from} {reply.date && new Date(reply.date).toLocaleString()}</p><p className="whitespace-pre-wrap">{reply.text}</p>
      </article>)}
    </div>}
  </section>;
}

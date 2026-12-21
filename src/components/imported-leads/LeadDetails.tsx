"use client";

import { RiFileSearchLine, RiMailLine, RiListOrdered } from "@remixicon/react";
import { Composer } from "@/components/initial-outreach/Composer";
import { useRouter } from "next/navigation";
import { useDialogs } from "@/components/DialogProvider";
import { useEffect, useState } from "react";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { contactFields, reportFields, website, type ContactField, type Lead } from "@/lib/imported-leads/config";
import type { leadDetails } from "@/lib/imported-leads/operations";
import { crmApi, crmRequest, deleteImportedLeads, leadAction } from "./client";

type Details = Awaited<ReturnType<typeof leadDetails>>;
type PreviewEmail = { subject: string; bodyText: string; angle?: string };
type Preview = { initial: PreviewEmail; followUps: PreviewEmail[] };
type Action = "edit" | "verify" | "research" | "sequence";
function WorkflowHeading({ title, subtitle, Icon }: {
  title: string; subtitle: string; Icon: typeof RiMailLine;
}) {
  return <div className="flex items-start gap-3">
    <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-bg-weak-50 text-primary-base">
      <Icon aria-hidden="true" className="size-5" />
    </span>
    <div><h2 className="text-label-md">{title}</h2><p className="text-paragraph-sm text-text-sub-600">{subtitle}</p></div>
  </div>;
}

const panel = "space-y-3 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4 sm:p-5";

function sourceList(raw = ""): { id: number; label: string; url?: string; text: string }[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item.id === "number" && typeof item.label === "string" && typeof item.text === "string")
      .map(({ id, label, url, text }) => ({ id, label, url: typeof url === "string" ? website(url) : "", text }));
  } catch { return []; }
}

function FieldValue({ label, value }: { label: string; value?: string }) {
  const url = label.endsWith("URL") || label.endsWith("Website") ? website(value) : "";
  return <div className="space-y-1">
    <dt className="text-label-xs text-text-sub-600">{label}</dt>
    <dd className="whitespace-pre-wrap break-words text-paragraph-sm">{url
      ? <a href={url} target="_blank" rel="noreferrer" className="text-primary-base underline">{value}</a>
      : value || "—"}</dd>
  </div>;
}

function History({ title, entries }: { title: string; entries: { id: string; label: string; status?: string; date: Date | string | null; body?: string | null }[] }) {
  return <section className={panel}>
    <h3 className="text-label-md">{title}</h3>
    {entries.length ? <ul className="divide-y divide-stroke-soft-200">{entries.map(({ id, label, status, date, body }) =>
      <li key={id} className="space-y-1 py-2 text-paragraph-sm">
        <p className="font-medium">{label}</p>
        <p className="text-paragraph-xs text-text-sub-600">{[status, date ? new Date(date).toLocaleString() : ""].filter(Boolean).join(" · ")}</p>
        {body && <p className="whitespace-pre-wrap break-words">{body}</p>}
      </li>)}</ul> : <p className="text-paragraph-sm text-text-sub-600">No activity recorded.</p>}
  </section>;
}

export function LeadDetails({ id, canEdit, canResearch }: { id: number; canEdit: boolean; canResearch: boolean }) {
  const router = useRouter();
  const dialogs = useDialogs();
  const [data, setData] = useState<Details>();
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string>("");
  const [edits, setEdits] = useState<Partial<Record<ContactField, string>>>();
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerRevision, setComposerRevision] = useState(0);
  const [preview, setPreview] = useState<Preview>();
  const [messageIndex, setMessageIndex] = useState(0);
  const [actionResult, setActionResult] = useState<Action>();

  async function load() {
    setData(await crmRequest<Details>(`${crmApi}/${id}`));
  }

  useEffect(() => {
    const controller = new AbortController();
    crmRequest<Details>(`${crmApi}/${id}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setData(result); })
      .catch((cause) => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [id]);

  async function act(action: Action) {
    setBusy(action);
    setError("");
    setNote("");
    setActionResult(action);
    try {
      const result = await leadAction<Lead | { lead: Lead } | Preview>(id, { action, ...(action === "edit" ? { fields: edits } : {}) });
      if ("initial" in result) {
        setPreview(result);
        setMessageIndex(0);
        setNote("Preview ready.");
      } else {
        setEdits(undefined);
        if (action === "edit" || action === "research") setPreview(undefined);
        await load();
        setComposerRevision((previous) => previous + 1);
        const fields = ("lead" in result ? result.lead : result).fields;
        setNote(action === "edit" ? "Contact saved." : action === "verify" ? `Verification · ${fields["Email Verification"]}` : `Research · ${fields["Research Status"]}`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Operation failed.");
      if (action === "research" || action === "verify") await load().catch(() => {});
    } finally { setBusy(""); }
  }

  async function removeLead() {
    if (!data || busy) return;
    const confirmed = await dialogs.confirm({
      title: `Delete ${data.lead.fields.Name || "this imported lead"}?`,
      description: "This removes the contact and its research from the connected Baserow CRM table.",
      confirmLabel: "Delete lead", variant: "error",
    });
    if (!confirmed) return;
    setActionResult(undefined);
    setBusy("delete");
    setError("");
    try {
      await deleteImportedLeads([id], data.tableRef);
      router.replace("/imported-leads");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the lead.");
      setBusy("");
    }
  }

  if (!data) return error ? <p className="text-error-base" role="alert">{error}</p> : <p role="status">Loading lead…</p>;
  const { lead, activity, eligibility } = data;
  const fields = lead.fields;
  const hasResearch = Boolean(fields["Research Summary"]?.trim());
  const working = Boolean(busy || edits);
  const messages = preview ? [preview.initial, ...preview.followUps] : [];
  const message = messages[messageIndex];
  function feedback() {
    if (!busy && !note && !error) return null;
    return <div aria-live="polite" className="text-paragraph-sm">
      {busy && <p role="status">Working…</p>}{note && <p>{note}</p>}
      {error && <p role="alert" className="rounded-lg border border-error-base/20 p-3 text-error-base">{error}</p>}
    </div>;
  }
  const sources = sourceList(fields["Research Sources"]);
  return <div className="space-y-4">
    <section className={panel}>
      <div>
        <h2 className="text-title-h5">{fields.Name || `Lead #${id}`}</h2>
        <p className="text-paragraph-sm text-text-sub-600">{[fields.Position, fields.Company, fields.Location].filter(Boolean).join(" · ")}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {canEdit && <button className={buttonClass} disabled={Boolean(busy)} onClick={() => setEdits(edits ? undefined : Object.fromEntries(contactFields.map((name) => [name, fields[name] ?? ""])))}>{edits ? "Cancel edit" : "Edit contact"}</button>}
        {canEdit && <button className={buttonClass} disabled={Boolean(busy) || !fields.Email || Boolean(edits)} onClick={() => void act("verify")}>Verify email</button>}
        {canEdit && <button type="button" className={`${buttonClass} text-error-base`} disabled={Boolean(busy) || Boolean(edits)} onClick={() => void removeLead()}>Delete lead</button>}
      </div>
      {actionResult !== "research" && actionResult !== "sequence" && feedback()}
      {edits ? <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void act("edit"); }}>
        <fieldset disabled={Boolean(busy)} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            {contactFields.map((field) => <label className="space-y-1 text-label-sm" key={field}>{field}
              <input className={inputClass} value={edits[field] ?? ""} maxLength={500} onChange={(event) => setEdits({ ...edits, [field]: event.target.value })} />
            </label>)}
          </div>
          <button className={primaryClass} type="submit">Save contact</button>
        </fieldset>
      </form> : <dl className="grid gap-3 sm:grid-cols-3">{contactFields.map((field) => <FieldValue key={field} label={field} value={fields[field]} />)}</dl>}
    </section>
    <section className={panel}>
      <h2 className="text-label-md">Outreach eligibility</h2>
      <p className="text-paragraph-sm">{eligibility.eligible ? "Required contact checks passed." : "Outreach blocked."}</p>
      {!!eligibility.reasons.length && <ul className="list-inside list-disc text-paragraph-sm">{eligibility.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
      <dl className="grid gap-3 sm:grid-cols-3">
        {(["Email Verification", "Verified At", "Verification Notes", "Campaign Status", "Reply Status", "Contact Suppression"] as const).map((field) =>
          <FieldValue key={field} label={field} value={field === "Campaign Status" && eligibility.alreadyEnrolled ? "Enrolled" : fields[field]} />)}
      </dl>
    </section>
    <section id="lead-research" className={`${panel} scroll-mt-4`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <WorkflowHeading Icon={RiFileSearchLine} title="Lead research" subtitle="Qualification, sales opportunities, and supporting evidence." />
        {canResearch && <button type="button" className={primaryClass} disabled={working} onClick={() => void act("research")}>
          {busy === "research" ? "Researching…" : fields["Researched At"] ? "Refresh research" : "Research Lead"}
        </button>}
      </div>
      {actionResult === "research" && feedback()}
      {hasResearch ? <>
        <div className="rounded-xl bg-bg-weak-50 p-4"><dl><FieldValue label="Research Summary" value={fields["Research Summary"]} /></dl></div>
        <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {(["ICP Fit", "Lead Temperature", "Buying Intent", "Research Confidence"] as const).map((field) =>
            <FieldValue key={field} label={field} value={fields[field]} />)}
        </dl>
        <details className="rounded-xl border border-stroke-soft-200 p-4">
          <summary className="cursor-pointer py-1 text-label-sm">Full research report</summary>
          <dl className="mt-4 grid gap-4 sm:grid-cols-2">
            {reportFields.filter((field) => !["Research Summary", "Research Sources", "ICP Fit", "Lead Temperature", "Buying Intent", "Research Confidence"].includes(field) && fields[field]).map((field) =>
              <FieldValue key={field} label={field} value={fields[field]} />)}
          </dl>
        </details>
      </> : <p className="rounded-xl bg-bg-weak-50 p-4 text-paragraph-sm text-text-sub-600">Run research to see this lead’s summary and qualification.</p>}
      {sources.length > 0 && <div className="space-y-2">
        <h3 className="text-label-md">Supporting sources</h3>
        <ol className="space-y-2 text-paragraph-sm">{sources.map(({ id, label, url, text }) => <li key={id}>
          <details><summary className="cursor-pointer">[{id}] {label}</summary>
            {url && <a href={url} target="_blank" rel="noreferrer" className="break-all text-primary-base underline">{url}</a>}
            <p className="whitespace-pre-wrap break-words">{text}</p>
          </details>
        </li>)}</ol>
      </div>}
    </section>
    {canResearch && <>
      <section className={panel}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <WorkflowHeading Icon={RiMailLine} title="First email" subtitle="Review and approve research, then draft and preview the first message." />
          <button type="button" className={buttonClass} aria-expanded={composerOpen} aria-controls="lead-email-composer"
            disabled={working} onClick={() => setComposerOpen((open) => !open)}>
            {composerOpen ? "Close composer" : "Open email composer"}
          </button>
        </div>
        <div id="lead-email-composer">
          {composerOpen && <Composer key={`${id}:${composerRevision}`} id={id} canSend={canEdit} />}
        </div>
      </section>
      <section className={panel}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <WorkflowHeading Icon={RiListOrdered} title="Sequence preview" subtitle="The five emails the Sequence writer writes for this person (Corporate, starting today). A preview only: nothing is sent." />
          <button type="button" className={buttonClass} disabled={working || !hasResearch || eligibility.suppressed} onClick={() => void act("sequence")}>
            {busy === "sequence" ? "Generating sequence…" : preview ? "Regenerate sequence" : "Generate Full Sequence Preview"}
          </button>
        </div>
        {actionResult === "sequence" && feedback()}
        {message ? <div className="grid overflow-hidden rounded-xl border border-stroke-soft-200 md:grid-cols-[13rem_minmax(0,1fr)]">
          <div aria-label="Sequence messages" className="flex flex-wrap gap-1 bg-bg-weak-50 p-2 md:flex-col">
            {messages.map(({ subject, angle }, index) => <button type="button" key={index} aria-pressed={messageIndex === index}
              className={`min-w-0 rounded-lg px-3 py-2 text-left text-label-sm ${messageIndex === index ? "bg-bg-white-0 text-primary-base shadow-regular-xs" : "text-text-sub-600 hover:bg-bg-white-0"}`}
              onClick={() => setMessageIndex(index)}>
              {index ? `Follow-up ${index}` : "First email"}{angle ? ` · ${angle}` : ""}<span className="block truncate text-paragraph-xs text-text-sub-600">{subject}</span>
            </button>)}
          </div>
          <article className="min-w-0 p-4 sm:p-6">
            <h3 className="break-words border-b border-stroke-soft-200 pb-3 text-label-md">{message.subject}</h3>
            <p className="mt-4 whitespace-pre-wrap break-words text-paragraph-sm leading-relaxed">{message.bodyText}</p>
          </article>
        </div> : <p className="rounded-xl bg-bg-weak-50 p-4 text-paragraph-sm text-text-sub-600">
          {eligibility.suppressed ? "This contact is suppressed." : hasResearch ? "Generate a preview to review each message here." : "Run lead research to unlock the sequence preview."}
        </p>}
      </section>
    </>}
    <div className="grid gap-4 lg:grid-cols-2">
      <History title="Email history" entries={[
        ...activity.emails.map((item) => ({ ...item, label: item.subject ?? "Outreach email" })),
        ...activity.messages.filter((item) => item.direction === "outbound" && item.channel === "email").map((item) => ({ ...item, label: item.subject ?? "CRM email" })),
      ]} />
      <History title="Sequence history" entries={[
        ...activity.campaigns.map((item) => ({ ...item, label: `${item.name} · Step ${item.step}` })),
        ...activity.sequences.map((item) => ({ ...item, label: `CRM sequence · Step ${item.step}` })),
      ]} />
      <History title="Reply history" entries={activity.messages.filter((item) => item.direction === "inbound").map((item) => ({ ...item, label: item.subject ?? `${item.channel} reply` }))} />
      <History title="Meeting history" entries={activity.meetings.map((item) => ({ ...item, label: item.outcome ?? "Meeting" }))} />
    </div>
  </div>;
}

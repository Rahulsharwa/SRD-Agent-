"use client";

import { useEffect, useState } from "react";
import { buttonClass, inputClass } from "@/components/v2/controls";
import type { Slot } from "@/lib/scheduling/schema";
import { schedulingRequest } from "./client";
import { useDialogs } from "@/components/DialogProvider";

type Proposal = { id: string; status: string; slots: Slot[]; timezone: string; provider: string; lastError: string | null; crmSync: string | null };

function localDate(time: number) {
  const date = new Date(time);
  return new Date(time - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function MeetingActions({ recordId, enrollmentId }: { recordId: string; enrollmentId?: string }) {
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [provider, setProvider] = useState<string | null>(null);
  const [start, setStart] = useState(() => localDate(Date.now() + 86400000));
  const dialogs = useDialogs();
  const [end, setEnd] = useState(() => localDate(Date.now() + 3 * 86400000));
  const [slot, setSlot] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [confirmationUrl, setConfirmationUrl] = useState<string | null>(null);
  const [cancelUrl, setCancelUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const query = `?record=${encodeURIComponent(recordId)}`;
  useEffect(() => {
    let current = true;
    void schedulingRequest<{ proposal: Proposal | null; provider: string | null; confirmationUrl: string | null }>(query).then((result) => {
      if (current) { setProposal(result.proposal); setProvider(result.provider); setConfirmationUrl(result.confirmationUrl); }
    }).catch((cause: Error) => { if (current) setError(cause.message); });
    return () => { current = false; };
  }, [query]);

  async function run(payload: Record<string, unknown>) {
    setError(""); setNotice(""); setBusy(true);
    try {
      const data = await schedulingRequest<{ proposal?: Proposal; bookingUrl?: string; cancelUrl?: string }>("", "POST", payload);
      if (data.bookingUrl) setLink(data.bookingUrl);
      if (data.cancelUrl) setCancelUrl(data.cancelUrl);
      setNotice(payload.action === "propose" && !data.proposal ? "No slots found in this window." : "Scheduling status updated.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Scheduling request failed."); }
    finally {
      const result = await schedulingRequest<{ proposal: Proposal | null; confirmationUrl: string | null }>(query).catch(() => null);
      if (result) { setProposal(result.proposal); setConfirmationUrl(result.confirmationUrl); }
      setBusy(false);
    }
  }

  function propose(useLink: boolean) {
    if (!start || !end) { setError("Choose an availability window."); return; }
    void run({ action: "propose", recordId, enrollmentId: enrollmentId || undefined, start: new Date(start).toISOString(),
      end: new Date(end).toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, link: useLink });
  }

  return <section className="space-y-3 rounded-xl border border-stroke-soft-200 p-4">
    <h2 className="text-label-md">Schedule from the conversation</h2>
    {proposal ? <p>Booking status: {proposal.status} · {proposal.provider}</p> : <p>Scheduling provider: {provider ?? "None connected"}</p>}
    {(!proposal || proposal.status === "link") && <div className="flex flex-wrap items-end gap-2">
      <label>Window starts<input type="datetime-local" className={inputClass} value={start} onChange={(e) => setStart(e.target.value)} /></label>
      <label>Window ends<input type="datetime-local" className={inputClass} value={end} onChange={(e) => setEnd(e.target.value)} /></label>
      {!proposal && <button className={buttonClass} disabled={!provider || busy} onClick={() => propose(false)}>Find and save slots</button>}
      {provider === "calendly" && <button className={buttonClass} disabled={busy} onClick={() => propose(true)}>Get Calendly booking link</button>}
    </div>}
    {link && <a className={buttonClass} href={link} target="_blank" rel="noreferrer">Open Calendly booking link</a>}
    {proposal?.status === "proposed" && <div className="space-y-2">
      {confirmationUrl && <label className="block">Prospect confirmation link<input className={inputClass} readOnly value={confirmationUrl} onFocus={(event) => event.target.select()} /></label>}
      <p>Share the available slots in the conversation. Select the exact time the prospect accepted.</p>
      <select aria-label="Proposed time" className={inputClass} value={slot} onChange={(e) => { setSlot(e.target.value); setConfirmed(false); }}>
        <option value="">Select accepted slot</option>
        {proposal.slots.map((item) => <option key={item.start} value={item.start}>{new Date(item.start).toLocaleString(undefined, { timeZone: proposal.timezone })} · {proposal.timezone}</option>)}
      </select>
      <label className="block"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> The prospect confirmed this time.</label>
      <button className={buttonClass} disabled={busy || !slot || !confirmed} onClick={() => void run({ action: "confirm", id: proposal.id, start: slot, prospectConfirmed: true })}>Book and send invitation</button>
      <button className={buttonClass} disabled={busy} onClick={() => void run({ action: "cancel", id: proposal.id })}>Close proposal</button>
    </div>}
    {proposal && ["uncertain", "submitting", "booked"].includes(proposal.status) && <button className={buttonClass} disabled={busy}
      onClick={() => void run({ action: "reconcile", id: proposal.id })}>Refresh booking from provider</button>}
    {proposal?.status === "booked" && <button className={buttonClass} disabled={busy} onClick={async () => {
      if (await dialogs.confirm({ title: "Cancel this meeting?", description: "AgentSDR asks the booking provider to cancel it.", confirmLabel: "Cancel meeting", cancelLabel: "Keep it", variant: "error" })) void run({ action: "cancel", id: proposal.id });
    }}>Cancel meeting</button>}
    {cancelUrl && <a className={buttonClass} href={cancelUrl} target="_blank" rel="noreferrer">Confirm cancellation in Calendly</a>}
    {proposal?.crmSync && <p>{proposal.crmSync === "synced" ? "Meeting synced to Baserow." : proposal.crmSync}</p>}
    {notice && <p role="status">{notice}</p>}{(error || proposal?.lastError) && <p role="alert">{error || proposal?.lastError}</p>}
  </section>;
}

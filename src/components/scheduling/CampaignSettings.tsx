"use client";

import { useState } from "react";
import { buttonClass, inputClass } from "@/components/v2/controls";
import type { CampaignScheduling } from "@/lib/scheduling/policy";
import { schedulingRequest } from "./client";

export function CampaignSchedulingSettings({ campaignId, initial }: { campaignId: string; initial: CampaignScheduling | null }) {
  const [eventType, setEventType] = useState(initial?.calendly?.uri ?? "");
  const [bookingMode, setBookingMode] = useState(initial?.bookingMode ?? "");
  const [conferencing, setConferencing] = useState(initial?.conferencing ?? "");
  const [choices, setChoices] = useState(initial?.calendly ? [initial.calendly] : []);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  async function run(work: () => Promise<void>) {
    setBusy(true); setNotice("");
    try { await work(); }
    catch (error) { setNotice(error instanceof Error ? error.message : "Scheduling settings could not be saved."); }
    finally { setBusy(false); }
  }
  return <details className="mt-2">
    <summary className="cursor-pointer">Campaign booking options</summary>
    <form className="my-2 flex flex-wrap items-end gap-2" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        await schedulingRequest("", "POST", { action: "campaign", campaignId, eventType,
          bookingMode: bookingMode || undefined, conferencing: conferencing || undefined });
        setNotice("Campaign booking options saved.");
      });
    }}>
      <label>Meeting type<select className={inputClass} value={eventType} onChange={(e) => setEventType(e.target.value)}>
        <option value="">Workspace default</option>
        {choices.map((type) => <option key={type.uri} value={type.uri}>{type.name}</option>)}
      </select></label>
      <label>Booking mode<select className={inputClass} value={bookingMode} onChange={(e) => setBookingMode(e.target.value as typeof bookingMode)}>
        <option value="">Workspace default</option><option value="manual">Manual</option><option value="automatic">Prospect confirmation</option><option value="link">Calendly link</option>
      </select></label>
      <label>Conferencing<select className={inputClass} value={conferencing} onChange={(e) => setConferencing(e.target.value as typeof conferencing)}>
        <option value="">Workspace default</option><option value="provider">Provider default</option><option value="zoom">Zoom</option><option value="meet">Google Meet</option><option value="teams">Teams</option>
      </select></label>
      <button className={buttonClass} disabled={busy}>Save options</button>
      <button type="button" className={buttonClass} disabled={busy} onClick={() => void run(async () => {
        const data = await schedulingRequest<{ eventTypes: { uri: string; name: string; duration: number; scheduling_url: string }[] }>("?eventTypes");
        setChoices(data.eventTypes.map((item) => ({ ...item, bookingUrl: item.scheduling_url })));
      })}>Load Calendly event types</button>
    </form>
    {notice && <p role="status">{notice}</p>}
  </details>;
}

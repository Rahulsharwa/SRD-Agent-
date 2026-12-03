"use client";

import { useState, type FormEvent } from "react";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { operatingModes } from "@/lib/scheduling/policy";
import type { schedulingSettings, settingsInput } from "@/lib/scheduling/settings";
import type { z } from "zod";
import { schedulingRequest } from "./client";

type Data = Omit<Awaited<ReturnType<typeof schedulingSettings>>, "credentials">;
type Input = z.input<typeof settingsInput>;
type EventType = { uri: string; name: string; duration: number; locations?: { kind: string }[] };

export function SchedulingSettings({ initial }: { initial: Data }) {
  const [data, setData] = useState(initial);
  const [form, setForm] = useState<Input>({ ...initial.config, token: "", calendlyAction: "keep" });
  const [types, setTypes] = useState<EventType[]>([]);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function run(work: () => Promise<void>) {
    setBusy(true); setError(""); setStatus("");
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed."); }
    finally { setBusy(false); }
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const result = await schedulingRequest<Data>("", "PUT", { ...form, calendlyAction: form.token ? "connect" : form.calendlyAction });
      setData(result); setForm({ ...result.config, token: "", calendlyAction: "keep" });
      setStatus("Scheduling settings saved.");
    });
  }
  return <div className="max-w-3xl space-y-4">
    <section className="space-y-1 rounded-xl border border-stroke-soft-200 p-4">
      <p className="text-label-md">Active Scheduling Provider: {data.provider === "calendly" ? "Calendly" : data.provider === "google" ? "Google Calendar" : "None"}</p>
      {data.provider === "calendly" && <p>Google Calendar: Inactive — Calendly Priority</p>}
      <p>Calendly {data.config.calendlyConnected ? "connected" : "disconnected"} · {data.config.eventName ?? "No event type selected"}</p>
      {data.config.webhookUri && <p>Signed Calendly webhook registered</p>}
      {data.config.verifiedAt && <p>Last verified {new Date(data.config.verifiedAt).toLocaleString()}</p>}
    </section>
    <form onSubmit={save} className="space-y-4">
      <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
        <label>Workspace preset<select className={inputClass} value={form.mode} onChange={(e) => {
          const mode = e.target.value as Input["mode"];
          setForm({ ...form, mode, ...operatingModes[mode] });
        }}>
          <option value="independent">Google-independent</option><option value="workspace">Google Workspace</option><option value="hybrid">Hybrid</option>
        </select></label>
        <label>Calendly connection<select className={inputClass} value={form.calendlyAction} onChange={(e) => setForm({ ...form, calendlyAction: e.target.value as Input["calendlyAction"] })}>
          <option value="keep">Keep current connection</option><option value="connect">Connect or reverify</option><option value="disconnect">Disconnect for new meetings</option>
        </select></label>
        <label>Calendly personal access token<input className={inputClass} type="password" autoComplete="off" value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} /></label>
        <label>Calendly event type<select className={inputClass} value={form.eventType} onChange={(e) => setForm({ ...form, eventType: e.target.value })}>
          <option value="">First active event type on connection</option>
          {form.eventType && !types.some((item) => item.uri === form.eventType) && <option value={form.eventType}>{data.config.eventName}</option>}
          {types.map((item) => <option key={item.uri} value={item.uri}>{item.name} · {item.duration} min</option>)}
        </select></label>
        <label>Authorized Google Calendar host<input className={inputClass} type="email" value={form.googleHost} onChange={(e) => setForm({ ...form, googleHost: e.target.value })} /></label>
        <label>Google meeting duration (minutes)<input className={inputClass} type="number" min={10} max={120} value={form.duration} onChange={(e) => setForm({ ...form, duration: e.target.valueAsNumber })} /></label>
        <label>Booking mode<select className={inputClass} value={form.bookingMode} onChange={(e) => setForm({ ...form, bookingMode: e.target.value as Input["bookingMode"] })}>
          <option value="manual">Confirm a proposed slot</option><option value="automatic">Book when the prospect confirms on a secure link</option><option value="link">Calendly booking link</option>
        </select></label>
        <label>Conferencing<select className={inputClass} value={form.conferencing} onChange={(e) => setForm({ ...form, conferencing: e.target.value as Input["conferencing"] })}>
          <option value="provider">Provider default</option><option value="zoom">Zoom</option><option value="meet">Google Meet</option><option value="teams">Microsoft Teams</option>
        </select></label>
        <label>Outbound email preference<select className={inputClass} value={form.outbound} onChange={(e) => setForm({ ...form, outbound: e.target.value as Input["outbound"] })}>
          <option value="emailit">Emailit</option><option value="gmail">Gmail</option>
        </select></label>
        <label>Inbound email preference<select className={inputClass} value={form.inbound} onChange={(e) => setForm({ ...form, inbound: e.target.value as Input["inbound"] })}>
          <option value="emailit">Emailit</option><option value="gmail">Gmail</option>
        </select></label>
        {form.outbound === "emailit" && form.inbound === "gmail" && <label>Connected Gmail reply address
          <input className={inputClass} type="email" required value={form.gmailInbound} onChange={(e) => setForm({ ...form, gmailInbound: e.target.value })} />
        </label>}
        <label>CRM<select className={inputClass} value={form.crm} onChange={(e) => setForm({ ...form, crm: e.target.value as Input["crm"] })}>
          <option value="baserow">Baserow</option><option value="internal">Internal</option>
        </select></label>
      </fieldset>
      <p className="text-paragraph-sm text-text-sub-600">Existing campaigns keep their email providers. Calendly uses the conferencing connection on its event type.</p>
      <div className="flex flex-wrap gap-2">
        <button className={primaryClass} disabled={busy}>Save scheduling settings</button>
        <button type="button" className={buttonClass} disabled={busy || !data.config.calendlyConnected} onClick={() => void run(async () => {
          const result = await schedulingRequest<{ eventTypes: EventType[] }>("?eventTypes");
          setTypes(result.eventTypes); setStatus(`${result.eventTypes.length} active Calendly event types found.`);
        })}>Refresh Calendly event types</button>
        <button type="button" className={buttonClass} disabled={busy || !data.config.calendlyConnected} onClick={() => void run(async () => {
          const result = await schedulingRequest<{ endpoint: string; webhook: string }>("", "POST", { action: "registerWebhook" });
          setData((previous) => ({ ...previous, config: { ...previous.config, webhookUri: result.webhook } }));
          setStatus(`Signed webhook registered at ${result.endpoint}`);
        })}>Register signed webhook</button>
      </div>
    </form>
    {status && <p role="status">{status}</p>}{error && <p role="alert" className="text-error-base">{error}</p>}
  </div>;
}

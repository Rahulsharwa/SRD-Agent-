"use client";

import { useState, type FormEvent } from "react";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { operatingModes } from "@/lib/scheduling/policy";
import type { schedulingSettings, settingsInput } from "@/lib/scheduling/settings";
import type { z } from "zod";
import { schedulingRequest } from "./client";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { Callout, Field } from "@/components/settings/SettingsKit";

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
  const sel = (key: keyof Input) => `sched-${String(key)}`;
  const providerName = data.provider === "calendly" ? "Calendly" : data.provider === "google" ? "Google Calendar" : "None";
  const facts = [
    `Calendly ${data.config.calendlyConnected ? "connected" : "not connected"}`,
    data.config.eventName ?? "no event type selected",
    data.provider === "calendly" ? "Google Calendar inactive while Calendly has priority" : null,
    data.config.webhookUri ? "signed webhook registered" : null,
    data.config.verifiedAt ? `last verified ${new Date(data.config.verifiedAt).toLocaleString()}` : null,
  ].filter(Boolean).join(" · ");
  return <form onSubmit={save} className="flex max-w-3xl flex-col gap-6">
    <Frame>
      <FrameHeader title={`Active provider: ${providerName}`} description={facts.charAt(0).toUpperCase() + facts.slice(1)} />
      <FramePanel>
        <Field label="Workspace preset" htmlFor={sel("mode")} description="Sets sensible defaults for the fields below.">
          <select id={sel("mode")} className={inputClass} disabled={busy} value={form.mode} onChange={(e) => {
            const mode = e.target.value as Input["mode"];
            setForm({ ...form, mode, ...operatingModes[mode] });
          }}>
            <option value="independent">Google-independent</option><option value="workspace">Google Workspace</option><option value="hybrid">Hybrid</option>
          </select>
        </Field>
      </FramePanel>
    </Frame>
    <fieldset disabled={busy} className="contents">
      <Frame>
        <FrameHeader title="Calendly" description="Calendly takes priority over Google Calendar when it is connected." actions={<>
          <button type="button" className={buttonClass} disabled={busy || !data.config.calendlyConnected} onClick={() => void run(async () => {
            const result = await schedulingRequest<{ eventTypes: EventType[] }>("?eventTypes");
            setTypes(result.eventTypes); setStatus(`${result.eventTypes.length} active Calendly event types found.`);
          })}>Refresh event types</button>
          <button type="button" className={buttonClass} disabled={busy || !data.config.calendlyConnected} onClick={() => void run(async () => {
            const result = await schedulingRequest<{ endpoint: string; webhook: string }>("", "POST", { action: "registerWebhook" });
            setData((previous) => ({ ...previous, config: { ...previous.config, webhookUri: result.webhook } }));
            setStatus(`Signed webhook registered at ${result.endpoint}`);
          })}>Register signed webhook</button>
        </>} />
        <FramePanel className="grid gap-4 sm:grid-cols-2">
          <Field label="Connection" htmlFor={sel("calendlyAction")}>
            <select id={sel("calendlyAction")} className={inputClass} value={form.calendlyAction} onChange={(e) => setForm({ ...form, calendlyAction: e.target.value as Input["calendlyAction"] })}>
              <option value="keep">Keep current connection</option><option value="connect">Connect or reverify</option><option value="disconnect">Disconnect for new meetings</option>
            </select>
          </Field>
          <Field label="Personal access token" htmlFor={sel("token")} description="Entering a token connects or reverifies Calendly.">
            <input id={sel("token")} className={inputClass} type="password" autoComplete="off" value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} />
          </Field>
          <Field label="Event type" htmlFor={sel("eventType")} className="sm:col-span-2">
            <select id={sel("eventType")} className={inputClass} value={form.eventType} onChange={(e) => setForm({ ...form, eventType: e.target.value })}>
              <option value="">First active event type on the connection</option>
              {form.eventType && !types.some((item) => item.uri === form.eventType) && <option value={form.eventType}>{data.config.eventName}</option>}
              {types.map((item) => <option key={item.uri} value={item.uri}>{item.name} · {item.duration} min</option>)}
            </select>
          </Field>
        </FramePanel>
      </Frame>
      <Frame>
        <FrameHeader title="Meetings" description="How a meeting gets booked and where it takes place." />
        <FramePanel className="grid gap-4 sm:grid-cols-2">
          <Field label="Booking mode" htmlFor={sel("bookingMode")}>
            <select id={sel("bookingMode")} className={inputClass} value={form.bookingMode} onChange={(e) => setForm({ ...form, bookingMode: e.target.value as Input["bookingMode"] })}>
              <option value="manual">Confirm a proposed slot</option><option value="automatic">Book when the prospect confirms on a secure link</option><option value="link">Calendly booking link</option>
            </select>
          </Field>
          <Field label="Conferencing" htmlFor={sel("conferencing")} description="Calendly uses the conferencing set on its event type.">
            <select id={sel("conferencing")} className={inputClass} value={form.conferencing} onChange={(e) => setForm({ ...form, conferencing: e.target.value as Input["conferencing"] })}>
              <option value="provider">Provider default</option><option value="zoom">Zoom</option><option value="meet">Google Meet</option><option value="teams">Microsoft Teams</option>
            </select>
          </Field>
          <Field label="Google Calendar host" htmlFor={sel("googleHost")} description="The authorized calendar meetings are booked on.">
            <input id={sel("googleHost")} className={inputClass} type="email" value={form.googleHost} onChange={(e) => setForm({ ...form, googleHost: e.target.value })} />
          </Field>
          <Field label="Google meeting length (minutes)" htmlFor={sel("duration")}>
            <input id={sel("duration")} className={inputClass} type="number" min={10} max={120} value={form.duration} onChange={(e) => setForm({ ...form, duration: e.target.valueAsNumber })} />
          </Field>
        </FramePanel>
      </Frame>
      <Frame>
        <FrameHeader title="Email and CRM" description="Existing campaigns keep their email providers." />
        <FramePanel className="grid gap-4 sm:grid-cols-2">
          <Field label="Outbound email" htmlFor={sel("outbound")}>
            <select id={sel("outbound")} className={inputClass} value={form.outbound} onChange={(e) => setForm({ ...form, outbound: e.target.value as Input["outbound"] })}>
              <option value="emailit">Emailit</option><option value="gmail">Gmail</option>
            </select>
          </Field>
          <Field label="Inbound email" htmlFor={sel("inbound")}>
            <select id={sel("inbound")} className={inputClass} value={form.inbound} onChange={(e) => setForm({ ...form, inbound: e.target.value as Input["inbound"] })}>
              <option value="emailit">Emailit</option><option value="gmail">Gmail</option>
            </select>
          </Field>
          {form.outbound === "emailit" && form.inbound === "gmail" && <Field label="Connected Gmail reply address" htmlFor={sel("gmailInbound")} required>
            <input id={sel("gmailInbound")} className={inputClass} type="email" required value={form.gmailInbound} onChange={(e) => setForm({ ...form, gmailInbound: e.target.value })} />
          </Field>}
          <Field label="CRM" htmlFor={sel("crm")}>
            <select id={sel("crm")} className={inputClass} value={form.crm} onChange={(e) => setForm({ ...form, crm: e.target.value as Input["crm"] })}>
              <option value="baserow">Baserow</option><option value="internal">Internal</option>
            </select>
          </Field>
        </FramePanel>
      </Frame>
    </fieldset>
    {error && <Callout tone="error">{error}</Callout>}
    {status && <Callout tone="success">{status}</Callout>}
    <div><button className={primaryClass} disabled={busy}>{busy ? "Saving…" : "Save scheduling settings"}</button></div>
  </form>;
}

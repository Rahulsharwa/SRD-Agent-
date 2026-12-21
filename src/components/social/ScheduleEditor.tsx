"use client";

import { useMemo, useState } from "react";
import * as Button from "@/components/alignui/button";
import * as Switch from "@/components/alignui/switch";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { useDialogs } from "@/components/DialogProvider";
import { Callout, Field } from "@/components/settings/SettingsKit";
import type { ScheduleSettings, SocialPlatform } from "@/lib/social/contract";
import { normalizeSlots, slotsOnDay, validTimeZone } from "@/lib/social/schedule";
import { inZone, NativeSelect, PlatformLabel, socialApi, TextInput } from "./kit";

export type ReservedSlot = { id: string; scheduledFor: string; platform: SocialPlatform; accountLabel: string; title: string };

const ZONES: string[] = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return ["Asia/Kolkata", "UTC"];
  }
})();

/**
 * Social Media → Schedule & Auto Post. Daily slots in one time zone; an
 * approval takes the next slot free for each destination account. Times are
 * wall-clock in that zone, so DST moves them with the clock (a slot that does
 * not exist that day moves forward; a repeated hour takes its first instance).
 */
export function ScheduleEditor({ initial, canManage, reserved }: { initial: ScheduleSettings; canManage: boolean; reserved: ReservedSlot[] }) {
  const dialogs = useDialogs();
  const [saved, setSaved] = useState(initial);
  const [timeZone, setTimeZone] = useState(initial.timeZone);
  const [slots, setSlots] = useState(initial.slots);
  const [newSlot, setNewSlot] = useState("09:00");
  const [autoPost, setAutoPost] = useState(initial.autoPost);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const zoneOk = validTimeZone(timeZone);
  const upcoming = useMemo(() => {
    if (!zoneOk || slots.length === 0) return [];
    const now = new Date();
    const out: Date[] = [];
    for (let day = 0; day < 4 && out.length < 8; day++) out.push(...slotsOnDay({ timeZone, slots }, now, day).filter((d) => d > now));
    return out.slice(0, 8);
  }, [timeZone, slots, zoneOk]);
  const dirty = timeZone !== saved.timeZone || slots.join() !== saved.slots.join() || autoPost !== saved.autoPost;

  async function save() {
    if (autoPost && !saved.autoPost) {
      const ok = await dialogs.confirm({
        title: "Turn on auto-posting?",
        description: "Approved posts will publish on their own at their slots, to the accounts chosen at approval. Only approved content is ever published.",
        confirmLabel: "Turn on",
      });
      if (!ok) return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await socialApi<ScheduleSettings>("schedule", { method: "PUT", body: { timeZone, slots, autoPost } });
      setSaved(next);
      setSlots(next.slots);
      setNotice("Schedule saved. New approvals use it; posts already scheduled keep their slot.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {!canManage && <Callout tone="info">Only owners and admins can change the schedule.</Callout>}
      {error && <Callout tone="error">{error}</Callout>}
      {notice && <Callout tone="success">{notice}</Callout>}
      <Frame>
        <FrameHeader title="Daily posting slots" description="Each approved post takes the next slot that is free for its destination account. Two posts never share an account's slot." />
        <FramePanel className="flex flex-col gap-5">
          <Field label="Time zone" htmlFor="social-zone" error={zoneOk ? undefined : "Not a known time zone."}>
            <NativeSelect id="social-zone" value={timeZone} disabled={!canManage} onChange={(e) => setTimeZone(e.target.value)} className="sm:max-w-sm">
              {!ZONES.includes(timeZone) && <option value={timeZone}>{timeZone}</option>}
              {ZONES.map((z) => <option key={z} value={z}>{z}</option>)}
            </NativeSelect>
          </Field>
          <Field label="Slots" description="Wall-clock times in the zone above.">
            <div className="flex flex-wrap items-center gap-2">
              {slots.length === 0 && <span className="text-paragraph-xs text-warning-dark">No slots: approvals will be refused until one is added.</span>}
              {slots.map((slot) => (
                <span key={slot} className="inline-flex items-center gap-1 rounded-lg bg-bg-weak-50 px-2 py-1 text-label-sm ring-1 ring-inset ring-stroke-soft-200">
                  {slot}
                  {canManage && (
                    <button type="button" aria-label={`Remove ${slot}`} onClick={() => setSlots((s) => s.filter((x) => x !== slot))} className="relative text-text-soft-400 after:absolute after:-inset-x-2 after:-inset-y-1 after:content-[''] hover:text-error-base">×</button>
                  )}
                </span>
              ))}
              {canManage && (
                <span className="inline-flex items-center gap-1.5">
                  <TextInput type="time" aria-label="New slot" value={newSlot} onChange={(e) => setNewSlot(e.target.value)} className="w-28" />
                  <Button.Root variant="neutral" mode="stroke" size="xsmall" disabled={!newSlot || slots.length >= 24} onClick={() => setSlots((s) => normalizeSlots([...s, newSlot]))}>Add</Button.Root>
                </span>
              )}
            </div>
          </Field>
          <div className="flex items-start justify-between gap-4 rounded-xl p-3 ring-1 ring-inset ring-stroke-soft-200">
            <div>
              <p className="text-label-sm text-text-strong-950">Auto Post</p>
              <p className="mt-0.5 text-paragraph-xs text-text-sub-600">
                Off: approved posts wait in their slot for someone to press Publish now. On: they publish at the slot by themselves.
              </p>
            </div>
            <Switch.Root aria-label="Auto Post" checked={autoPost} disabled={!canManage} onCheckedChange={(v) => setAutoPost(v === true)} />
          </div>
          {canManage && (
            <div>
              <Button.Root variant="primary" mode="filled" size="small" disabled={busy || !dirty || !zoneOk} onClick={() => void save()}>
                {busy ? "Saving…" : "Save schedule"}
              </Button.Root>
            </div>
          )}
        </FramePanel>
      </Frame>

      <Frame>
        <FrameHeader title="Next slots" description={`As they fall in ${timeZone}.`} />
        <FramePanel>
          {upcoming.length === 0 ? <p className="text-paragraph-sm text-text-sub-600">No upcoming slots.</p> : (
            <ul className="grid gap-1 text-paragraph-sm sm:grid-cols-2">
              {upcoming.map((d) => <li key={d.toISOString()} className="text-text-strong-950">{inZone(d.toISOString(), timeZone)}</li>)}
            </ul>
          )}
        </FramePanel>
      </Frame>

      <Frame>
        <FrameHeader title="Reserved" description="Approved dispatches holding a slot." />
        <FramePanel>
          {reserved.length === 0 ? <p className="text-paragraph-sm text-text-sub-600">Nothing scheduled.</p> : (
            <ul className="divide-y divide-stroke-soft-200 text-paragraph-sm">
              {reserved.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span className="min-w-0 truncate text-text-strong-950">{r.title || "Untitled"}</span>
                  <span className="flex flex-wrap items-center gap-3 text-paragraph-xs text-text-sub-600">
                    <PlatformLabel platform={r.platform} />
                    {r.accountLabel}
                    <span className="text-text-strong-950">{inZone(r.scheduledFor, saved.timeZone)}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </FramePanel>
      </Frame>
    </div>
  );
}

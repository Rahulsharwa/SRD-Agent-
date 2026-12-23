"use client";

import { useState } from "react";
import { RiBuilding2Line, RiCalendarEventLine, RiGift2Line, RiSparkling2Line } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Checkbox from "@/components/alignui/checkbox";
import * as Input from "@/components/alignui/input";
import * as Select from "@/components/alignui/select";
import * as Textarea from "@/components/alignui/textarea";
import { cn } from "@/utils/cn";
import { api, ApiError } from "./api";
import {
  CAMPAIGN_TYPE_LABEL, DEFAULT_SCHEDULES, V2_STAGES, campaignContext, contextFacts, contextSummary,
  type CampaignContext, type CampaignTypeKey,
} from "@/lib/outreach/v2/context";

const TYPES: { id: CampaignTypeKey; icon: typeof RiBuilding2Line; text: string }[] = [
  { id: "corporate", icon: RiBuilding2Line, text: "Business-led outreach on a steady cadence after the first email." },
  { id: "event", icon: RiCalendarEventLine, text: "Timed to an event: four emails before it starts, one after it ends." },
  { id: "occasion", icon: RiGift2Line, text: "A greeting around a date, such as a festival or a company milestone." },
];

/** Switching type keeps what still applies and resets the fields that belong to another type. */
export function withCampaignType(context: CampaignContext, type: CampaignTypeKey): CampaignContext {
  return {
    ...context, campaignType: type, schedule: DEFAULT_SCHEDULES[type],
    eventName: type === "event" ? context.eventName : null, eventStart: type === "event" ? context.eventStart : null,
    eventEnd: type === "event" ? context.eventEnd : null, eventLocation: type === "event" ? context.eventLocation : null,
    occasionName: type === "occasion" ? context.occasionName : null, occasionDate: type === "occasion" ? context.occasionDate : null,
  };
}

export function contextError(context: CampaignContext) {
  const parsed = campaignContext.safeParse(context);
  return parsed.success ? null : parsed.error.issues[0]?.message ?? "Check the campaign context.";
}

function Field({ id, label, hint, children, className }: { id: string; label: string; hint?: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1.5 block text-label-sm text-text-strong-950">{label}</label>
      {children}
      {hint && <p className="mt-1 text-paragraph-xs text-text-sub-600">{hint}</p>}
    </div>
  );
}

function TextField({ id, value, onChange, disabled, type = "text", placeholder, max = 200 }: {
  id: string; value: string | null; onChange: (value: string | null) => void; disabled?: boolean; type?: string; placeholder?: string; max?: number;
}) {
  return (
    <Input.Root>
      <Input.Wrapper>
        <Input.Input id={id} type={type} disabled={disabled} maxLength={max} placeholder={placeholder} value={value ?? ""}
          onChange={(event) => onChange(event.target.value ? event.target.value : null)} />
      </Input.Wrapper>
    </Input.Root>
  );
}

/** Days for each stage, read and written in the schedule's own terms. */
function stageDays(context: CampaignContext): { label: string; value: number }[] {
  const schedule = context.schedule;
  if (schedule.kind === "corporate") return schedule.days.map((value, stage) => ({ label: stage === 0 ? "Day" : "Days after first email", value }));
  if (schedule.kind === "event") return [...schedule.beforeStart.map((value) => ({ label: "Days before start", value })), { label: "Days after end", value: schedule.afterEnd }];
  return schedule.offsets.map((value) => ({ label: "Days from the date (− before)", value }));
}

function setStageDay(context: CampaignContext, stage: number, value: number): CampaignContext {
  const schedule = context.schedule;
  if (schedule.kind === "corporate") {
    if (stage === 0) return context;
    const days = [...schedule.days] as typeof schedule.days;
    days[stage] = value;
    return { ...context, schedule: { ...schedule, days } };
  }
  if (schedule.kind === "event") {
    if (stage === 4) return { ...context, schedule: { ...schedule, afterEnd: value } };
    const beforeStart = [...schedule.beforeStart] as typeof schedule.beforeStart;
    beforeStart[stage] = value;
    return { ...context, schedule: { ...schedule, beforeStart } };
  }
  const offsets = [...schedule.offsets] as typeof schedule.offsets;
  offsets[stage] = value;
  return { ...context, schedule: { ...schedule, offsets } };
}

/**
 * The V2 campaign context (type, event or occasion, offering, objective,
 * schedule). Controlled; validation is `campaignContext`, shown by the parent.
 */
export function CampaignContextFields({ value, onChange, offerings, disabled, typeLocked, idPrefix = "ctx", campaignName }: {
  value: CampaignContext; onChange: (value: CampaignContext) => void; offerings: string[];
  disabled?: boolean; typeLocked?: boolean; idPrefix?: string; campaignName?: string;
}) {
  const set = (patch: Partial<CampaignContext>) => onChange({ ...value, ...patch });
  const id = (name: string) => `${idPrefix}-${name}`;
  const offeringChoices = value.primaryOffering && !offerings.includes(value.primaryOffering) ? [value.primaryOffering, ...offerings] : offerings;

  return (
    <div className="space-y-5">
      <div>
        <p className="mb-1.5 text-label-sm text-text-strong-950">Campaign type</p>
        <div role="radiogroup" aria-label="Campaign type" className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {TYPES.map((type) => {
            const selected = value.campaignType === type.id;
            return (
              <button key={type.id} type="button" role="radio" aria-checked={selected} disabled={disabled || (typeLocked && !selected)}
                onClick={() => onChange(withCampaignType(value, type.id))}
                className={cn("flex items-start gap-3 rounded-xl p-3 text-left outline-none ring-1 ring-inset transition-colors duration-(--duration-fast) focus-visible:ring-2 focus-visible:ring-primary-base disabled:cursor-not-allowed disabled:opacity-60",
                  selected ? "bg-primary-alpha-10 ring-primary-base" : "bg-bg-white-0 ring-stroke-soft-200 hover:bg-bg-weak-50")}>
                <type.icon className={cn("mt-0.5 size-5 shrink-0", selected ? "text-primary-base" : "text-text-soft-400")} aria-hidden="true" />
                <span><span className="block text-label-sm text-text-strong-950">{CAMPAIGN_TYPE_LABEL[type.id]}</span>
                  <span className="mt-0.5 block text-paragraph-xs text-text-sub-600">{type.text}</span></span>
              </button>
            );
          })}
        </div>
        {typeLocked && <p className="mt-1 text-paragraph-xs text-text-sub-600">The type is fixed once the campaign exists. Create a new campaign for another type.</p>}
      </div>

      {value.campaignType === "event" && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field id={id("event-name")} label="Event name" className="sm:col-span-2">
            <TextField id={id("event-name")} value={value.eventName} disabled={disabled} placeholder="e.g. IMTEX 2027" onChange={(eventName) => set({ eventName })} />
          </Field>
          <Field id={id("event-start")} label="Starts">
            <TextField id={id("event-start")} type="date" value={value.eventStart} disabled={disabled} onChange={(eventStart) => set({ eventStart })} />
          </Field>
          <Field id={id("event-end")} label="Ends" hint="Leave empty for a one-day event.">
            <TextField id={id("event-end")} type="date" value={value.eventEnd} disabled={disabled} onChange={(eventEnd) => set({ eventEnd })} />
          </Field>
          <Field id={id("event-location")} label="Location" className="sm:col-span-2">
            <TextField id={id("event-location")} value={value.eventLocation} max={300} disabled={disabled} placeholder="City, venue or hall" onChange={(eventLocation) => set({ eventLocation })} />
          </Field>
          <div className="sm:col-span-2">
            <label className="flex items-center gap-2 text-label-sm text-text-strong-950">
              <Checkbox.Root disabled={disabled} checked={value.participation.confirmed}
                onCheckedChange={(checked) => set({ participation: { ...value.participation, confirmed: checked === true } })} />
              We are confirmed to attend or exhibit
            </label>
            {value.participation.confirmed && (
              <div className="mt-2">
                <TextField id={id("participation")} value={value.participation.details} max={600} disabled={disabled} placeholder="Stand number, hall, or who will be there"
                  onChange={(details) => set({ participation: { ...value.participation, details } })} />
              </div>
            )}
            {!value.participation.confirmed && <p className="mt-1 text-paragraph-xs text-text-sub-600">The emails will not claim a stand or a meeting at the event.</p>}
          </div>
        </div>
      )}

      {value.campaignType === "occasion" && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field id={id("occasion-name")} label="Occasion">
            <TextField id={id("occasion-name")} value={value.occasionName} disabled={disabled} placeholder="e.g. Christmas" onChange={(occasionName) => set({ occasionName })} />
          </Field>
          <Field id={id("occasion-date")} label="Date">
            <TextField id={id("occasion-date")} type="date" value={value.occasionDate} disabled={disabled} onChange={(occasionDate) => set({ occasionDate })} />
          </Field>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field id={id("offering")} label="Primary offering" hint={offerings.length ? "From your approved company profile." : "Add services to the company profile to choose from them."}>
          {offeringChoices.length ? (
            <Select.Root value={value.primaryOffering || undefined} onValueChange={(primaryOffering) => set({ primaryOffering })} disabled={disabled}>
              <Select.Trigger id={id("offering")}><Select.Value placeholder="Choose an offering" /></Select.Trigger>
              <Select.Content>{offeringChoices.map((name) => <Select.Item key={name} value={name}>{name}</Select.Item>)}</Select.Content>
            </Select.Root>
          ) : <TextField id={id("offering")} value={value.primaryOffering} disabled={disabled} onChange={(primaryOffering) => set({ primaryOffering: primaryOffering ?? "" })} />}
        </Field>
        <Field id={id("timezone")} label="Time zone" hint="Dates and send times are in this zone.">
          <TextField id={id("timezone")} value={value.timezone} max={64} disabled={disabled} placeholder="e.g. Asia/Kolkata" onChange={(timezone) => set({ timezone: timezone ?? "" })} />
        </Field>
      </div>

      <Field id={id("objective")} label="Objective" hint="What a good outcome looks like for the person reading the email.">
        <Textarea.Root id={id("objective")} rows={3} maxLength={1800} disabled={disabled} value={value.objective} onChange={(event) => set({ objective: event.target.value })} />
      </Field>
      {!disabled && <div className="-mt-3"><ObjectiveSuggestions context={value} campaignName={campaignName} onPick={(objective) => set({ objective })} /></div>}
      <Field id={id("instructions")} label="Additional instructions (optional)">
        <Textarea.Root id={id("instructions")} rows={2} maxLength={3000} disabled={disabled} value={value.additionalInstructions}
          onChange={(event) => set({ additionalInstructions: event.target.value })} />
      </Field>

      <fieldset>
        <legend className="mb-1.5 text-label-sm text-text-strong-950">Schedule</legend>
        <div className="divide-y divide-stroke-soft-200 rounded-xl ring-1 ring-inset ring-stroke-soft-200">
          {stageDays(value).map((day, stage) => (
            <div key={stage} className="flex items-center justify-between gap-3 px-3 py-2">
              <span className="text-paragraph-sm text-text-strong-950">{V2_STAGES[stage]!.label}</span>
              <span className="flex items-center gap-2 text-paragraph-xs text-text-sub-600">
                <label htmlFor={id(`stage-${stage}`)}>{day.label}</label>
                <input id={id(`stage-${stage}`)} type="number" className="w-16 rounded-lg bg-bg-white-0 px-2 py-1 text-right text-paragraph-sm tabular-nums ring-1 ring-inset ring-stroke-soft-200 disabled:opacity-60"
                  value={day.value} disabled={disabled || (value.schedule.kind === "corporate" && stage === 0)}
                  onChange={(event) => onChange(setStageDay(value, stage, Number(event.target.value)))} />
              </span>
            </div>
          ))}
        </div>
        <p className="mt-1 text-paragraph-xs text-text-sub-600">
          At least <label htmlFor={id("gap")} className="sr-only">Minimum hours between emails</label>
          <input id={id("gap")} type="number" min={24} max={240} className="h-6 w-14 rounded bg-bg-white-0 px-1 text-right tabular-nums ring-1 ring-inset ring-stroke-soft-200"
            value={value.minGapHours} disabled={disabled} onChange={(event) => set({ minGapHours: Number(event.target.value) })} /> hours between two emails to the same person.
          A stage whose moment has passed is held for review, never sent late.
        </p>
        <label className="mt-3 flex items-center gap-2 text-label-sm text-text-strong-950">
          <Checkbox.Root disabled={disabled} checked={value.allowOverlap === true} onCheckedChange={(checked) => set({ allowOverlap: checked === true })} />
          Allow people who are already in another running email campaign
        </label>
        <p className="mt-1 text-paragraph-xs text-text-sub-600">
          Off by default: someone already receiving another email sequence is not added, so they never get two at once.
        </p>
      </fieldset>
    </div>
  );
}

/**
 * "Suggest with AI" under Objective: three objectives from the type, offering, event or occasion,
 * date and the approved company profile. Picking one replaces the text; whatever was typed before
 * can be put back with Undo, so a suggestion never silently overwrites a person's words.
 */
function ObjectiveSuggestions({ context, campaignName, onPick }: { context: CampaignContext; campaignName?: string; onPick: (objective: string) => void }) {
  const [state, setState] = useState<{ kind: "idle" } | { kind: "loading" } | { kind: "options"; options: string[] } | { kind: "error"; message: string }>({ kind: "idle" });
  const [previous, setPrevious] = useState<string | null>(null);

  async function suggest() {
    setState({ kind: "loading" });
    try {
      const { objectives } = await api<{ objectives: string[] }>("/api/outreach/objective-suggestions", { body: {
        name: campaignName?.trim() || undefined, campaignType: context.campaignType, primaryOffering: context.primaryOffering,
        eventName: context.eventName, eventStart: context.eventStart, eventEnd: context.eventEnd, eventLocation: context.eventLocation,
        participationConfirmed: context.participation.confirmed, occasionName: context.occasionName, occasionDate: context.occasionDate,
        timezone: context.timezone, objective: context.objective.trim() || undefined,
      } });
      setState({ kind: "options", options: objectives });
    } catch (error) {
      setState({ kind: "error", message: error instanceof ApiError ? error.message : "Could not reach the server. Try again." });
    }
  }

  function pick(objective: string) {
    setPrevious(context.objective.trim() ? context.objective : null);
    onPick(objective);
    setState({ kind: "idle" });
  }

  return (
    <div className="mt-2 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button.Root type="button" size="xxsmall" variant="neutral" mode="stroke" disabled={state.kind === "loading"} onClick={() => void suggest()}>
          <Button.Icon as={RiSparkling2Line} />{state.kind === "loading" ? "Suggesting…" : state.kind === "options" ? "Suggest again" : "Suggest with AI"}
        </Button.Root>
        {previous !== null && (
          <Button.Root type="button" size="xxsmall" variant="neutral" mode="ghost" onClick={() => { onPick(previous); setPrevious(null); }}>Undo</Button.Root>
        )}
      </div>
      {state.kind === "error" && <p role="alert" className="text-paragraph-xs text-state-error-base">{state.message}</p>}
      {state.kind === "options" && (
        <ul aria-label="Suggested objectives" className="space-y-1.5">
          {state.options.map((option) => (
            <li key={option}>
              <button type="button" onClick={() => pick(option)}
                className="w-full rounded-lg bg-bg-white-0 px-3 py-2 text-left text-paragraph-sm text-text-strong-950 ring-1 ring-inset ring-stroke-soft-200 transition hover:bg-bg-weak-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-base">
                {option}
              </button>
            </li>
          ))}
          <li className="text-paragraph-xs text-text-sub-600">Pick one to use it. You can edit it afterwards.</li>
        </ul>
      )}
    </div>
  );
}

/** "Selected campaign configuration": one line plus the derived timing facts. */
export function ContextSummary({ context, name, now }: { context: CampaignContext; name: string; now: Date }) {
  const facts = contextFacts(context, now);
  const when = facts.daysUntil === null ? null
    : context.campaignType === "event" && facts.isLive ? "The event is on now."
    : facts.isPast ? "This date has passed."
    : `${facts.daysUntil} day${facts.daysUntil === 1 ? "" : "s"} away.`;
  return (
    <div className="rounded-xl bg-bg-weak-50 px-3 py-2">
      <p className="text-label-xs text-text-soft-400">Selected campaign configuration</p>
      <p className="mt-0.5 text-paragraph-sm text-text-strong-950">{contextSummary(context, name || "Untitled")}</p>
      {when && <p className="mt-0.5 text-paragraph-xs text-text-sub-600">{when}</p>}
    </div>
  );
}

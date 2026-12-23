/**
 * A V2 campaign's context (package README "Deployment order" step 1), pure
 * and client-safe. Stored in `outreach_campaigns.intelligence.context` and
 * copied into every approved revision's snapshot, so a draft can always be
 * traced to the context it was written for.
 *
 * `architecture: "v2"` is set when the campaign is created and never changes:
 * it is the only thing that sends a campaign down the V2 path.
 */
import { z } from "zod";
import type { V2CampaignType } from "./types";

export const CAMPAIGN_TYPES = ["corporate", "event", "occasion"] as const;
export type CampaignTypeKey = (typeof CAMPAIGN_TYPES)[number];
export const CAMPAIGN_TYPE_LABEL: Record<CampaignTypeKey, V2CampaignType> = {
  corporate: "Corporate Outreach", event: "Event Outreach", occasion: "Occasion Outreach",
};

export const V2_STAGE_COUNT = 5;
/** What each stage is for (Agent 03 §6): the initial email, then four distinct follow-ups. */
export const V2_STAGES = [
  { stage: 0, label: "First touch", purpose: "Initial outreach: one relevant opportunity, readable in 60 seconds." },
  { stage: 1, label: "Follow-up 1", purpose: "Value addition: one practical idea, checklist or assessment insight." },
  { stage: 2, label: "Follow-up 2", purpose: "Proof and demonstration: a different approved fact or illustrative example." },
  { stage: 3, label: "Follow-up 3", purpose: "Objection prevention: a conditional constraint and a narrow option." },
  { stage: 4, label: "Follow-up 4", purpose: "Respectful closure: the final follow-up, no pressure." },
] as const;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date (YYYY-MM-DD).").refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "Use a real date.");
const text = (max: number) => z.string().trim().max(max);
const offset = z.number().int().min(-120).max(120);

export function isTimeZone(value: string) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; } catch { return false; }
}

export const scheduleConfig = z.discriminatedUnion("kind", [
  /** Days after the first send for each stage. */
  z.strictObject({ kind: z.literal("corporate"), days: z.tuple([z.literal(0), z.number().int().min(1).max(60), z.number().int().min(1).max(90), z.number().int().min(1).max(120), z.number().int().min(1).max(180)]) }),
  /** Days before the event start for stages 0–3, days after the event end for stage 4. */
  z.strictObject({ kind: z.literal("event"), beforeStart: z.tuple([z.number().int().min(1).max(120), z.number().int().min(0).max(120), z.number().int().min(0).max(120), z.number().int().min(0).max(120)]), afterEnd: z.number().int().min(0).max(30) }),
  /** Days relative to the occasion date for each stage (negative = before). */
  z.strictObject({ kind: z.literal("occasion"), offsets: z.tuple([offset, offset, offset, offset, offset]) }),
]).superRefine((schedule, ctx) => {
  const ordered = schedule.kind === "corporate" ? schedule.days
    : schedule.kind === "event" ? schedule.beforeStart.map((days) => -days) : schedule.offsets;
  if (ordered.some((value, index) => index > 0 && value <= ordered[index - 1]!)) ctx.addIssue({ code: "custom", message: "Each stage must come after the one before it." });
});
export type ScheduleConfig = z.infer<typeof scheduleConfig>;

export const DEFAULT_SCHEDULES: Record<CampaignTypeKey, ScheduleConfig> = {
  corporate: { kind: "corporate", days: [0, 3, 7, 12, 18] },
  event: { kind: "event", beforeStart: [21, 14, 7, 2], afterEnd: 2 },
  // The package leaves Occasion to the operator; this matches its Christmas example's spacing.
  occasion: { kind: "occasion", offsets: [-1, 8, 15, 22, 29] },
};

export const campaignContext = z.strictObject({
  architecture: z.literal("v2"),
  campaignType: z.enum(CAMPAIGN_TYPES),
  eventName: text(200).nullable(),
  occasionName: text(200).nullable(),
  eventStart: date.nullable(),
  eventEnd: date.nullable(),
  eventLocation: text(300).nullable(),
  participation: z.strictObject({ confirmed: z.boolean(), details: text(600).nullable() }),
  occasionDate: date.nullable(),
  timezone: z.string().refine(isTimeZone, "Choose a valid time zone."),
  primaryOffering: text(200).min(1, "Choose the primary offering."),
  objective: text(1800).min(1, "Describe the objective."),
  additionalInstructions: text(3000),
  minGapHours: z.number().int().min(24).max(240),
  /** Let people already in another running email campaign join this one too. Off (absent) by default: one cold sequence per person. */
  allowOverlap: z.boolean().optional(),
  schedule: scheduleConfig,
}).superRefine((context, ctx) => {
  const issue = (message: string, path: string) => ctx.addIssue({ code: "custom", message, path: [path] });
  if (context.schedule.kind !== context.campaignType) issue("The schedule must match the campaign type.", "schedule");
  if (context.campaignType === "corporate") {
    if (context.eventName || context.occasionName) issue("A corporate campaign has no event or occasion name.", "campaignType");
  }
  if (context.campaignType === "event") {
    if (!context.eventName) issue("Enter the event name.", "eventName");
    if (context.occasionName) issue("An event campaign has no occasion name.", "occasionName");
    if (context.eventStart && context.eventEnd && context.eventEnd < context.eventStart) issue("The event ends before it starts.", "eventEnd");
    if (context.eventEnd && !context.eventStart) issue("Enter the start date too.", "eventStart");
  }
  if (context.campaignType === "occasion") {
    if (!context.occasionName) issue("Enter the occasion name.", "occasionName");
    if (context.eventName) issue("An occasion campaign has no event name.", "eventName");
  }
});
export type CampaignContext = z.infer<typeof campaignContext>;

export function defaultContext(type: CampaignTypeKey, timezone = "UTC"): CampaignContext {
  return {
    architecture: "v2", campaignType: type, eventName: null, occasionName: null, eventStart: null, eventEnd: null, eventLocation: null,
    participation: { confirmed: false, details: null }, occasionDate: null, timezone, primaryOffering: "", objective: "",
    additionalInstructions: "", minGapHours: 48, schedule: DEFAULT_SCHEDULES[type],
  };
}

/** Whole days from `now` (in the campaign's zone) to a date; negative once passed. */
export function daysUntil(day: string, now: Date, timezone: string) {
  const today = localDate(now, timezone);
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

export function localDate(instant: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant);
  const get = (type: string) => parts.find((part) => part.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The derived facts the agents and the form show (package input contract). */
export function contextFacts(context: CampaignContext, now: Date) {
  const start = context.eventStart, end = context.eventEnd ?? context.eventStart;
  const anchor = context.campaignType === "event" ? start : context.campaignType === "occasion" ? context.occasionDate : null;
  const daysToAnchor = anchor ? daysUntil(anchor, now, context.timezone) : null;
  const daysToEnd = end ? daysUntil(end, now, context.timezone) : null;
  return {
    daysUntil: daysToAnchor,
    isUpcoming: daysToAnchor !== null && daysToAnchor > 0,
    isLive: context.campaignType === "event" && daysToAnchor !== null && daysToEnd !== null && daysToAnchor <= 0 && daysToEnd >= 0,
    isPast: context.campaignType === "event" ? daysToEnd !== null && daysToEnd < 0 : context.campaignType === "occasion" ? daysToAnchor !== null && daysToAnchor < 0 : false,
  };
}

/** One line for the form's "Selected campaign configuration" and the campaign header. */
export function contextSummary(context: CampaignContext, campaignName: string) {
  const parts: string[] = [CAMPAIGN_TYPE_LABEL[context.campaignType], campaignName];
  if (context.campaignType === "event") {
    parts.push(context.eventName ?? "");
    if (context.eventStart) parts.push(context.eventEnd && context.eventEnd !== context.eventStart ? `${context.eventStart} to ${context.eventEnd}` : context.eventStart);
    if (context.eventLocation) parts.push(context.eventLocation);
  }
  if (context.campaignType === "occasion") parts.push([context.occasionName, context.occasionDate].filter(Boolean).join(", "));
  if (context.primaryOffering) parts.push(`Offering: ${context.primaryOffering}`);
  return parts.filter(Boolean).join(" · ");
}

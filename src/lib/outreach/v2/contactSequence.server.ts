import "server-only";

import { channelRules } from "@/lib/channels/rules.server";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { defaultContext } from "./context";
import { runV2Agent, runV2Sequence } from "./engine.server";
import { buildV2Record, type RecordProfile } from "./record";
import { angleLabel } from "./sequence";
import type { V2Record } from "./types";

/** One email of a contact's five, as the Sequence writer wrote it. */
export type ContactSequenceEmail = {
  step: number; angle: string; subject: string; bodyText: string;
  /** Why this person and the approach, from the writer's sales intelligence. */
  whyThisPerson: string; approach: string;
};

export class ContactSequenceHeld extends Error {}

export type ContactSequenceInput = {
  /** A stable id for usage tracking (e.g. the Baserow row key). */
  key: string;
  organizationName: string;
  person: { fullName: string | null; firstName?: string | null; title: string | null; email: string | null };
  company: { name: string | null; domain: string | null } | null;
  /** Research about this person, as facts the emails may cite. */
  facts: { id: string; text: string }[];
  /** True when the research is approved (grounded) rather than raw notes. */
  factsVerified: boolean;
  signal: AbortSignal;
};

async function timeZone() {
  try { return (await channelRules("general")).timeZone ?? "UTC"; } catch { return "UTC"; }
}

/** The preview-mode record of a contact outside any campaign: a Corporate sequence starting today. */
async function contactRecord(input: ContactSequenceInput): Promise<V2Record> {
  const [profile, zone] = await Promise.all([approvedOrganizationProfile(), timeZone()]);
  const built = buildV2Record({
    organizationId: currentOrganizationId(), organizationName: input.organizationName,
    campaign: { id: "", name: "Contact preview", status: "draft", context: defaultContext("corporate", zone),
      brief: { objective: "", audience: "", positioning: "", claims: "", instructions: "" }, approved: false, mode: "manual", revision: 0 },
    lead: { id: "", personId: "" },
    person: { firstName: input.person.firstName ?? input.person.fullName?.trim().split(/\s+/)[0] ?? null, lastName: null,
      fullName: input.person.fullName, title: input.person.title, email: input.person.email },
    company: input.company,
    profile: (profile?.profile as RecordProfile | undefined) ?? null,
    facts: input.facts, factsVerified: input.factsVerified,
    emailVerified: false, senderVerified: false, mode: "preview", now: new Date(), stage: 0, dueAt: null,
    minGapSatisfied: true, pendingSend: false, history: [], research: null,
  });
  // Outside a campaign there is no campaign or enrollment id; the record says so rather than invent one.
  return { ...built, identity: { ...built.identity, campaign_id: null, enrollment_id: null, person_id: null } };
}

const intelligenceText = (intelligence: unknown) => {
  const value = (intelligence ?? {}) as Record<string, unknown>;
  return { whyThisPerson: typeof value.why_this_person === "string" ? value.why_this_person : "",
    approach: typeof value.outreach_approach === "string" ? value.outreach_approach : "" };
};

/**
 * A contact's first email, written by the First-touch writer (Agent 02) in
 * preview mode: the email the Initial Outreach composer saves. Checked like
 * every V2 first touch (the V3 format included), never queued or sent as is.
 */
export async function writeContactFirstTouch(input: ContactSequenceInput): Promise<ContactSequenceEmail> {
  const record = await contactRecord(input);
  const { output } = await runV2Agent("v2FirstTouch", record, input.organizationName, input.key, input.signal);
  if (output.action !== "draft_initial" || !output.history_draft) {
    throw new ContactSequenceHeld(`The First-touch writer did not write this email (${output.reason_code.replaceAll("_", " ")}). Check this person's record, then try again.`);
  }
  return { step: 1, angle: angleLabel("opportunity"), subject: output.history_draft.Subject, bodyText: output.history_draft.Body_Text,
    ...intelligenceText(output.sales_intelligence) };
}

/**
 * A contact's five emails, written by Agent 05 (the Sequence writer) outside
 * any campaign: a Corporate sequence starting today, in preview mode, so the
 * output is checked like every V2 email but can never be queued or sent as is.
 * Used where a person is shown one contact's sample sequence (the Imported Leads preview).
 */
export async function writeContactSequence(input: ContactSequenceInput): Promise<ContactSequenceEmail[]> {
  const record = await contactRecord(input);
  const { output } = await runV2Sequence(record, input.organizationName, input.key, input.signal);
  if (output.action !== "draft_sequence") {
    throw new ContactSequenceHeld(`The Sequence writer did not write this sequence (${output.reason_code.replaceAll("_", " ")}). Check this person's record, then try again.`);
  }
  return [...output.emails].sort((a, b) => a.Sequence - b.Sequence).map((email) => ({
    step: email.Sequence + 1, angle: angleLabel(email.angle), subject: email.Subject, bodyText: email.Body_Text,
    ...intelligenceText(email.sales_intelligence),
  }));
}

/** Facts from an imported lead's research fields, one per non-empty field. */
export function importedLeadFacts(fields: Partial<Record<string, string>>, names: readonly string[]) {
  return names.flatMap((name, index) => {
    const text = fields[name]?.trim();
    return text ? [{ id: `research-${index + 1}`, text: `${name}: ${text.slice(0, name === "Research Sources" ? 4000 : 1600)}` }] : [];
  });
}

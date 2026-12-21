"use client";

import { Fragment } from "react";
import * as Badge from "@/components/alignui/badge";
import { TECHNIQUE_BY_ID } from "@/lib/agent-prompts/v2/techniques";

type TechniqueUse = { technique_id: string; technique: string; location: string; email_excerpt: string | null; reason: string; evidence_ids: string[] };
type SalesIntelligence = {
  outreach_approach?: string | null; why_this_person?: string; why_now?: string; why_this_email?: string;
  subject_reason?: string | null; personalisation_reason?: string | null; cta_reason?: string | null;
  alternative_considered?: string | null; new_value?: string | null; techniques_used?: TechniqueUse[];
};
/** What the email was written from (`draftVersions`, personalization.ts). */
type WrittenFrom = {
  strategyRevision?: number | null; planUsed?: boolean;
  plan?: { id: string; writtenAt: string | null; promptVersion: number | null } | null;
  leadResearch?: { id: string | null; digest: string | null } | null;
};

function writtenFromLines(versions: WrittenFrom | undefined): string[] {
  if (!versions) return [];
  const plan = versions.plan;
  return [
    versions.strategyRevision != null ? `Campaign strategy v${versions.strategyRevision}` : null,
    plan ? `Campaign email plan${plan.promptVersion != null ? ` (prompt v${plan.promptVersion})` : ""}${plan.writtenAt ? `, written ${new Date(plan.writtenAt).toLocaleString()}` : ""}${versions.planUsed ? "" : ", not used"}` : "No campaign email plan",
    versions.leadResearch?.id ? `Lead research ${versions.leadResearch.id.slice(0, 8)}${versions.leadResearch.digest ? ` · ${versions.leadResearch.digest.slice(0, 8)}` : ""}` : "No lead research report",
  ].filter((line): line is string => Boolean(line));
}

/** The text with each technique's exact excerpt marked, so a reviewer sees where it was applied. */
function Highlighted({ text, excerpts }: { text: string; excerpts: string[] }) {
  const marks = excerpts.flatMap((excerpt) => {
    const at = text.indexOf(excerpt);
    return at >= 0 ? [{ start: at, end: at + excerpt.length }] : [];
  }).sort((a, b) => a.start - b.start).filter((mark, index, list) => index === 0 || mark.start >= list[index - 1].end);
  const parts: { text: string; mark: boolean }[] = [];
  let cursor = 0;
  for (const mark of marks) {
    if (mark.start > cursor) parts.push({ text: text.slice(cursor, mark.start), mark: false });
    parts.push({ text: text.slice(mark.start, mark.end), mark: true });
    cursor = mark.end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), mark: false });
  return (
    <p className="whitespace-pre-wrap text-paragraph-sm text-text-strong-950">
      {parts.map((part, index) => part.mark
        ? <mark key={index} className="rounded-sm bg-ai-lighter text-text-strong-950 ring-1 ring-inset ring-ai-light">{part.text}</mark>
        : <Fragment key={index}>{part.text}</Fragment>)}
    </p>
  );
}

/**
 * Why a V2 email says what it says (package §5, §8): the approach, why this
 * person / now / email, the subject, personalisation and CTA reasons, and
 * each technique with the exact words it applies to. Internal only — never
 * part of the email.
 */
export function EmailIntelligence({ agentOutput, subject, body }: { agentOutput: Record<string, unknown>; subject: string; body: string }) {
  const intelligence = agentOutput.sales_intelligence as SalesIntelligence | undefined;
  if (!intelligence) return null;
  const techniques = intelligence.techniques_used ?? [];
  const reasons = [
    ["Why this person", intelligence.why_this_person], ["Why now", intelligence.why_now], ["Why this email", intelligence.why_this_email],
    ["Subject", intelligence.subject_reason], ["Personalisation", intelligence.personalisation_reason], ["Call to action", intelligence.cta_reason],
    ["Alternative considered", intelligence.alternative_considered], ["New value", intelligence.new_value],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));
  const excerpts = techniques.flatMap((use) => (use.email_excerpt ? [use.email_excerpt] : []));
  const writtenFrom = writtenFromLines(agentOutput.versions as WrittenFrom | undefined);
  return (
    <section aria-label="Email intelligence" className="space-y-3 rounded-xl bg-bg-weak-50 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-label-sm text-text-strong-950">Email intelligence</h3>
        {intelligence.outreach_approach && <Badge.Root variant="lighter" color="blue" size="small">{intelligence.outreach_approach}</Badge.Root>}
        <span className="text-paragraph-xs text-text-sub-600">Internal: never sent to the recipient</span>
      </div>
      <div className="space-y-1">
        <p className="text-label-xs text-text-sub-600">Subject</p>
        <Highlighted text={subject} excerpts={excerpts} />
        <p className="pt-2 text-label-xs text-text-sub-600">Body</p>
        <Highlighted text={body} excerpts={excerpts} />
      </div>
      {reasons.length > 0 && (
        <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-[10rem_1fr]">
          {reasons.map(([label, value]) => (
            <Fragment key={label}>
              <dt className="text-label-xs text-text-sub-600">{label}</dt>
              <dd className="text-paragraph-sm text-text-strong-950">{value}</dd>
            </Fragment>
          ))}
        </dl>
      )}
      {techniques.length > 0 && (
        <div>
          <p className="text-label-xs text-text-sub-600">Techniques applied ({techniques.length})</p>
          <ul className="mt-1 space-y-2">
            {techniques.map((use, index) => (
              <li key={`${use.technique_id}-${index}`} className="text-paragraph-sm">
                <span className="text-label-sm text-text-strong-950">{use.technique_id} · {TECHNIQUE_BY_ID.get(use.technique_id)?.name ?? use.technique}</span>
                <span className="text-text-sub-600"> · {use.location}</span>
                {use.email_excerpt
                  ? <span className="block text-text-strong-950">“{use.email_excerpt}”</span>
                  : <span className="block text-text-sub-600">Applied to the decision, not the wording</span>}
                <span className="block text-text-sub-600">{use.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {writtenFrom.length > 0 && (
        <div>
          <p className="text-label-xs text-text-sub-600">Written from</p>
          <ul className="mt-1 space-y-0.5 text-paragraph-sm text-text-strong-950">
            {writtenFrom.map((line) => <li key={line}>{line}</li>)}
          </ul>
        </div>
      )}
    </section>
  );
}

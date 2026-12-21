"use client";

import { RiArrowRightUpLine, RiCheckLine, RiMailLine, RiPhoneLine } from "@remixicon/react";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { roleLabel, type LeadProfile } from "@/lib/crm/leadProfile";
import { cn } from "@/utils/cn";
import { formatDate } from "./crm-utils";

const MAX_SKILLS = 10;

/** The person's own fields, for a lead Lead Discovery never found. */
export type LeadBasics = { email: string | null; phone: string | null; title: string | null; company: string | null };

const QUALIFICATION: Record<NonNullable<LeadProfile["qualification"]>, { label: string; className: string }> = {
  ready: { label: "Ready", className: "bg-success-lighter text-success-dark" },
  review: { label: "Review roles", className: "bg-warning-lighter text-warning-dark" },
  missing_contact: { label: "No email", className: "bg-error-lighter text-error-dark" },
};

/**
 * Who the lead is, beyond the thread: the SignalHire profile Lead Discovery
 * found and the research verdict, in short labelled groups. Long text (the
 * full summary, every role) opens on request, so the card stays a glance.
 */
export function LeadDetailsCard({ profile, basics }: { profile: LeadProfile | null; basics: LeadBasics }) {
  const p = profile;
  const emails = p?.emails.length ? p.emails : basics.email ? [basics.email] : [];
  const phones = p?.phones.length ? p.phones : basics.phone ? [basics.phone] : [];
  const role = p?.current ?? (basics.title || basics.company ? { title: basics.title ?? "", company: basics.company ?? "", period: null, location: null } : null);
  const facts: [string, React.ReactNode][] = [
    ["Role", role ? roleLabel(role) : null],
    ["Since", role?.period?.replace(/ – Present$/, "") ?? null],
    ["Location", p?.current?.location ?? p?.location ?? null],
    ["Experience", p?.experienceYears != null ? `${p.experienceYears} years` : null],
    ["Industry", p?.company.industry ?? null],
    ["Company size", p?.company.size ?? null],
    ["Previous", p?.previous ? roleLabel(p.previous) + (p.previous.period ? ` (${p.previous.period})` : "") : null],
    ["Education", p?.education ?? null],
  ];
  const shown = facts.filter(([, value]) => value);
  const links = [
    p?.company.website && { href: p.company.website, label: "Website" },
    p?.company.linkedin && { href: p.company.linkedin, label: "Company LinkedIn" },
  ].filter(Boolean) as { href: string; label: string }[];
  if (!p && !emails.length && !phones.length && !shown.length) return null;

  const source = p?.source;
  const qualification = p?.qualification ? QUALIFICATION[p.qualification] : null;

  return (
    <Frame>
      <FrameHeader
        title="Lead details"
        description={source ? `Found by ${source.campaign ?? "Lead Discovery"}${source.discoveredAt ? ` on ${formatDate(source.discoveredAt)}` : ""}` : undefined}
        actions={qualification && <span className={cn("rounded-full px-2 py-0.5 text-label-xs", qualification.className)}>{qualification.label}</span>}
      />
      <FramePanel className="divide-y divide-stroke-soft-200 p-0 sm:p-0">
        {(p?.headline || p?.summary) && (
          <Section>
            {p.headline && <p className="text-label-sm text-text-strong-950">{p.headline}</p>}
            {p.summary && (p.fullSummary
              ? <details className="group mt-1.5"><summary className="cursor-pointer list-none text-paragraph-sm text-text-sub-600 [&::-webkit-details-marker]:hidden"><span className="group-open:hidden">{p.summary} <span className="text-label-xs text-primary-base">Show more</span></span><span className="hidden text-label-xs text-primary-base group-open:inline">Show less</span></summary><p className="mt-1 whitespace-pre-line text-paragraph-sm text-text-sub-600">{p.fullSummary}</p></details>
              : <p className="mt-1.5 text-paragraph-sm text-text-sub-600">{p.summary}</p>)}
          </Section>
        )}

        {(emails.length > 0 || phones.length > 0) && (
          <Section title="Contact">
            <ul className="space-y-1.5">
              {emails.map((email) => (
                <li key={email} className="flex min-w-0 items-center gap-2 text-paragraph-sm">
                  <RiMailLine className="size-4 shrink-0 text-text-soft-400" aria-hidden="true" />
                  <a href={`mailto:${email}`} className="truncate text-text-strong-950 hover:underline">{email}</a>
                  {email === p?.outreachEmail && (p.emailVerified
                    ? <span className="inline-flex shrink-0 items-center gap-0.5 text-label-xs text-success-base"><RiCheckLine className="size-3.5" aria-hidden="true" />Verified</span>
                    : <span className="shrink-0 text-label-xs text-text-soft-400">Outreach</span>)}
                </li>
              ))}
              {phones.map((phone) => (
                <li key={phone} className="flex min-w-0 items-center gap-2 text-paragraph-sm">
                  <RiPhoneLine className="size-4 shrink-0 text-text-soft-400" aria-hidden="true" />
                  <a href={`tel:${phone.replace(/[^\d+]/g, "")}`} className="truncate tabular-nums text-text-strong-950 hover:underline">{phone}</a>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {shown.length > 0 && (
          <Section title="Work">
            <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-paragraph-sm">
              {shown.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-text-sub-600">{label}</dt>
                  <dd className="min-w-0 break-words text-text-strong-950">{value}</dd>
                </div>
              ))}
            </dl>
            {links.length > 0 && (
              <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1">
                {links.map((link) => (
                  <a key={link.label} href={link.href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-label-xs text-text-sub-600 hover:text-text-strong-950">
                    {link.label}<RiArrowRightUpLine className="size-3.5" aria-hidden="true" />
                  </a>
                ))}
              </div>
            )}
            {p && p.experience.length > 1 && (
              <details className="group mt-2.5">
                <summary className="cursor-pointer list-none text-label-xs text-primary-base [&::-webkit-details-marker]:hidden">
                  <span className="group-open:hidden">Show {p.experience.length} roles</span><span className="hidden group-open:inline">Hide roles</span>
                </summary>
                <ol className="mt-2 space-y-2 border-l border-stroke-soft-200 pl-3">
                  {p.experience.map((item, index) => (
                    <li key={`${item.title}-${item.company}-${index}`} className="text-paragraph-sm">
                      <p className="text-text-strong-950">{roleLabel(item)}</p>
                      {(item.period || item.location) && <p className="text-paragraph-xs text-text-sub-600">{[item.period, item.location].filter(Boolean).join(" · ")}</p>}
                    </li>
                  ))}
                </ol>
              </details>
            )}
          </Section>
        )}

        {p && p.skills.length > 0 && (
          <Section title="Skills">
            <ul className="flex flex-wrap gap-1.5">
              {p.skills.slice(0, MAX_SKILLS).map((skill) => <li key={skill} className="rounded-md bg-bg-weak-50 px-2 py-0.5 text-paragraph-xs text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200">{skill}</li>)}
              {p.skills.length > MAX_SKILLS && <li className="px-1 py-0.5 text-paragraph-xs text-text-soft-400">+{p.skills.length - MAX_SKILLS} more</li>}
            </ul>
          </Section>
        )}

        {p?.research && (
          <Section title="Research">
            {(p.research.icpFit || p.research.temperature) && (
              <p className="mb-1.5 flex flex-wrap gap-x-3 text-paragraph-xs text-text-sub-600">
                {p.research.icpFit && <span title={p.research.icpReason ?? undefined}>ICP fit <span className="text-label-xs text-text-strong-950">{p.research.icpFit}</span></span>}
                {p.research.temperature && <span>Temperature <span className="text-label-xs text-text-strong-950">{p.research.temperature}</span></span>}
              </p>
            )}
            {p.research.summary && <p className="text-paragraph-sm text-text-sub-600">{p.research.summary}</p>}
            {p.research.emailAngle && <p className="mt-1.5 text-paragraph-sm text-text-sub-600"><span className="text-label-xs text-text-strong-950">Angle:</span> {p.research.emailAngle}</p>}
          </Section>
        )}
      </FramePanel>
    </Frame>
  );
}

function Section({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <div className="px-4 py-3.5">
      {title && <h3 className="mb-2 text-label-xs text-text-soft-400">{title}</h3>}
      {children}
    </div>
  );
}

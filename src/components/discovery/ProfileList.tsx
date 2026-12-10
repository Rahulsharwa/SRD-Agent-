"use client";

import Link from "next/link";
import { useState } from "react";
import { RiExternalLinkLine, RiSearchLine } from "@remixicon/react";
import { inputClass } from "@/components/v2/controls";
import type { ExecutionMonitor } from "@/lib/discovery/execution/monitor";

type Profile = ExecutionMonitor["keywordProfiles"][number];
const PAGE = 50;

/** The people a run found: name, role and place from Google, the LinkedIn link, and the CRM record. */
export function ProfileList({ profiles, showCrm, selection }: {
  profiles: readonly Profile[];
  showCrm: boolean;
  /** SignalHire approval: which profiles may still be picked, and the picked ones. */
  selection?: { available: ReadonlySet<string>; approved: ReadonlySet<string>; chosen: readonly string[];
    disabled: boolean; onChange: (next: string[]) => void };
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const needle = query.trim().toLowerCase();
  const shown = needle ? profiles.filter((profile) => [profile.name, profile.title, profile.company, profile.location, profile.reference]
    .some((value) => value?.toLowerCase().includes(needle))) : profiles;

  return <div className="space-y-2">
    {profiles.length > 8 && <label className="relative block">
      <span className="sr-only">Search profiles</span>
      <RiSearchLine className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-text-soft-400" aria-hidden />
      <input className={inputClass + " pl-9"} type="search" placeholder="Search name, title, company or location"
        value={query} onChange={(event) => { setQuery(event.target.value); setLimit(PAGE); }} />
    </label>}
    {shown.length === 0 ? <p className="py-6 text-center text-paragraph-sm text-text-sub-600">No profiles match “{query}”.</p>
      : <ul className="divide-y divide-stroke-soft-200 rounded-lg border border-stroke-soft-200">
        {shown.slice(0, limit).map((profile) => {
          const role = profile.title && profile.company ? `${profile.title} at ${profile.company}` : profile.title ?? profile.company ?? profile.headline;
          const chosen = selection?.chosen.includes(profile.source_ref) ?? false;
          return <li key={profile.source_ref} className="flex items-start gap-3 px-3 py-2.5">
            {selection && selection.available.has(profile.source_ref) && <input type="checkbox" className="mt-1" disabled={selection.disabled}
              aria-label={`Select ${profile.name ?? profile.reference} for SignalHire`} checked={chosen}
              onChange={(event) => selection.onChange(event.target.checked
                ? [...selection.chosen, profile.source_ref] : selection.chosen.filter((id) => id !== profile.source_ref))} />}
            <div className="min-w-0 flex-1">
              <p className="truncate text-label-sm">{profile.name ?? linkedinSlug(profile.reference)}</p>
              {(role || profile.location) && <p className="text-paragraph-xs text-text-sub-600">{[role, profile.location].filter(Boolean).join(" · ")}</p>}
            </div>
            <div className="flex shrink-0 items-center gap-3 text-paragraph-xs">
              {selection?.approved.has(profile.source_ref) && <span className="text-success-dark">Approved</span>}
              <a className="inline-flex items-center gap-1 text-text-sub-600 underline-offset-4 hover:text-text-strong-950 hover:underline"
                href={profile.reference} target="_blank" rel="noreferrer" aria-label={`LinkedIn profile of ${profile.name ?? profile.reference}`}>
                LinkedIn<RiExternalLinkLine className="size-3.5" aria-hidden />
              </a>
              {showCrm && profile.crm_id && <Link className="text-primary-base underline-offset-4 hover:underline" href={`/crm/records/${profile.crm_id}`}>CRM</Link>}
            </div>
          </li>;
        })}
      </ul>}
    {shown.length > limit && <button type="button" className="text-paragraph-sm text-primary-base underline-offset-4 hover:underline"
      onClick={() => setLimit(limit + PAGE)}>Show {Math.min(PAGE, shown.length - limit)} more of {shown.length - limit}</button>}
  </div>;
}

function linkedinSlug(url: string) {
  return /linkedin\.com\/in\/([^/?#]+)/i.exec(url)?.[1] ?? url;
}

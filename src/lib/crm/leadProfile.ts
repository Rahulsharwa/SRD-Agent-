// What the lead record shows about the person beyond the conversation: the
// SignalHire profile Lead Discovery found and the research agent's verdict.
// Pure and client-safe: the workspace query reads the rows, this shapes them.

import type { Enrichment, ExperienceEntry } from "@/lib/discovery/pipeline/types";
import type { ResearchReport } from "@/lib/research/types";

export type LeadRole = { title: string; company: string; period: string | null; location: string | null };

export type LeadProfile = {
  headline: string | null;
  location: string | null;
  experienceYears: number | null;
  /** A short read of who they are: the 60-word summary, else the start of the full one. */
  summary: string | null;
  /** The whole summary, for "Show more". Null when `summary` already is all of it. */
  fullSummary: string | null;
  skills: string[];
  company: {
    name: string | null; industry: string | null; size: string | null;
    website: string | null; linkedin: string | null;
  };
  current: LeadRole | null;
  previous: LeadRole | null;
  /** Newest first, current roles included, at most `MAX_ROLES`. */
  experience: LeadRole[];
  education: string | null;
  emails: string[];
  phones: string[];
  outreachEmail: string | null;
  emailVerified: boolean | null;
  qualification: "ready" | "review" | "missing_contact" | null;
  research: {
    summary: string | null; icpFit: string | null; icpReason: string | null;
    temperature: string | null; emailAngle: string | null; researchedAt: string | null;
  } | null;
  source: { campaign: string | null; discoveredAt: string | null } | null;
};

export type LeadProfileInput = {
  discovery: {
    enrichment: Partial<Enrichment> | null; outreachEmail: string | null; verifyStatus: string | null;
    campaign: string | null; createdAt: Date | string | null;
  } | null;
  research: { report: Partial<ResearchReport> | null; researchedAt: Date | string | null } | null;
};

const MAX_ROLES = 6;
const SUMMARY_WORDS = 60;

const clean = (value: unknown): string | null => {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text : null;
};
const iso = (value: Date | string | null | undefined) => (value instanceof Date ? value.toISOString() : clean(value));

/** "2024-01-01T00:00:00+00:00" → "Jan 2024"; a year alone stays a year. */
export function monthYear(value: string | null | undefined): string | null {
  const text = clean(value);
  if (!text) return null;
  const match = /^(\d{4})(?:-(\d{2}))?/.exec(text);
  if (!match) return text;
  if (!match[2]) return match[1];
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(match[2]) - 1];
  return month ? `${month} ${match[1]}` : match[1];
}

export function period(started: string | null | undefined, ended: string | null | undefined, current: boolean): string | null {
  const from = monthYear(started);
  const to = current ? "Present" : monthYear(ended);
  if (!from && !to) return null;
  return `${from ?? "?"} – ${to ?? "?"}`;
}

/** Comma-separated skills, duplicates and blanks dropped, order kept. */
export function skillList(...lists: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const raw of (list ?? "").split(",")) {
      const skill = raw.trim();
      if (skill && !seen.has(skill.toLowerCase())) { seen.add(skill.toLowerCase()); out.push(skill); }
    }
  }
  return out;
}

/**
 * "Title at Company", unless the title already names where (SignalHire's often
 * do: "Executive Director at JLL Business Services").
 */
export function roleLabel(role: Pick<LeadRole, "title" | "company">): string {
  const title = role.title.trim();
  const company = role.company.trim();
  if (!company) return title;
  if (!title) return company;
  if (/\sat\s/i.test(title) || title.toLowerCase().includes(company.toLowerCase())) return title;
  return `${title} at ${company}`;
}

function firstWords(text: string, words: number): string {
  const parts = text.split(/\s+/);
  return parts.length <= words ? text : `${parts.slice(0, words).join(" ")}…`;
}

function role(entry: ExperienceEntry): LeadRole | null {
  const title = clean(entry.title);
  const company = clean(entry.company);
  if (!title && !company) return null;
  return { title: title ?? "", company: company ?? "", period: period(entry.started, entry.ended, entry.current), location: clean(entry.location) };
}

function distinct(values: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  return values.map(clean).filter((value): value is string => {
    if (!value || seen.has(value.toLowerCase())) return false;
    seen.add(value.toLowerCase());
    return true;
  });
}

export function buildLeadProfile(input: LeadProfileInput): LeadProfile | null {
  const discovery = input.discovery;
  const e: Partial<Enrichment> = discovery?.enrichment ?? {};
  const report = input.research?.report ?? null;
  if (!discovery && !report) return null;

  const history = (Array.isArray(e.experience_history_json) ? e.experience_history_json : [])
    .map(role).filter((item): item is LeadRole => item !== null);
  const current: LeadRole | null = clean(e.job_title) || clean(e.company_name)
    ? { title: clean(e.job_title) ?? "", company: clean(e.company_name) ?? "", period: period(e.current_job_start_date, null, true), location: clean(e.current_job_location) }
    : null;
  const previous: LeadRole | null = clean(e.last_job_title) || clean(e.last_company_name)
    ? { title: clean(e.last_job_title) ?? "", company: clean(e.last_company_name) ?? "", period: period(e.last_job_start_date, e.last_job_end_date, false), location: clean(e.last_job_location) }
    : clean(e.last_experience) ? { title: clean(e.last_experience)!.replace(/\s*\(.*\)\s*$/, ""), company: "", period: null, location: null } : null;

  const full = clean(e.summary) ?? clean(e.professional_summary);
  const short = clean(e.short_summary) ?? (full ? firstWords(full, SUMMARY_WORDS) : null);
  const verify = discovery?.verifyStatus ?? null;

  return {
    headline: clean(e.headline),
    location: clean(e.location),
    experienceYears: typeof e.experience_years === "number" ? e.experience_years : null,
    summary: short,
    fullSummary: full && full !== short ? full : null,
    skills: skillList(e.key_expertise, e.all_skills),
    company: {
      name: clean(e.company_name), industry: clean(e.company_industry),
      size: clean(e.company_size) ?? clean(e.company_staff_count),
      website: clean(e.company_website), linkedin: clean(e.company_linkedin),
    },
    current,
    previous,
    experience: history.slice(0, MAX_ROLES),
    education: clean(e.education_history),
    emails: distinct([discovery?.outreachEmail, e.email_1, e.email_2]),
    phones: distinct([e.mobile_1, e.mobile_2]),
    outreachEmail: clean(discovery?.outreachEmail),
    // Verification picks the outreach address; finished without one, none passed.
    emailVerified: verify === "done" ? Boolean(clean(discovery?.outreachEmail)) : verify === "invalid" ? false : null,
    qualification: e.qualification_status ?? null,
    research: report ? {
      summary: clean(report.summary),
      icpFit: report.icpFit?.value && report.icpFit.value !== "Unknown" ? report.icpFit.value : null,
      icpReason: clean(report.icpFit?.reason),
      temperature: report.temperature?.value && report.temperature.value !== "Unknown" ? report.temperature.value : null,
      emailAngle: clean(report.emailAngle),
      researchedAt: iso(input.research?.researchedAt),
    } : null,
    source: discovery ? { campaign: clean(discovery.campaign), discoveredAt: iso(discovery.createdAt) } : null,
  };
}

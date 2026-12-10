// Pure half of phase 2: SignalHire's Person API answer → the campaign's Enrichment shape.
// The request itself lives in signalhire.server.ts.
import { z } from "zod";
import type { Enrichment, ExperienceEntry } from "./types";

const text = z.union([z.string(), z.number()]).nullish().transform((value) => value == null ? "" : String(value));
const contact = z.object({ type: text, value: text, rating: text.optional(), subType: text.optional() }).passthrough();
const experience = z.object({
  position: text.optional(), company: text.optional(), location: text.optional(), current: z.boolean().nullish(),
  started: text.optional(), ended: text.optional(), summary: text.optional(), companyUrl: text.optional(),
  companySize: text.optional(), staffCount: text.optional(), industry: text.optional(), website: text.optional(),
}).passthrough();
const education = z.object({
  university: text.optional(), faculty: text.optional(), degree: z.array(text).nullish(), startedYear: text.optional(), endedYear: text.optional(),
}).passthrough();

export const signalHireCandidate = z.object({
  uid: text.optional(), fullName: text.optional(), headLine: text.optional(), summary: text.optional(),
  locations: z.array(z.object({ name: text }).passthrough()).nullish(),
  skills: z.array(text).nullish(),
  contacts: z.array(contact).nullish(),
  social: z.array(z.object({ type: text, link: text }).passthrough()).nullish(),
  experience: z.array(experience).nullish(),
  education: z.array(education).nullish(),
}).passthrough();
export type SignalHireCandidate = z.infer<typeof signalHireCandidate>;

export const signalHireRow = z.object({ item: text, status: text, candidate: signalHireCandidate.nullish() }).passthrough();
export const signalHireResponse = z.array(signalHireRow);
export type SignalHireRow = z.infer<typeof signalHireRow>;

/** SignalHire writes "n/a" for unknown values. */
export const clean = (value: string | undefined | null, limit = 500) => {
  const trimmed = (value ?? "").replace(/\s+/g, " ").trim();
  return /^(n\/a|null|undefined|-)$/i.test(trimmed) ? "" : trimmed.slice(0, limit);
};

const rating = (value: string | undefined) => {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
};

/** Work emails first, then by SignalHire's rating; duplicates removed. */
export function orderedEmails(contacts: SignalHireCandidate["contacts"]) {
  const emails = (contacts ?? []).filter((item) => item.type.toLowerCase() === "email" && /@/.test(item.value))
    .map((item, index) => ({ value: item.value.trim().toLowerCase(), work: /work/i.test(item.subType ?? "") ? 0 : 1, rating: rating(item.rating), index }))
    .sort((a, b) => a.work - b.work || b.rating - a.rating || a.index - b.index);
  return [...new Set(emails.map(({ value }) => value))];
}

/** Mobile numbers first, then by rating. */
export function orderedPhones(contacts: SignalHireCandidate["contacts"]) {
  const phones = (contacts ?? []).filter((item) => item.type.toLowerCase() === "phone" && /\d/.test(item.value))
    .map((item, index) => ({ value: item.value.trim(), mobile: /mobile|personal/i.test(item.subType ?? "") ? 0 : 1, rating: rating(item.rating), index }))
    .sort((a, b) => a.mobile - b.mobile || b.rating - a.rating || a.index - b.index);
  return [...new Set(phones.map(({ value }) => value))];
}

const span = (start: string, end: string, current?: boolean | null) => {
  const from = clean(start);
  const to = current ? "present" : clean(end);
  return from || to ? ` (${[from, to].filter(Boolean).join(" – ")})` : "";
};

const role = (title: string, company: string) => [clean(title), clean(company)].filter(Boolean).join(" at ");

export function structureCandidate(row: SignalHireRow, options: { creditsLeft: number | null; now?: Date }): Enrichment {
  const candidate = row.candidate ?? {};
  const jobs = candidate.experience ?? [];
  const current = jobs.find((job) => job.current) ?? jobs[0];
  const previous = jobs.find((job) => job !== current);
  const emails = orderedEmails(candidate.contacts);
  const phones = orderedPhones(candidate.contacts);
  const linkedin = (candidate.social ?? []).find((item) => /^(li|linkedin)$/i.test(item.type))?.link || row.item;
  const companyLinkedin = [current?.companyUrl].map((url) => clean(url)).find((url) => /linkedin\.com\/company\//i.test(url)) ?? "";
  const skills = (candidate.skills ?? []).map((skill) => clean(skill, 60)).filter(Boolean);
  const history: ExperienceEntry[] = jobs.slice(0, 10).map((job) => ({
    title: clean(job.position, 160), company: clean(job.company, 160), started: clean(job.started, 40),
    ended: clean(job.ended, 40), current: Boolean(job.current),
  }));
  const educationHistory = (candidate.education ?? []).slice(0, 5).map((school) => {
    const degree = [...(school.degree ?? []).map((part) => clean(part)), clean(school.faculty)].filter(Boolean).join(", ");
    return [degree, clean(school.university)].filter(Boolean).join(" — ") + span(school.startedYear ?? "", school.endedYear ?? "");
  }).filter((line) => line.trim()).join("; ");
  const jobTitle = clean(current?.position, 200);
  const companyName = clean(current?.company, 200);

  const enrichment: Enrichment = {
    person_name: clean(candidate.fullName, 200),
    linkedin_url: clean(linkedin, 300),
    location: clean(candidate.locations?.[0]?.name, 200),
    headline: clean(candidate.headLine, 300),
    source_uid: clean(candidate.uid, 100),
    job_title: jobTitle,
    company_name: companyName,
    company_website: clean(current?.website, 300),
    company_linkedin: companyLinkedin,
    company_industry: clean(current?.industry, 200),
    company_size: clean(current?.companySize, 60) || clean(current?.staffCount, 60),
    current_job_start_date: clean(current?.started, 40),
    email_1: emails[0] ?? "",
    email_2: emails[1] ?? "",
    mobile_1: phones[0] ?? "",
    mobile_2: phones[1] ?? "",
    total_emails: emails.length,
    total_mobiles: phones.length,
    professional_summary: clean(candidate.summary, 2000) || clean(current?.summary, 2000),
    key_expertise: skills.slice(0, 10).join(", "),
    last_experience: previous ? role(previous.position ?? "", previous.company ?? "") + span(previous.started ?? "", previous.ended ?? "", previous.current) : "",
    experience_history_json: history,
    education_history: educationHistory,
    research_hook: "",
    contact_status: emails.length && phones.length ? "contacts_found" : emails.length ? "email_only" : phones.length ? "phone_only" : "no_contacts",
    enriched_at: (options.now ?? new Date()).toISOString(),
    credits_left: options.creditsLeft,
  };
  enrichment.research_hook = researchHook(enrichment);
  return enrichment;
}

/** One concrete, checkable opener for the researcher: the newest fact in the profile. */
export function researchHook(lead: Pick<Enrichment, "job_title" | "company_name" | "current_job_start_date" | "last_experience" | "headline" | "key_expertise">) {
  const current = role(lead.job_title, lead.company_name);
  if (current && lead.current_job_start_date) return `${current} since ${lead.current_job_start_date}` + (lead.last_experience ? `, previously ${lead.last_experience.replace(/ \(.*\)$/, "")}` : "");
  if (current && lead.last_experience) return `${current}, previously ${lead.last_experience.replace(/ \(.*\)$/, "")}`;
  if (lead.headline) return lead.headline;
  if (current) return current + (lead.key_expertise ? ` · ${lead.key_expertise.split(", ").slice(0, 3).join(", ")}` : "");
  return "";
}

/** `X-Credits-Left` as a number, or null when absent. */
export function creditsLeftHeader(value: string | null) {
  if (value == null || value.trim() === "") return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The candidate's row for the URL we sent; SignalHire may normalise the URL it echoes back. */
export function rowFor(rows: SignalHireRow[], url: string) {
  const key = (value: string) => {
    const slug = /linkedin\.com\/in\/([^/?#]+)/i.exec(value)?.[1];
    return slug ? decodeURIComponent(slug).toLowerCase() : value.trim().toLowerCase();
  };
  return rows.find((row) => key(row.item) === key(url)) ?? (rows.length === 1 ? rows[0] : undefined);
}

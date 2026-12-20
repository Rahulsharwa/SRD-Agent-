// Pure half of phase 2: SignalHire's Person API answer → the campaign's Enrichment shape.
// The request itself lives in signalhire.server.ts.
import { z } from "zod";
import type { Enrichment, ExperienceEntry, QualificationStatus } from "./types";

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
  uid: text.optional(), fullName: text.optional(), headLine: text.optional(), headline: text.optional(), summary: text.optional(),
  experienceYears: z.union([z.number(), z.string()]).nullish(),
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

/** "2023-03-01T00:00:00+00:00" → "2023-03-01"; partial dates ("2023-03") stay as SignalHire gave them. */
export const day = (value: string | undefined | null) => {
  const text = clean(value, 40);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : text;
};
const dateScore = (value: string | undefined | null) => {
  const time = Date.parse(clean(value, 40));
  return Number.isFinite(time) ? time : 0;
};
type Job = NonNullable<SignalHireCandidate["experience"]>[number];
const companyLinkedinOf = (job: Job | undefined) => [job?.companyUrl].map((url) => clean(url, 300)).find((url) => /linkedin\.com\/company\//i.test(url)) ?? "";
const words = (text: string, count: number) => text.split(/\s+/).slice(0, count).join(" ");

/** Every role as one block: "1. Title / Company: … / Period: … to … / Location: … / Summary: …". */
export function experienceHistoryText(history: ExperienceEntry[]) {
  return history.map((job, index) => [
    `${index + 1}. ${job.title || "Unknown"}`,
    `Company: ${job.company || "Unknown"}`,
    `Period: ${job.started || "Unknown"} to ${job.current ? "Present" : job.ended || "Unknown"}`,
    job.location ? `Location: ${job.location}` : "",
    job.summary ? `Summary: ${job.summary}` : "",
  ].filter(Boolean).join("\n")).join("\n\n");
}

/** Ready: exactly one current role and an email. Review: no or several current roles (no primary employer to assume). */
export function qualificationStatus(currentRoles: number, emails: number): QualificationStatus {
  if (currentRoles !== 1) return "review";
  return emails ? "ready" : "missing_contact";
}

export function structureCandidate(row: SignalHireRow, options: { creditsLeft: number | null; now?: Date }): Enrichment {
  const candidate = row.candidate ?? {};
  const jobs = candidate.experience ?? [];
  const currentRoles = jobs.filter((job) => job.current).sort((a, b) => dateScore(b.started) - dateScore(a.started));
  const previousRoles = jobs.filter((job) => !job.current)
    .sort((a, b) => dateScore(b.ended || b.started) - dateScore(a.ended || a.started) || dateScore(b.started) - dateScore(a.started));
  const current = currentRoles[0] ?? jobs[0];
  const previous = previousRoles.find((job) => job !== current);
  const emails = orderedEmails(candidate.contacts);
  const phones = orderedPhones(candidate.contacts);
  const linkedin = (candidate.social ?? []).find((item) => /^(li|linkedin)$/i.test(item.type))?.link || row.item;
  const skills = [...new Set((candidate.skills ?? []).map((skill) => clean(skill, 60)).filter(Boolean))];
  const ordered = [...jobs].sort((a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current)) || dateScore(b.started) - dateScore(a.started));
  const history: ExperienceEntry[] = ordered.slice(0, 30).map((job) => ({
    title: clean(job.position, 160), company: clean(job.company, 160), started: day(job.started),
    ended: day(job.ended), current: Boolean(job.current),
    industry: clean(job.industry, 160), location: clean(job.location, 160), summary: clean(job.summary, 1000),
    company_website: clean(job.website, 300), company_linkedin: companyLinkedinOf(job), company_size: clean(job.companySize, 60) || clean(job.staffCount, 60),
  }));
  const educationHistory = (candidate.education ?? []).slice(0, 5).map((school) => {
    const degree = [...(school.degree ?? []).map((part) => clean(part)), clean(school.faculty)].filter(Boolean).join(", ");
    return [degree, clean(school.university)].filter(Boolean).join(" — ") + span(school.startedYear ?? "", school.endedYear ?? "");
  }).filter((line) => line.trim()).join("; ");
  const jobTitle = clean(current?.position, 200);
  const companyName = clean(current?.company, 200);
  const headline = clean(candidate.headLine, 300) || clean(candidate.headline, 300);
  const summary = clean(candidate.summary, 5000);
  const years = Number.parseFloat(String(candidate.experienceYears ?? ""));

  const enrichment: Enrichment = {
    person_name: clean(candidate.fullName, 200),
    linkedin_url: clean(linkedin, 300),
    location: clean(candidate.locations?.[0]?.name, 200),
    headline,
    source_uid: clean(candidate.uid, 100),
    job_title: jobTitle,
    company_name: companyName,
    company_website: clean(current?.website, 300),
    company_linkedin: companyLinkedinOf(current),
    company_industry: clean(current?.industry, 200),
    company_size: clean(current?.companySize, 60) || clean(current?.staffCount, 60),
    current_job_start_date: day(current?.started),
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

    experience_years: Number.isFinite(years) ? years : null,
    company_staff_count: clean(current?.staffCount, 60),
    current_job_location: clean(current?.location, 200),
    current_job_summary: clean(current?.summary, 2000),
    current_experience: [jobTitle, companyName].filter(Boolean).join(" | "),
    last_job_title: clean(previous?.position, 200),
    last_company_name: clean(previous?.company, 200),
    last_company_website: clean(previous?.website, 300),
    last_company_linkedin: companyLinkedinOf(previous),
    last_company_industry: clean(previous?.industry, 200),
    last_job_location: clean(previous?.location, 200),
    last_job_start_date: day(previous?.started),
    last_job_end_date: day(previous?.ended),
    last_job_summary: clean(previous?.summary, 2000),
    summary,
    short_summary: summary ? words(summary, 60) : headline,
    all_skills: skills.join(", "),
    total_positions: jobs.length,
    current_positions: currentRoles.length,
    previous_positions: previousRoles.length,
    experience_history: experienceHistoryText(history),
    qualification_status: qualificationStatus(currentRoles.length, emails.length),
    data_source: "SignalHire",
    source_status: clean(row.status, 60),
    raw: row.candidate ?? null,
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

import { createHash } from "node:crypto";
import { z } from "zod";
import { profileIdentity } from "./config";
import { countryCodeFor, countryName, type KeywordSpec } from "./keyword";

export function serpRequest(spec: KeywordSpec, page: number) {
  const country = countryCodeFor(spec.countryCode);
  if (!country || !spec.industry.trim() || !spec.position.trim() || !Number.isSafeInteger(page) || page < 1) {
    throw new Error("Enter an industry, position, supported country and positive page number.");
  }
  const terms = [spec.industry, spec.position, countryName(country)].join(" ").replace(/\s+/g, " ").trim();
  // The actor accepts "10" as its smallest limit. Processing uses local chunks.
  return { country, cr: "country" + country, gl: country, include_merged: false, keyword: "site:linkedin.com/in " + terms, limit: "10", page };
}

const dataset = z.array(z.object({
  page_number: z.union([z.number().int(), z.literal("all")]).optional(),
  search_term: z.string().optional(),
  results: z.array(z.unknown()),
  next_page: z.number().int().positive().nullable().optional(),
}));
const resultItem = z.object({ url: z.string(), sponsored: z.boolean().optional(), title: z.string().optional(), description: z.string().optional() });

/** What Google's snippet tells us about a LinkedIn profile. Every field is optional except the URL. */
export type SerpProfile = {
  profileUrl: string;
  name: string | null;
  headline: string | null;
  jobTitle: string | null;
  company: string | null;
  location: string | null;
};

const squash = (value: string) => value.replace(/\s+/g, " ").trim();

/**
 * Splits a LinkedIn result's Google title ("Name - Headline | LinkedIn") and
 * snippet into name, headline, job title, company and location. Location is
 * only taken when the snippet states it ("Location: …", or a place ending in
 * the searched country); otherwise it stays null rather than guessed.
 */
export function profileDetails(profileUrl: string, title = "", description = "", country?: string): SerpProfile {
  const cleanTitle = squash(title).replace(/\s*[|\-–—]\s*LinkedIn\s*$/i, "").replace(/\s*\.{3}$/, "");
  const dash = cleanTitle.search(/\s[-–—|]\s/);
  const name = squash(dash > 0 ? cleanTitle.slice(0, dash) : cleanTitle) || null;
  const headline = dash > 0 ? squash(cleanTitle.slice(dash + 3)) || null : null;
  let jobTitle: string | null = null;
  let company: string | null = null;
  const text = squash(description);
  if (headline) {
    const parts = headline.split(/\s[|•·]\s|\s[-–—]\s/).map(squash).filter(Boolean);
    const at = /^(.*?)\s+(?:at|@)\s+(.+)$/i.exec(parts[0] ?? "");
    jobTitle = (at ? at[1] : parts[0]) || null;
    // "Title at Company", else the snippet's "Experience: Company", else LinkedIn's usual
    // "Name - Title - Company" title. A cut-off ("…") or sentence-long part is not a company.
    const experience = /Experience:\s*([^·|]+?)(?:\s*[·|]|\.\s|$)/i.exec(text)?.[1];
    const cutOff = /(\.{3}|…)\s*$/.test(squash(title)) && parts.length === 2;
    const candidate = at?.[2] ?? experience ?? (cutOff ? undefined : parts[1]);
    company = candidate && candidate.length <= 80 && !/(\.{3}|…)$/.test(candidate) ? squash(candidate) : null;
  }
  let location = /Location:\s*([^·|]+?)(?:\s*[·|]|\.\s|$)/i.exec(text)?.[1] ?? null;
  if (!location && country) {
    const escaped = country.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    location = new RegExp("((?:[\\p{Lu}][\\p{L}.'’-]*(?:\\s[\\p{Lu}][\\p{L}.'’-]*)*,\\s*){1,2}" + escaped + ")\\b", "u").exec(text)?.[1] ?? null;
  }
  return { profileUrl, name, headline, jobTitle, company, location: location ? squash(location) : null };
}

export function parseSerpPage(raw: unknown, page: number, country?: string) {
  const parsed = dataset.safeParse(raw);
  if (!parsed.success) return { state: "hold", reason: "malformed_response" } as const;
  const rows = parsed.data.filter((row) => row.page_number !== "all");
  if (rows.length === 0) return { state: "hold", reason: "empty_response" } as const;
  if (rows.length !== 1 || (rows[0].page_number !== undefined && rows[0].page_number !== page)) {
    return { state: "hold", reason: "unexpected_page" } as const;
  }
  const row = rows[0];
  // Past the last page the actor still answers for the page it was asked
  // (page_number, search_term) but with no results and no next_page: Google
  // has run out, as n8n's loop ended. A row without that echo proves nothing.
  if (row.next_page === undefined && row.results.length === 0 && row.page_number === page && row.search_term) {
    row.next_page = null;
  }
  if (row.next_page !== null && row.next_page !== page + 1) {
    return { state: "hold", reason: row.next_page === undefined ? "exhaustion_unknown" : "unexpected_next_page" } as const;
  }
  const profiles: string[] = [];
  const people: SerpProfile[] = [];
  const signatureItems: string[] = [];
  let invalid = 0;
  let sponsored = 0;
  for (const item of row.results) {
    const parsedItem = resultItem.safeParse(item);
    if (parsedItem.success && parsedItem.data.sponsored) {
      sponsored++;
      continue;
    }
    const url = parsedItem.success ? parsedItem.data.url : "";
    const identity = profileIdentity(url);
    signatureItems.push(identity ?? url);
    if (identity) {
      const profileUrl = "https://www.linkedin.com/in/" + encodeURIComponent(identity);
      profiles.push(profileUrl);
      if (parsedItem.success) people.push(profileDetails(profileUrl, parsedItem.data.title, parsedItem.data.description, country));
    } else invalid++;
  }
  return { state: "covered", profiles, people, returned: row.results.length, eligible: profiles.length, invalid, sponsored,
    next: row.next_page, signature: createHash("sha256").update(JSON.stringify(signatureItems.sort())).digest("hex") } as const;
}

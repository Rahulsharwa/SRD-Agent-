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
  results: z.array(z.unknown()),
  next_page: z.number().int().positive().nullable().optional(),
}));
const resultItem = z.object({ url: z.string(), sponsored: z.boolean().optional() });

export function parseSerpPage(raw: unknown, page: number) {
  const parsed = dataset.safeParse(raw);
  if (!parsed.success) return { state: "hold", reason: "malformed_response" } as const;
  const rows = parsed.data.filter((row) => row.page_number !== "all");
  if (rows.length === 0) return { state: "hold", reason: "empty_response" } as const;
  if (rows.length !== 1 || (rows[0].page_number !== undefined && rows[0].page_number !== page)) {
    return { state: "hold", reason: "unexpected_page" } as const;
  }
  const row = rows[0];
  if (row.next_page !== null && row.next_page !== page + 1) {
    return { state: "hold", reason: row.next_page === undefined ? "exhaustion_unknown" : "unexpected_next_page" } as const;
  }
  const profiles: string[] = [];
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
    if (identity) profiles.push("https://www.linkedin.com/in/" + encodeURIComponent(identity));
    else invalid++;
  }
  return { state: "covered", profiles, returned: row.results.length, eligible: profiles.length, invalid, sponsored,
    next: row.next_page, signature: createHash("sha256").update(JSON.stringify(signatureItems.sort())).digest("hex") } as const;
}

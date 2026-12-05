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
  // The actor exposes ten as its smallest request. Smaller approved limits
  // are applied when accepting organic results from that one page.
  return { country, cr: "country" + country, gl: country, include_merged: false, keyword: "site:linkedin.com/in " + terms, limit: "10", page };
}

const dataset = z.array(z.object({
  page_number: z.union([z.number().int(), z.literal("all")]).optional(),
  results: z.array(z.object({ url: z.string(), sponsored: z.boolean().optional() })),
  next_page: z.number().int().positive().nullable().optional(),
}));
export function parseSerpPage(raw: unknown, page: number, limit: number) {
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
  const organic = row.results.filter((entry) => !entry.sponsored);
  const profiles = organic.slice(0, limit).flatMap(({ url }) => {
    const identity = profileIdentity(url);
    return identity ? ["https://www.linkedin.com/in/" + encodeURIComponent(identity)] : [];
  });
  return { state: "covered", profiles, returned: row.results.length, eligible: profiles.length,
    next: row.next_page, signature: createHash("sha256").update(JSON.stringify(organic.map(({ url }) => profileIdentity(url) ?? url).sort())).digest("hex") } as const;
}

/**
 * How far one keyword of an AI Keyword Discovery run goes. Client-safe (the
 * editor and the run panel show the same numbers the runner uses).
 *
 * "Pages per keyword" is a promise of NEW people: N pages = N × 10 new
 * profiles, because Google shows 10 results a page. People an earlier run or
 * campaign already found are not counted, so the runner searches further
 * pages to make up for them. It stops at the first of: the target is saved,
 * Google has no more results, the spending cap, or SEARCH_PAGE_FACTOR × N
 * pages searched (the safety stop when most results are repeats).
 */
export const GOOGLE_PAGE_PROFILES = 10;
export const SEARCH_PAGE_FACTOR = 3;

/** New profiles to save for a keyword: pages × 10, lowered by "Profiles per keyword" when that is set (0 = not set). */
export function keywordTarget(maxPages: number, profileCap?: number | null) {
  const target = maxPages * GOOGLE_PAGE_PROFILES;
  return profileCap && profileCap > 0 ? Math.min(profileCap, target) : target;
}

/** The most Google pages one keyword may search before it stops short of its target. */
export const searchPageCeiling = (maxPages: number) => maxPages * SEARCH_PAGE_FACTOR;

/** Why a keyword that reached its target stopped: its own page target, or the lower "Profiles per keyword". */
export const targetReason = (maxPages: number, profileCap?: number | null) =>
  profileCap && profileCap > 0 && profileCap < maxPages * GOOGLE_PAGE_PROFILES ? "profile_limit" : "target_reached";

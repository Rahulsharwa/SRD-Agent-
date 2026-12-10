import "server-only";

import { countryName } from "../keyword";
import { apifySerpAdapter, SerpProviderError, type SerpTransport } from "../serp-apify";
import { serpRequest } from "../serp";
import type { KeywordPage } from "./keyword-provider";
import type { DiscoveryAdapter, ProviderOperation, ProviderOutcome } from "./provider";

/**
 * The live AI Keyword Discovery provider: one Google results page per call
 * from Apify's `scraperlink~google-search-results-serp-scraper`, exactly the
 * request the n8n workflow sends (site:linkedin.com/in <industry> <position>
 * <country>, limit "10", page N).
 *
 * The actor costs $0.50 per 1,000 result pages ($0.0005 a page, Dec 2026).
 * Each page is reserved at LIVE_PAGE_ESTIMATE_MICROS and Apify is told never
 * to charge more than that for the run (maxTotalChargeUsd); the real
 * `usageTotalUsd` is what gets settled.
 */
export const LIVE_PAGE_ESTIMATE_MICROS = 5_000; // $0.005: ten times the listed price
/** The listed price of one result page. Apify posts a run's charge a moment after it finishes, so a run
 * that reads $0 at that moment is settled at this price instead of free. */
export const LIVE_PAGE_PRICE_MICROS = 500;
const WAIT_FOR_FINISH_SECS = 30;
const FINISHED_FAILED = ["FAILED", "ABORTED", "TIMED-OUT"];

const fetchTransport: SerpTransport = (input, init) => fetch(input, init);

export function liveKeywordAdapter(token: string, transport: SerpTransport = fetchTransport): DiscoveryAdapter<KeywordPage> {
  const apify = apifySerpAdapter(token, transport);
  const micros = (usd: number | undefined) => usd === undefined ? null : Math.round(usd * 1_000_000);
  const charged = (usd: number | undefined) => Math.min(LIVE_PAGE_ESTIMATE_MICROS, Math.max(micros(usd) ?? 0, LIVE_PAGE_PRICE_MICROS));

  async function status({ providerRef }: ProviderOperation): Promise<ProviderOutcome> {
    // No run id means the submission never reached Apify (or its answer was lost before a run id came back):
    // nothing was charged that we can see, so the page fails and can be retried.
    if (!providerRef) return { state: "failed", actualMicros: 0 };
    const run = await apify.status(providerRef);
    const actualMicros = micros(run.usageTotalUsd);
    if (run.status === "SUCCEEDED") return { state: "complete", providerRef, actualMicros: charged(run.usageTotalUsd) };
    if (FINISHED_FAILED.includes(run.status)) return { state: "failed", providerRef, actualMicros: actualMicros ?? 0 };
    return { state: "pending", providerRef };
  }

  return {
    name: "apify-serp",
    estimate: () => LIVE_PAGE_ESTIMATE_MICROS,
    async submit({ candidate }) {
      const work = candidate.keyword!;
      try {
        const run = await apify.submit(serpRequest(work.spec, work.page), LIVE_PAGE_ESTIMATE_MICROS, WAIT_FOR_FINISH_SECS);
        const actualMicros = micros(run.usageTotalUsd);
        if (run.status === "SUCCEEDED") return { state: "complete", providerRef: run.id, actualMicros: charged(run.usageTotalUsd) };
        if (FINISHED_FAILED.includes(run.status)) return { state: "failed", providerRef: run.id, actualMicros: actualMicros ?? 0 };
        return { state: "pending", providerRef: run.id };
      } catch (error) {
        // A refused request (rate limit, bad input, no credit) created no run.
        if (error instanceof SerpProviderError && error.reason !== "submission_unknown") return { state: "failed", actualMicros: 0 };
        throw error;
      }
    },
    status,
    reconcile: status,
    async results({ candidate, providerRef }) {
      const run = await apify.status(providerRef!);
      if (!run.defaultDatasetId) return { state: "hold", reason: "missing_dataset" };
      const work = candidate.keyword!;
      return apify.results(run.defaultDatasetId, work.page, countryName(work.spec.countryCode));
    },
    normalize: (page) => ({ keywordResult: page }),
  };
}

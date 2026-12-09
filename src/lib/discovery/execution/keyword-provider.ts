import "server-only";

import { createHash } from "node:crypto";
import { apifySerpAdapter, SerpProviderError, type SerpTransport } from "../serp-apify";
import { parseSerpPage, serpRequest } from "../serp";
import type { DiscoveryAdapter, ProviderOperation } from "./provider";

export type KeywordPage = ReturnType<typeof parseSerpPage> | { state: "hold"; reason: "missing_dataset" };
const estimateMicros = 250_000;

// The run identifier carries the page number, so fixture recovery works after a restart.
const fixtureTransport: SerpTransport = async (input, init) => {
  const { pathname } = new URL(String(input));
  if (pathname.endsWith("/runs") && init?.method === "POST") {
    const { page, keyword } = JSON.parse(String(init.body)) as ReturnType<typeof serpRequest>;
    return Response.json({ data: { id: "Fixture" + page + "Q" + createHash("sha256").update(keyword).digest("hex").slice(0, 12), status: "RUNNING" } });
  }
  const match = /\/(actor-runs|datasets)\/(Fixture(\d+)(?:Q[0-9a-f]+)?)(\/items)?$/.exec(pathname);
  if (!match) return new Response(null, { status: 404 });
  const runId = match[2];
  const page = Number(match[3]);
  if (match[1] === "actor-runs") return Response.json({ data: {
    id: runId, status: "SUCCEEDED", defaultDatasetId: runId, usageTotalUsd: 0.125,
  } });
  const results = page <= 2 ? Array.from({ length: runId.includes("Q") ? 10 : 1 }, (_, index) => ({
    url: runId.includes("Q") ? `https://www.linkedin.com/in/agentsdr-serp-${runId.toLowerCase()}-${index + 1}`
      : "https://www.linkedin.com/in/agentsdr-serp-fixture-" + page,
  })) : [];
  return Response.json([{ page_number: page, results, next_page: page < 3 ? page + 1 : null }]);
};

export function keywordFixtureAdapter(transport: SerpTransport = fixtureTransport): DiscoveryAdapter<KeywordPage> {
  const adapter = apifySerpAdapter("fixture", transport);
  const status = async ({ providerRef }: ProviderOperation) => {
    if (!providerRef) return { state: "pending" } as const;
    const run = await adapter.status(providerRef);
    const actualMicros = run.usageTotalUsd === undefined ? null : Math.round(run.usageTotalUsd * 1_000_000);
    if (run.status === "SUCCEEDED") return { state: "complete", providerRef, actualMicros } as const;
    if (["FAILED", "ABORTED", "TIMED-OUT"].includes(run.status) && actualMicros !== null) {
      return { state: "failed", providerRef, actualMicros } as const;
    }
    return { state: "pending", providerRef } as const;
  };
  return {
    name: "discovery-fixture",
    estimate: () => estimateMicros,
    async submit({ candidate }) {
      const work = candidate.keyword!;
      try {
        const run = await adapter.submit(serpRequest(work.spec, work.page), estimateMicros);
        return { state: "pending", providerRef: run.id };
      } catch (error) {
        if (error instanceof SerpProviderError && error.reason === "rate_limit") return { state: "failed", actualMicros: 0 };
        throw error;
      }
    },
    status,
    reconcile: status,
    async results({ candidate, providerRef }) {
      const run = await adapter.status(providerRef!);
      if (!run.defaultDatasetId) return { state: "hold", reason: "missing_dataset" };
      return adapter.results(run.defaultDatasetId, candidate.keyword!.page);
    },
    normalize: (page) => ({ keywordResult: page }),
  };
}

export const mockKeywordProvider = keywordFixtureAdapter();

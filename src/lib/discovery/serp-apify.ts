import "server-only";

import { z } from "zod";
import { parseSerpPage, serpRequest } from "./serp";

const actor = "scraperlink~google-search-results-serp-scraper";
const runEnvelope = z.object({ data: z.object({
  id: z.string().regex(/^[a-zA-Z0-9]+$/),
  status: z.string(),
  defaultDatasetId: z.string().regex(/^[a-zA-Z0-9]+$/).optional(),
  usageTotalUsd: z.number().nonnegative().optional(),
}) });

export class SerpProviderError extends Error {
  constructor(readonly reason: "rate_limit" | "submission_unknown" | "provider_error", readonly status?: number) {
    super(reason);
  }
}

export type SerpTransport = (input: string, init: RequestInit) => Promise<Response>;

/** Explicitly injected transport keeps this adapter out of paid execution until the controller is connected. */
export function apifySerpAdapter(token: string, transport: SerpTransport) {
  if (!token || /[\r\n]/.test(token)) throw new Error("Invalid server-side Apify credential.");
  async function request(path: string, body?: object, timeoutMs = 20000) {
    const response = await transport("https://api.apify.com/v2/" + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: "Bearer " + token, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new SerpProviderError(response.status === 429 ? "rate_limit" : "provider_error", response.status);
    return response.json() as Promise<unknown>;
  }
  const identifier = (value: string) => z.string().regex(/^[a-zA-Z0-9]+$/).parse(value);
  return {
    /** Starts the actor; with `waitForFinishSecs` Apify holds the reply until the run ends (at most that long), as run-sync does. */
    async submit(input: ReturnType<typeof serpRequest>, approvedCapMicros: number, waitForFinishSecs = 0) {
      if (!Number.isSafeInteger(approvedCapMicros) || approvedCapMicros <= 0) throw new Error("A positive authorized charge cap is required.");
      const wait = Math.max(0, Math.min(60, Math.floor(waitForFinishSecs)));
      try {
        return runEnvelope.parse(await request("acts/" + actor + "/runs?maxTotalChargeUsd=" + (approvedCapMicros / 1000000) + (wait ? "&waitForFinish=" + wait : ""),
          input, 20000 + wait * 1000)).data;
      } catch (error) {
        if (error instanceof SerpProviderError && error.status && error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
        throw new SerpProviderError("submission_unknown");
      }
    },
    async status(runId: string) {
      return runEnvelope.parse(await request("actor-runs/" + identifier(runId))).data;
    },
    async results(datasetId: string, page: number, country?: string) {
      return parseSerpPage(await request("datasets/" + identifier(datasetId) + "/items"), page, country);
    },
  };
}

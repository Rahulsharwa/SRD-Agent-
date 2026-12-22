import "server-only";

import { ApiBudgetExceeded } from "@/lib/api-usage/budgets";
import { trackApiRequest } from "@/lib/api-usage/track";
import { loadProviderConnection } from "@/lib/v2/provider-config";
import { creditsLeftHeader, rowFor, signalHireResponse, type SignalHireRow } from "./signalhire";

export const SIGNALHIRE_SEARCH_URL = "https://www.signalhire.com/api/v1/candidate/search";

export type SignalHireAnswer =
  | { kind: "row"; row: SignalHireRow; creditsLeft: number | null }
  | { kind: "missing_row"; creditsLeft: number | null }
  | { kind: "not_connected" }
  | { kind: "rejected"; status: number }
  | { kind: "rate_limited" }
  | { kind: "budget" }
  | { kind: "error"; message: string };

/**
 * One LinkedIn profile → SignalHire's Person API, instant mode
 * (`withoutWaterfall`, no callback): contacts SignalHire already has, answered
 * in the response. About one credit per matched profile.
 */
export async function lookUpProfile(linkedinUrl: string): Promise<SignalHireAnswer> {
  const connection = await loadProviderConnection("signalhire");
  if (!connection?.secret) return { kind: "not_connected" };
  let response: Response;
  try {
    response = await trackApiRequest("signalhire", "enrich_discovery_lead", () => fetch(SIGNALHIRE_SEARCH_URL, {
      method: "POST",
      headers: { apikey: connection.secret, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ items: [linkedinUrl], withoutWaterfall: true }),
      signal: AbortSignal.timeout(30_000), cache: "no-store", redirect: "error",
    }), async (answer) => {
      const parsed = signalHireResponse.safeParse(await answer.clone().json().catch(() => null));
      const matched = parsed.success ? parsed.data.filter((row) => row.status === "success" && row.candidate).length : null;
      return { credits: matched === null ? null : String(matched), providerError: !parsed.success };
    }, { paid: true });
  } catch (error) {
    if (error instanceof ApiBudgetExceeded) return { kind: "budget" };
    return { kind: "error", message: error instanceof Error && error.name === "TimeoutError" ? "SignalHire timed out." : "SignalHire could not be reached." };
  }
  if (response.status === 429) { await response.body?.cancel().catch(() => {}); return { kind: "rate_limited" }; }
  if (response.status === 401 || response.status === 403 || response.status === 402) {
    await response.body?.cancel().catch(() => {});
    return { kind: "rejected", status: response.status };
  }
  if (!response.ok) { await response.body?.cancel().catch(() => {}); return { kind: "error", message: `SignalHire returned HTTP ${response.status}.` }; }
  const creditsLeft = creditsLeftHeader(response.headers.get("X-Credits-Left"));
  const parsed = signalHireResponse.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return { kind: "error", message: "SignalHire returned an unexpected response." };
  const row = rowFor(parsed.data, linkedinUrl);
  return row ? { kind: "row", row, creditsLeft } : { kind: "missing_row", creditsLeft };
}

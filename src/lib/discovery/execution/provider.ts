import "server-only";

import type { KeywordSpec } from "../keyword";
import type { KeywordPage } from "./keyword-provider";

export type Candidate = {
  keyword?: { spec: KeywordSpec; page: number; maxPages: number; resultsPerPage: number; maxProfiles: number; maxProfilesPerKeyword?: number;
    /** This page already came back empty once and is being searched again. */
    emptyRetried?: boolean };
  keywordResult?: KeywordPage;
  professionalId?: string;
  profileUrl?: string;
  businessEmail?: { address: string; authorized: boolean };
  providerId?: { namespace: string; id: string; accountRef?: string };
};

export type FixtureBatch = {
  sourceRef: string;
  reference?: string;
  candidate: Candidate;
};

export type ProviderOperation = {
  idempotencyKey: string;
  candidate: Candidate;
  providerRef: string | null;
};

export type ProviderOutcome =
  | { state: "pending"; providerRef?: string }
  | { state: "failed" | "cancelled"; providerRef?: string; actualMicros: number }
  | { state: "complete"; providerRef: string; actualMicros: number | null };

export interface DiscoveryAdapter<Result = unknown> {
  readonly name: "discovery-fixture" | "apify-serp";
  estimate(candidate: Candidate): number | null;
  submit(operation: ProviderOperation): Promise<ProviderOutcome>;
  status(operation: ProviderOperation): Promise<ProviderOutcome>;
  results(operation: ProviderOperation): Promise<Result>;
  normalize(value: Result): Candidate;
  reconcile(operation: ProviderOperation): Promise<ProviderOutcome>;
  cancel?(operation: ProviderOperation): Promise<ProviderOutcome>;
}

/** No transport or credentials. Late stages can implement this contract with approved providers. */
export const fixtureAdapter: DiscoveryAdapter<Candidate> = {
  name: "discovery-fixture",
  estimate: () => 250_000,
  async submit({ idempotencyKey }) { return { state: "complete", providerRef: idempotencyKey, actualMicros: 125_000 }; },
  async status({ idempotencyKey }) { return { state: "complete", providerRef: idempotencyKey, actualMicros: 125_000 }; },
  async results({ candidate }) { return candidate; },
  normalize: (candidate) => candidate,
  async reconcile({ idempotencyKey }) { return { state: "complete", providerRef: idempotencyKey, actualMicros: 125_000 }; },
  async cancel() { return { state: "cancelled", actualMicros: 0 }; },
};

export const fixtureBatches: readonly FixtureBatch[] = [
  { sourceRef: "fixture:1", reference: "Sample profile A", candidate: { professionalId: "agentsdr-fixture-a" } },
  { sourceRef: "fixture:2", reference: "Alternate source for profile A", candidate: { profileUrl: "https://uk.linkedin.com/in/agentsdr-fixture-a/?fixture=1" } },
  { sourceRef: "fixture:3", reference: "Sample profile B", candidate: { professionalId: "agentsdr-fixture-b" } },
];

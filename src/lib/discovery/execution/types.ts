import type { Candidate } from "./provider";

export type ExecutionStatus = "queued" | "running" | "paused" | "cancelling" | "cancelled" | "completed" | "failed" | "reconciling";
export type BatchStatus = "queued" | "reserved" | "in_flight" | "reconciling" | "completed" | "skipped" | "failed" | "cancelled";
export type Execution = {
  id: string;
  campaign_id: string;
  revision: number;
  /** fixture: simulated provider; live: real Apify searches; live_recovery: imported from earlier Apify runs. */
  mode: "fixture" | "live" | "live_recovery";
  status: ExecutionStatus;
  budget_micros: string | null;
  created_at: string;
};
export type Batch = {
  id: string;
  position: number;
  source_ref: string;
  reference: string | null;
  candidate: Candidate;
  status: BatchStatus;
  disposition: string | null;
  identity_id: string | null;
  attempt: number;
  operation_version: number;
  lease_token: string | null;
  lease_until: string | null;
  provider_ref: string | null;
  estimate_micros: string | null;
  held_micros: string;
  settled_micros: string | null;
  released_micros: string;
};

import { timingSafeEqual } from "node:crypto";

/**
 * /api/metrics (docs/deploy-oci.md §9): platform-wide numbers for OCI
 * Monitoring, posted every minute by scripts/oci/post-metrics.sh on the app
 * VM. Counts and ages only, never an organization's data. The pure half:
 * who may read them, and their shape.
 */

export type Metric = { name: string; value: number; dimensions?: Record<string, string> };
export type MetricsPayload = { time: string; version: string | null; commit: string | null; metrics: Metric[] };

/**
 * Only from inside the VCN, with the token. Internet traffic always arrives
 * through Cloudflare, which adds cf-ray / cf-connecting-ip, so a request
 * carrying them is refused whatever it presents. Every refusal is a 404, so
 * the endpoint does not reveal itself.
 */
export function metricsAccess(input: { token: string | undefined; authorization: string | null; viaCloudflare: boolean }): "ok" | "not_found" {
  const token = input.token ?? "";
  if (token.length < 24 || input.viaCloudflare) return "not_found";
  const presented = /^Bearer (.+)$/.exec(input.authorization ?? "")?.[1] ?? "";
  const a = Buffer.from(presented);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b) ? "ok" : "not_found";
}

/** OCI metric names: letters, digits, underscores; ours start with a letter. */
export function metricName(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_").replace(/^[^A-Za-z]+/, "");
}

export const SEVERITY = { unknown: 0, ok: 0, warning: 1, critical: 2 } as const;

/** Round to 0.1 and never NaN: OCI refuses non-finite values. */
export function finite(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : 0;
}

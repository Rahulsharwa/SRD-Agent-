import { NextResponse } from "next/server";
import { collectMetrics } from "@/lib/metrics/collect.server";
import { metricsAccess } from "@/lib/metrics/metrics";

/**
 * Platform metrics for OCI Monitoring (docs/deploy-oci.md §9), read every
 * minute by scripts/oci/post-metrics.sh on the app VM. Public in proxy.ts
 * (no session) but closed: it needs METRICS_TOKEN as a bearer token and
 * refuses anything that came through Cloudflare, i.e. from the internet;
 * every refusal is a 404. Counts and ages only, never organization data.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const access = metricsAccess({
    token: process.env.METRICS_TOKEN,
    authorization: request.headers.get("authorization"),
    viaCloudflare: request.headers.has("cf-ray") || request.headers.has("cf-connecting-ip"),
  });
  if (access !== "ok") return new NextResponse(null, { status: 404 });
  return NextResponse.json(await collectMetrics(), { headers: { "cache-control": "no-store" } });
}

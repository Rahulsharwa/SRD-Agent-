import { NextResponse } from "next/server";

/**
 * Liveness: the process is up and answering. No database call, so a database
 * outage never makes Docker restart a healthy container (docs/deploy-oci.md).
 * Public in proxy.ts; carries no organization data.
 */
export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
}

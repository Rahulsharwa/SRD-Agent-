import { NextResponse, type NextRequest } from "next/server";
import { acceptBaserowWebhook, BASEROW_WEBHOOK_HEADER } from "@/lib/baserow/sync/inbox.server";
import { safeMessage } from "@/lib/social/redact";

/**
 * Baserow row events for one synced table (?org=…&table=<registry id>).
 * Public in proxy.ts: authenticated by the table's own webhook secret,
 * stored in crm_webhook_events and processed by the sync worker.
 */
export async function POST(request: NextRequest) {
  try {
    const raw: unknown = await request.json().catch(() => null);
    const params = request.nextUrl.searchParams;
    const result = await acceptBaserowWebhook(params.get("org"), params.get("table"), request.headers.get(BASEROW_WEBHOOK_HEADER), raw);
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    console.error(`[baserow webhook] ${safeMessage(error)}`);
    return NextResponse.json({ ok: false, error: "Could not accept the event" }, { status: 500 });
  }
}

import "server-only";

/**
 * The Cal.com webhook: tells the CRM that a record's person booked, moved or
 * cancelled a meeting (src/lib/crm/meetings.ts).
 *
 * Cal.com is a platform integration (key `calcom`, Settings → Email →
 * Connection): the organization's webhook secret and an optional API key. The
 * webhook URL carries `?org=<organization id>` (calcomWebhookUrl, shown on
 * that page); a delivery is checked against that organization's secret
 * (x-cal-signature-256) before anything is read from it.
 */
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { handleCrmMeetingEvent } from "@/lib/crm/meetings";
import { getPlatformCredentials } from "@/lib/platform/credentials";
import { runInOrganization } from "@/lib/tenancy/scope";
import { calcomSignatureValid, parseCalcomEvent } from "./events";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CALCOM_WEBHOOK_PATH = "/api/webhooks/calcom";

/** The URL to paste into Cal.com's webhook; null without a public URL for this deployment. */
export function calcomWebhookUrl(organizationId: string): string | null {
  const origin = publicAppUrl();
  return origin ? `${origin}${CALCOM_WEBHOOK_PATH}?org=${encodeURIComponent(organizationId)}` : null;
}

/** POST /api/webhooks/calcom?org=… */
export async function handleCalcomWebhook(request: Request): Promise<Response> {
  const organizationId = new URL(request.url).searchParams.get("org") ?? "";
  if (!UUID_PATTERN.test(organizationId)) return Response.json({ error: "Missing or invalid org" }, { status: 400 });
  const rawBody = await request.text();
  const signature = request.headers.get("x-cal-signature-256");

  return runInOrganization(organizationId, async () => {
    const credentials = await getPlatformCredentials("calcom");
    if (!credentials || !calcomSignatureValid(rawBody, signature, credentials.webhookSecret)) {
      return Response.json({ error: "Invalid signature" }, { status: 401 });
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return Response.json({ ok: true, ignored: "not JSON" });
    }
    const event = parseCalcomEvent(body);
    if (!event) return Response.json({ ok: true, ignored: "event" });
    const crm = await handleCrmMeetingEvent(event);
    return Response.json({ ok: true, crm });
  });
}

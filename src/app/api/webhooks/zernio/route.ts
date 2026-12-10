import { after, NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { organizations } from "@/lib/auth/schema";
import { eq } from "drizzle-orm";
import { processWebhookEvents, recordWebhookEvent } from "@/lib/social/publisher.server";
import { zernioCredentials } from "@/lib/social/settings.server";
import { verifySignature } from "@/lib/social/webhook";
import { runInOrganization } from "@/lib/tenancy/scope";

/**
 * POST /api/webhooks/zernio?org=<organization id> — public in proxy.ts
 * (exactly this path), authenticated by signature: X-Zernio-Signature must be
 * the HMAC-SHA256 of the raw body with THAT organization's webhook secret.
 * No secret saved → every delivery is refused. Verified events are stored
 * once (deduplicated on Zernio's event id) and answered at once; processing
 * runs after the response (and again in the social-publishing job).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest) {
  const org = request.nextUrl.searchParams.get("org") ?? "";
  if (!UUID.test(org)) return NextResponse.json({ error: "Unknown endpoint" }, { status: 404 });
  const raw = await request.text();
  if (raw.length > 1_000_000) return NextResponse.json({ error: "Too large" }, { status: 413 });

  const [exists] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, org)).limit(1);
  if (!exists) return NextResponse.json({ error: "Unknown endpoint" }, { status: 404 });

  return runInOrganization(org, async () => {
    const credentials = await zernioCredentials();
    if (!verifySignature(raw, request.headers.get("x-zernio-signature"), credentials?.webhookSecret)) {
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }
    let fresh: boolean;
    try {
      fresh = await recordWebhookEvent(payload, request.headers.get("x-zernio-event-id"), request.headers.get("x-zernio-event"));
    } catch {
      return NextResponse.json({ error: "Not a Zernio event" }, { status: 400 });
    }
    if (fresh) after(() => runInOrganization(org, () => processWebhookEvents()).catch(() => undefined));
    return NextResponse.json({ ok: true, duplicate: !fresh });
  });
}

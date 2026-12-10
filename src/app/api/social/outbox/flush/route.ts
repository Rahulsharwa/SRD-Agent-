import type { NextRequest } from "next/server";
import { socialRoute } from "@/lib/social/http";
import { flushOutbox } from "@/lib/social/outbox.server";
import { reconcileStuck, loadDeps, processWebhookEvents } from "@/lib/social/publisher.server";
import { SocialSettingsError } from "@/lib/social/settings.server";

// POST /api/social/outbox/flush — "Sync now": webhook events, stuck claims, then pending Baserow writes.
// The same work the social-publishing job does every minute in production (and the poll used locally).
export async function POST(request: NextRequest) {
  return socialRoute(request, {}, async () => {
    const deps = await loadDeps();
    if (!deps) throw new SocialSettingsError("Connect Baserow and Zernio in Settings → Social Media.", 409);
    await processWebhookEvents();
    await reconcileStuck(deps);
    return flushOutbox(deps.baserow);
  });
}

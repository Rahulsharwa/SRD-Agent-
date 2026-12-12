import { after } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { runInOrganization } from "@/lib/tenancy/scope";
import { mailboxes } from "@/lib/outreach/schema";
import { EmailitError, providerEmailId, readBoundedBody, verifyEmailitSignature, webhookEvents } from "@/lib/outreach/emailit/api";
import { emailitConnection } from "@/lib/outreach/emailit/connections";
import { drainEmailitJobs, enqueueEmailitJobs, handledEvents, noteSignedWebhook } from "@/lib/outreach/emailit/worker";
import { isMachineEvent } from "@/lib/analytics/rules";

/** When the provider says the event happened (ISO string or unix seconds), if it says. */
function eventTime(object: Record<string, unknown> | null | undefined): string | undefined {
  const value = object?.created_at ?? object?.timestamp ?? object?.occurred_at;
  const date = typeof value === "number" ? new Date(value * 1000) : typeof value === "string" ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = z.uuid().safeParse((await params).id);
  if (!id.success) return new Response(null, { status: 404 });
  const [owner] = await db.select({ organizationId: mailboxes.organizationId })
    .from(mailboxes).where(and(eq(mailboxes.id, id.data), eq(mailboxes.provider, "emailit")));
  if (!owner) return new Response(null, { status: 404 });
  try {
    return await runInOrganization(owner.organizationId, async () => {
      const conn = await emailitConnection(id.data);
      const raw = await readBoundedBody(request, 1024 * 1024);
      if (!conn.signingSecret || !verifyEmailitSignature(request.headers, raw, conn.signingSecret)) return new Response(null, { status: 401 });
      if (conn.mailbox.status === "disabled") return new Response(null, { status: 410 });
      let parsed: unknown;
      try { parsed = JSON.parse(raw.toString("utf8")); }
      catch { return new Response(null, { status: 400 }); }
      const events = webhookEvents.safeParse(parsed);
      if (!events.success) return new Response(null, { status: 400 });
      const jobs = events.data.flatMap((event) => {
        if (!handledEvents.has(event.type) || event.event_id.startsWith("evt_test_")) return [];
        const item = event.data?.object ?? event.object;
        const nested = z.object({ id: z.string().optional(), meta: z.record(z.string(), z.unknown()).nullish() }).safeParse(item?.email);
        const meta = z.record(z.string(), z.unknown()).safeParse(item?.meta ?? (nested.success ? nested.data.meta : null));
        const email = providerEmailId.safeParse(item?.email_id ?? (nested.success ? nested.data.id : undefined) ?? item?.id);
        if (!email.success) return [];
        return [{ mailboxId: id.data, emailId: email.data, status: event.type,
          key: event.type === "email.received" ? `received:${email.data}` : event.event_id,
          campaignSendId: meta.success && typeof meta.data.agentsdr_campaign_send_id === "string" ? meta.data.agentsdr_campaign_send_id : undefined,
          messageId: typeof item?.message_id === "string" ? item.message_id : undefined,
          eventId: event.event_id, occurredAt: eventTime(item) ?? eventTime(event as Record<string, unknown>), machine: isMachineEvent(item) || undefined }];
      });
      await enqueueEmailitJobs(jobs);
      await noteSignedWebhook(id.data);
      if (jobs.length) after(() => drainEmailitJobs().then(() => undefined).catch(() => undefined));
      return new Response(null, { status: 204 });
    });
  } catch (err) {
    return new Response(null, { status: err instanceof EmailitError && err.status === 413 ? 413 : 503 });
  }
}

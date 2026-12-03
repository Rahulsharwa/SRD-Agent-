import { z } from "zod";
import { runInOrganization } from "@/lib/tenancy/scope";
import { readBoundedBody } from "@/lib/outreach/emailit/api";
import { calendlyInvitee } from "@/lib/scheduling/adapters";
import { applyCalendlyInvitee } from "@/lib/scheduling/gateway";
import { schedulingSettings } from "@/lib/scheduling/settings";
import { validCalendlySignature } from "@/lib/scheduling/signature";

const delivery = z.object({
  event: z.enum(["invitee.created", "invitee.canceled"]),
  payload: calendlyInvitee.extend({ rescheduled: z.boolean().optional() }),
});

export async function POST(request: Request) {
  const org = z.uuid().safeParse(new URL(request.url).searchParams.get("org"));
  if (!org.success) return new Response(null, { status: 401 });
  let raw: Buffer;
  try { raw = await readBoundedBody(request, 256 * 1024); }
  catch { return new Response(null, { status: 413 }); }
  return runInOrganization(org.data, async () => {
    try {
      const { credentials } = await schedulingSettings();
      if (!validCalendlySignature(request.headers.get("Calendly-Webhook-Signature") ?? "", raw, credentials.signingKey)) {
        return new Response(null, { status: 401 });
      }
      const data = delivery.safeParse(JSON.parse(raw.toString("utf8")));
      if (!data.success) return new Response(null, { status: 400 });
      await applyCalendlyInvitee(data.data.event, data.data.payload, data.data.payload.rescheduled ?? false);
      return new Response(null, { status: 204 });
    } catch {
      return new Response(null, { status: 503 });
    }
  });
}

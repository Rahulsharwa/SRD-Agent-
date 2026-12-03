import { createHmac, timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { z } from "zod";
import { initialOutreachContext, type InitialDraft } from "@/lib/initial-outreach/drafts";
import { applyEmailitStatus, mirrorOutreach } from "@/lib/initial-outreach/send";
import { runInOrganization } from "@/lib/tenancy/scope";

const events = z.array(z.object({
  type: z.string(),
  data: z.object({ object: z.object({ id: z.string().max(250), meta: z.unknown().optional() }).optional() }).optional(),
})).max(100);
const deliveryEvents = new Set(["delivered", "bounced", "complained", "failed", "suppressed"]);

function signed(organizationId: string, raw: Uint8Array, headers: Headers) {
  const timestamp = headers.get("X-Emailit-Timestamp") ?? "";
  const signature = headers.get("X-Emailit-Signature") ?? "";
  if (!/^\d{10}$/.test(timestamp) || !/^[a-f0-9]{64}$/i.test(signature) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const stored = JSON.parse(process.env.EMAILIT_OUTREACH_WEBHOOK_SECRETS || "{}") as Record<string, unknown> | null;
  const secret = stored && Object.hasOwn(stored, organizationId) ? stored[organizationId] : undefined;
  if (typeof secret !== "string" || !secret) return false;
  const expected = createHmac("sha256", secret).update(timestamp + ".").update(raw).digest();
  return timingSafeEqual(Buffer.from(signature, "hex"), expected);
}

export async function POST(request: Request, { params }: { params: Promise<{ organizationId: string }> }) {
  const org = z.uuid().safeParse((await params).organizationId);
  if (!org.success) return new Response(null, { status: 400 });
  try {
    if (Number(request.headers.get("content-length")) > 1_048_576) return new Response(null, { status: 413 });
    const raw = new Uint8Array(await request.arrayBuffer());
    if (raw.length > 1_048_576) return new Response(null, { status: 413 });
    if (!signed(org.data, raw, request.headers)) return new Response(null, { status: 401 });
    let payload: unknown;
    try { payload = JSON.parse(new TextDecoder().decode(raw)); }
    catch { return new Response(null, { status: 400 }); }
    const parsed = events.safeParse(payload);
    if (!parsed.success) return new Response(null, { status: 400 });
    const changed = await runInOrganization(org.data, async () => {
      const updates = new Map<string, InitialDraft>();
      for (const event of parsed.data) {
        const object = event.data?.object;
        const status = event.type.startsWith("email.") ? event.type.slice(6) : "";
        if (!object || !deliveryEvents.has(status)) continue;
        const meta = z.object({ agentsdr_initial_outreach_id: z.uuid() }).safeParse(object.meta);
        const row = await applyEmailitStatus(object.id, status, meta.success ? meta.data.agentsdr_initial_outreach_id : undefined);
        if (row && !row.syncedAt) updates.set(row.id, row);
      }
      return [...updates.values()];
    });
    if (changed.length) after(() => runInOrganization(org.data, async () => {
      for (const row of changed) {
        const [tableRef, id] = row.leadKey.split(":");
        try { await mirrorOutreach(await initialOutreachContext(Number(id), tableRef), row); }
        catch { /* The composer can retry mirroring a persisted status. */ }
      }
    }));
    return new Response(null, { status: 204 });
  } catch { return new Response(null, { status: 500 }); }
}

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { db } from "@/lib/db";
import { inboxContacts, inboxMessages } from "@/lib/inbox/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { emailitRequest, providerEmailId, readBoundedBody } from "@/lib/outreach/emailit/api";
import { emailitConnection } from "@/lib/outreach/emailit/connections";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const id = z.uuid().parse((await params).id);
      const [message] = await db.select({ mailboxId: sql<string>`${inboxMessages.raw}->>'mailboxId'`, providerId: sql<string>`${inboxMessages.raw}->>'providerEmailId'` })
        .from(inboxMessages).innerJoin(inboxContacts, eq(inboxMessages.contactId, inboxContacts.id))
        .where(and(inOrg(inboxContacts), eq(inboxMessages.id, id), eq(inboxMessages.direction, "inbound"),
          sql`${inboxMessages.raw}->>'provider' = 'emailit'`));
      if (!message || !z.uuid().safeParse(message.mailboxId).success || !providerEmailId.safeParse(message.providerId).success) return new Response(null, { status: 404 });
      const connection = await emailitConnection(message.mailboxId);
      if (!connection.apiKey) return new Response(null, { status: 409 });
      const mime = await readBoundedBody(await emailitRequest(connection.apiKey, `emails/${message.providerId}/raw`), 25 * 1024 * 1024);
      return new Response(new Uint8Array(mime), { headers: {
        "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${message.providerId}.eml"`,
        "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
      } });
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json({ error: "Raw Emailit message is unavailable." }, { status: 502 });
  }
}

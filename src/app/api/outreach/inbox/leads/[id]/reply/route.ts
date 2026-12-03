import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { parseUuid, readCrmJson } from "@/lib/crm/categories";
import { crmDrafts } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { and, eq } from "drizzle-orm";
import { updateDraft } from "@/lib/crm/drafts";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { createManualDraft } from "@/lib/crm/operations";
import { EmailitError } from "@/lib/outreach/emailit/api";
import { scheduleEmailitReply } from "@/lib/outreach/emailit/worker";
import { sendDraft } from "@/lib/crm/send";
import { findCrmConversationForInboxContact } from "@/lib/inbox/crmContext.server";
import { parseInboxReplyRequest } from "@/lib/inbox/replyRequest";
import { runInOrganization } from "@/lib/tenancy/scope";

// POST /api/outreach/inbox/leads/[id]/reply
/**
 * Sends a Master Inbox reply through the CRM, so it records as the
 * conversation's sequence step (sendDraft adopts the pending step) and the
 * CRM stays the owner of the thread's state.
 *
 * Body: { subject, text, html?, cc?, bcc?, draftId?, revision? } — cc/bcc are
 * string[] (reply-all); `to` is ignored, the contact is always the To. With `draftId` the
 * existing CRM draft is edited and sent; without it a manual draft is created
 * on the contact's CRM email conversation. Other keys (incl. to) are ignored.
 * Responds { attempt } on success; 404 when the contact has no active CRM
 * email conversation; 409 with the CRM's message on conflicts.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const contactId = parseUuid((await params).id, "contact id");
      const payload = await readCrmJson(request);
      const body = parseInboxReplyRequest(payload);
      const scheduledAt = payload && typeof payload === "object" && "scheduleAt" in payload && typeof payload.scheduleAt === "string" ? payload.scheduleAt : null;
      const idempotencyKey = request.headers.get("idempotency-key")?.trim() || randomUUID();
      const requestId = request.headers.get("x-request-id")?.trim() || randomUUID();

      const thread = request.nextUrl.searchParams.get("emailitThread");
      const emailitThread = thread && thread !== "gmail" ? parseUuid(thread, "Emailit enrollment") : null;
      const conversation = await findCrmConversationForInboxContact(contactId, emailitThread ?? (thread === "gmail" ? thread : undefined));
      if (scheduledAt && (!emailitThread || !conversation || body.cc.length || body.bcc.length)) {
        return Response.json({ error: "Schedule a reply for one permitted Emailit recipient." }, { status: 400 });
      }
      let draft: { id: string; revision: number };
      if (body.draft) {
        if (thread) {
          if (!conversation) return Response.json({ error: "This conversation is unavailable." }, { status: 404 });
          const [matching] = await db.select({ id: crmDrafts.id }).from(crmDrafts).where(and(eq(crmDrafts.id, body.draft.id), eq(crmDrafts.conversationId, conversation.id)));
          if (!matching) return Response.json({ error: "The draft belongs to another conversation." }, { status: 409 });
        }
        draft = await updateDraft({
          draftId: body.draft.id,
          revision: body.draft.revision,
          subject: body.subject,
          bodyText: body.text,
          bodyHtml: body.html,
        });
      } else {

        if (!conversation) {
          return Response.json(
            { error: "This contact has no active CRM email conversation to reply on", code: "NOT_FOUND" },
            { status: 404 },
          );
        }
        draft = await createManualDraft({
          recordId: conversation.recordId,
          conversationId: conversation.id,
          subject: body.subject,
          bodyText: body.text,
          bodyHtml: body.html,
        });
      }

      if (scheduledAt) {
        const job = await scheduleEmailitReply({ draftId: draft.id, revision: draft.revision, key: idempotencyKey, actorId: ctx.userId, sendAt: scheduledAt });
        return Response.json({ scheduled: job.id }, { status: 202 });
      }
      const attempt = await sendDraft({
        draftId: draft.id,
        revision: draft.revision,
        idempotencyKey,
        requestId,
        ccEmails: body.cc,
        bccEmails: body.bcc,
      });
      return Response.json({ attempt });
    });
  } catch (error) {
    if (error instanceof EmailitError) return Response.json({ error: error.message }, { status: error.status });
    return crmOperationErrorResponse(error);
  }
}

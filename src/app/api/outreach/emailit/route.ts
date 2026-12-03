import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { db } from "@/lib/db";
import { inboundEvents } from "@/lib/inbox/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { EmailitError, providerEmailId, sendEmailit } from "@/lib/outreach/emailit/api";
import { checkEmailitConnection, connectionInput, emailitConnection, listEmailitConnections, saveEmailitConnection } from "@/lib/outreach/emailit/connections";
import { assignEmailitMessage, drainEmailitJobs, recoverEmailitIncoming } from "@/lib/outreach/emailit/worker";

const actionSchema = z.object({ id: z.uuid(), action: z.enum(["test", "sending", "dns", "incoming", "webhook", "reconnect", "disconnect", "recover", "retry", "testEmail", "assign"]),
  providerId: providerEmailId.optional(), enrollmentId: z.uuid().optional(), to: z.email().max(254).optional() });
function failure(error: unknown) {
  return authContextErrorResponse(error) ?? Response.json({ error: error instanceof EmailitError ? error.message : "The Emailit request could not be completed." },
    { status: error instanceof EmailitError ? error.status : 500 });
}
export async function GET(request: Request) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const [connections, rows] = await Promise.all([listEmailitConnections(),
        db.select({ id: inboundEvents.id }).from(inboundEvents)
          .where(and(inOrg(inboundEvents), eq(inboundEvents.source, "emailit"), eq(inboundEvents.status, "error"), eq(inboundEvents.processed, false)))]);
      return Response.json({ connections, failedEvents: rows.length });
    });
  } catch (error) { return failure(error); }
}
export async function PUT(request: Request) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const input = connectionInput.safeParse(await request.json().catch(() => null));
      if (!input.success) {
        const invalidFields = input.error.issues.map((issue) => issue.path.join(".")).filter(Boolean);
        throw new EmailitError(400, invalidFields.length
          ? `Check these connection fields: ${[...new Set(invalidFields)].join(", ")}.`
          : "Check the sender address, inbound domain and connection fields.");
      }
      return Response.json(await saveEmailitConnection(input.data));
    });
  } catch (error) { return failure(error); }
}
export async function POST(request: Request) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const parsed = actionSchema.safeParse(await request.json().catch(() => null));
      if (!parsed.success) throw new EmailitError(400, "Invalid Emailit action.");
      const { id, action, providerId, enrollmentId, to } = parsed.data;
      if (action === "assign" && providerId && enrollmentId) {
        await assignEmailitMessage(id, providerId, enrollmentId);
        return Response.json({ ok: true });
      }
      if (action === "recover" || action === "retry" || action === "testEmail") {
        const conn = await emailitConnection(id);
        if (!conn.apiKey || conn.mailbox.status === "disabled") throw new EmailitError(409, "Reconnect Emailit before continuing.");
        if (action === "recover") {
          const queued = await recoverEmailitIncoming(id);
          return Response.json({ queued });
        }
        if (action === "retry") {
          await db.update(inboundEvents).set({ status: "ok", attempts: 0, retryAt: new Date(), error: null })
            .where(and(inOrg(inboundEvents), eq(inboundEvents.source, "emailit"), eq(inboundEvents.status, "error"),
              eq(inboundEvents.processed, false), sql`${inboundEvents.payload}->>'mailboxId' = ${id}`));
          return Response.json({ processed: await drainEmailitJobs() });
        }
        if (!conn.config.sendingVerified) throw new EmailitError(409, "Verify the sending domain before sending a test.");
        if (!to) throw new EmailitError(400, "Enter a recipient email before sending a test.");
        const result = await sendEmailit(conn.apiKey, { from: conn.mailbox.emailAddress, to: [to],
          replyTo: conn.config.replyTo ?? `test@${conn.config.inboundDomain}`, subject: "AgentSDR Emailit test",
          text: "This is a connection test from AgentSDR.", sendId: randomUUID() });
        return Response.json({ id: result.id, status: result.providerStatus });
      }
      if (action === "assign") throw new EmailitError(400, "Select an unassigned message and enrollment.");
      return Response.json(await checkEmailitConnection(id, action));
    });
  } catch (error) { return failure(error); }
}

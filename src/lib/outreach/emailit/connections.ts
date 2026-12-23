import "server-only";

import { resolveMx } from "node:dns/promises";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { decryptIntegrationCredentials, encryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { loadProviderConnection } from "@/lib/v2/provider-config";
import { parseAddressHeader } from "../addressHeader";
import { mailboxes, outreachCampaigns } from "../schema";
import { emailitJson, EmailitError, emailList } from "./api";
import { emailitConnections } from "./schema";
import { requiredEmailitWebhookEvents } from "./constants";

const domain = z.string().trim().toLowerCase().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
const secret = z.string().trim().max(4096).regex(/^[^\r\n]*$/);
export const connectionInput = z.object({
  id: z.uuid().optional(), name: z.string().trim().min(1).max(120), workspaceId: z.string().trim().max(120).optional(),
  senderName: z.string().trim().max(120), senderEmail: z.email().max(254).toLowerCase(),
  inboundDomain: domain, replyTo: z.union([z.literal(""), z.email().max(254)]),
  apiKey: secret.optional().default(""), signingSecret: secret.optional().default(""), webhookId: z.string().max(240).regex(/^[\w-]*$/).optional().default(""),
});
export const webhookUrl = (id: string) => {
  const origin = publicAppUrl();
  if (!origin || !origin.startsWith("https://")) return null;
  return `${origin}/api/outreach/webhooks/emailit/campaign/${id}`;
};
const view = ({ mailbox, config }: Connection) => ({
  id: mailbox.id, name: config.name, workspaceId: config.workspaceId ?? "", senderName: mailbox.displayName ?? "",
  senderEmail: mailbox.emailAddress, sendingDomain: mailbox.emailAddress.split("@")[1], inboundDomain: config.inboundDomain,
  replyTo: config.replyTo ?? "", webhookId: config.webhookId ?? "", webhookUrl: webhookUrl(mailbox.id),
  status: mailbox.status, apiVerified: config.apiVerified, sendingVerified: config.sendingVerified, dnsVerified: config.dnsVerified,
  receivedAt: config.receivedAt?.toISOString() ?? null, webhookAt: config.webhookAt?.toISOString() ?? null,
  verifiedAt: config.verifiedAt?.toISOString() ?? null,
});
type Connection = { mailbox: typeof mailboxes.$inferSelect; config: typeof emailitConnections.$inferSelect };
export type EmailitConnectionView = ReturnType<typeof view>;
const connections = () => db.select({ mailbox: mailboxes, config: emailitConnections }).from(emailitConnections)
  .innerJoin(mailboxes, eq(emailitConnections.mailboxId, mailboxes.id));
export const listEmailitConnections = async () => (await connections().where(inOrg(mailboxes))).map(view);

export async function emailitConnection(id: string) {
  const [row] = await connections().where(and(inOrg(mailboxes), eq(mailboxes.id, id)));
  if (!row) throw new EmailitError(404, "Emailit connection is unavailable.");
  const stored = decryptIntegrationCredentials(row.config.encryptedCredentials);
  const apiKey = stored.apiKey || (await loadProviderConnection("emailit"))?.secret;
  return { ...row, apiKey, signingSecret: stored.signingSecret };
}

export async function saveEmailitConnection(input: z.infer<typeof connectionInput>) {
  const sendingDomain = input.senderEmail.split("@")[1];
  if (!input.inboundDomain.endsWith("." + sendingDomain)) throw new EmailitError(400, "Use an inbound subdomain of the sender domain.");
  if (input.replyTo && input.replyTo.split("@")[1]?.toLowerCase() !== input.inboundDomain) {
    throw new EmailitError(400, "The fallback Reply-To must use the inbound subdomain.");
  }
  const existing = input.id ? await emailitConnection(input.id) : null;
  if (!existing && !input.apiKey && !(await loadProviderConnection("emailit"))) {
    throw new EmailitError(400, "Enter a Full Access API key or save one in Email Providers.");
  }
  if (existing && (existing.mailbox.emailAddress !== input.senderEmail || existing.config.inboundDomain !== input.inboundDomain)) {
    throw new EmailitError(409, "Create a separate connection for a different sender or inbound domain.");
  }
  const saved = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"emailit-domain:" + input.inboundDomain}, 0))`);
    const [other] = await tx.select({ id: emailitConnections.mailboxId }).from(emailitConnections)
      .where(eq(emailitConnections.inboundDomain, input.inboundDomain)).limit(1);
    if (other && other.id !== existing?.mailbox.id) throw new EmailitError(409, "The inbound subdomain already has an Emailit connection.");
    const [address] = await tx.select({ id: mailboxes.id }).from(mailboxes).where(eq(mailboxes.emailAddress, input.senderEmail)).limit(1);
    if (address && address.id !== existing?.mailbox.id) throw new EmailitError(409, "This sender address already has a connection.");
    const mailbox = existing ? (await tx.update(mailboxes).set({ displayName: input.senderName, status: "connecting" })
      .where(and(inOrg(mailboxes), eq(mailboxes.id, existing.mailbox.id))).returning())[0]
      : (await tx.insert(mailboxes).values({ organizationId: currentOrganizationId(), provider: "emailit", status: "connecting",
        emailAddress: input.senderEmail, displayName: input.senderName }).returning())[0];
    const previous = existing ? decryptIntegrationCredentials(existing.config.encryptedCredentials) : {};
    const details = {
      name: input.name, workspaceId: input.workspaceId || null, inboundDomain: input.inboundDomain, replyTo: input.replyTo || null,
      webhookId: input.webhookId || null, encryptedCredentials: encryptIntegrationCredentials({
        apiKey: input.apiKey || previous.apiKey || (await loadProviderConnection("emailit"))?.secret || "",
        signingSecret: input.signingSecret || previous.signingSecret || "",
      }),
      apiVerified: false, sendingVerified: false, dnsVerified: false, receivedAt: null, webhookAt: null, verifiedAt: null,
    };
    const [config] = await tx.insert(emailitConnections).values({ mailboxId: mailbox.id, ...details })
      .onConflictDoUpdate({ target: emailitConnections.mailboxId, set: details }).returning();
    return { mailbox, config };
  });
  return view(saved);
}

export async function refreshEmailitReadiness(conn: Connection) {
  const { config, mailbox } = conn;
  if (mailbox.status === "disabled") return;
  // Connection status reflects API access. Campaign dispatch still checks the
  // sending-domain verification separately, while inbound DNS and webhooks are optional.
  const active = config.apiVerified;
  await db.update(mailboxes).set({ status: active ? "connected" : "connecting" })
    .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id), sql`${mailboxes.status} <> 'disabled'`));
}

// `outgoing` was part of Emailit's legacy domain shape and is no longer
// guaranteed by the current v2 API. The verification status is authoritative.
const domains = z.object({ data: z.array(z.object({ name: z.string(), verification_status: z.string(), outgoing: z.boolean().optional() })) });

export async function checkEmailitConnection(id: string, action: "test" | "sending" | "dns" | "incoming" | "webhook" | "reconnect" | "disconnect") {
  const conn = await emailitConnection(id);
  if (action === "disconnect" || action === "reconnect") {
    await db.update(mailboxes).set({ status: action === "disconnect" ? "disabled" : "connecting" })
      .where(and(inOrg(mailboxes), eq(mailboxes.id, id)));
    if (action === "reconnect") return checkEmailitConnection(id, "test");
    return view(await emailitConnection(id));
  }
  const key = conn.apiKey;
  if (!key) throw new EmailitError(400, "Save a Full Access Emailit key.");
  let patch: Partial<typeof emailitConnections.$inferInsert> = {};
  if (action === "test" || action === "sending") {
    const name = conn.mailbox.emailAddress.split("@")[1];
    const query = new URLSearchParams({ "name.exact": name, limit: "100" });
    const result = await emailitJson(key, `domains?${query}`, domains);
    patch = { apiVerified: true, sendingVerified: result.data.some((item) => item.name.toLowerCase() === name && item.verification_status === "verified"), verifiedAt: new Date() };
  } else if (action === "dns") {
    const records = await resolveMx(conn.config.inboundDomain).catch(() => []);
    patch.dnsVerified = records.some((record) => record.exchange.replace(/\.$/, "").toLowerCase() === "inbound.emailitmail.com" && record.priority === 10)
      && records.every((record) => record.priority >= 10);
  } else if (action === "incoming") {
    const result = await emailitJson(key, "emails?type=inbound&limit=50", emailList);
    const incoming = result.data.some((item) => (Array.isArray(item.to) ? item.to : [item.to ?? ""])
      .flatMap(parseAddressHeader).some(({ email }) => email.endsWith("@" + conn.config.inboundDomain)));
    if (!incoming) throw new EmailitError(409, `No recent inbound email was found for ${conn.config.inboundDomain}. Confirm its inbound MX record, send a fresh test email to that subdomain, then retry. Emailit lists inbound messages from the last 14 days.`);
    patch.receivedAt = new Date();
  } else if (action === "webhook") {
    if (!conn.config.webhookId || !conn.signingSecret) throw new EmailitError(409, "Webhook testing is optional. Add a webhook ID and signing secret to verify it.");
    const endpoint = await emailitJson(key, `webhooks/${encodeURIComponent(conn.config.webhookId)}`,
      z.object({ url: z.string(), enabled: z.boolean(), all_events: z.boolean(), events: z.array(z.string()).nullish() }));
    const subscribedEvents = new Set(endpoint.events ?? []);
    const missingEvents = requiredEmailitWebhookEvents.filter((event) => !endpoint.all_events && !subscribedEvents.has(event));
    if (!webhookUrl(id) || endpoint.url !== webhookUrl(id) || !endpoint.enabled || missingEvents.length) {
      throw new EmailitError(409, `Enable this webhook at the displayed URL and subscribe to: ${missingEvents.join(", ") || "all required events"}.`);
    }
    const test = await emailitJson(key, `webhooks/${encodeURIComponent(conn.config.webhookId)}/test`, z.object({ ok: z.boolean() }), { type: "email.delivered" });
    if (!test.ok) throw new EmailitError(409, "Emailit could not deliver its signed test.");
    return view(await emailitConnection(id));
  }
  const [saved] = await db.update(emailitConnections).set(patch).where(and(eq(emailitConnections.mailboxId, id),
    eq(emailitConnections.encryptedCredentials, conn.config.encryptedCredentials))).returning();
  if (!saved) throw new EmailitError(409, "The connection changed during validation. Retry the check.");
  await refreshEmailitReadiness({ ...conn, config: saved });
  return view(await emailitConnection(id));
}

export async function setCampaignEmailitConnection(campaignId: string, mailboxId: string | null) {
  if (mailboxId) await emailitConnection(mailboxId);
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(outreachCampaigns).where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, campaignId))).for("update");
    if (!row) throw new EmailitError(404, "Campaign unavailable.");
    if (row.emailitMailboxId === mailboxId) return;
    const sends = await tx.execute(sql`select 1 from outreach_emails e join outreach_leads l on l.id = e.lead_id
      where l.campaign_id = ${campaignId} and e.status in ('sent','scheduled','uncertain','manual_review') limit 1`);
    if (row.status === "active" || row.status === "completed" || sends.length) throw new EmailitError(409, "Choose the provider before this campaign starts sending.");
    // An AI campaign with an approved strategy stays approved on its new sender (strategy.ts: the strategy
    // approval is the sequence approval); a template campaign's sequence is approved again for the new provider.
    const { sequenceApproval } = await import("./campaign");
    const emailitApproval = mailboxId && row.intelligence?.approvedAt ? sequenceApproval({ ...row, emailitMailboxId: mailboxId }) : null;
    await tx.update(outreachCampaigns).set({ emailitMailboxId: mailboxId, emailitApproval, updatedAt: new Date() })
      .where(eq(outreachCampaigns.id, campaignId));
  });
}

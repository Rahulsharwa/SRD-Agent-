import "server-only";

import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { inboundEvents } from "@/lib/inbox/schema";
import { decryptIntegrationCredentials, encryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import type { BaserowRow } from "@/lib/social/mapping";
import { currentOrganizationId, inOrg, maybeCurrentOrganizationId, runInOrganization } from "@/lib/tenancy/scope";
import { baserowTables, baserowWorkspaces } from "../schema";
import { receiveDelete, receiveRow, TABLE_PAUSED_RETRY_MS, TablePaused, tableContext, type SyncOptions } from "./engine.server";

/**
 * Baserow → AgentSDR (plan §3.2 "sync inbox", §4). Each registered table has
 * its own Baserow webhook posting to /api/webhooks/baserow?org=…&table=…,
 * carrying a per-table secret header. A delivery is checked (organization,
 * table, secret, Baserow table id) and stored in crm_webhook_events with
 * source 'baserow' (unique per event id, so a redelivery is a no-op); the
 * worker then takes each row through the §4 flowchart.
 */

export const BASEROW_WEBHOOK_HEADER = "x-agentsdr-webhook-secret";
const EVENTS = ["rows.created", "rows.updated", "rows.deleted"] as const;
const MAX_ATTEMPTS = 8;

const payloadSchema = z.object({
  table_id: z.number().int(),
  event_id: z.string().min(1).max(200),
  event_type: z.enum(EVENTS),
  items: z.array(z.object({ id: z.number().int() }).passthrough()).max(500).optional(),
  row_ids: z.array(z.number().int()).max(500).optional(),
}).passthrough();

export type WebhookAcceptance = { status: number; body: { ok: boolean; error?: string } };

/** The route's whole job: authenticate, store, answer fast. */
export async function acceptBaserowWebhook(org: string | null, table: string | null, secret: string | null, raw: unknown): Promise<WebhookAcceptance> {
  const uuid = z.uuid();
  if (!uuid.safeParse(org).success || !uuid.safeParse(table).success || !secret) return { status: 401, body: { ok: false, error: "Unauthorized" } };
  const parsed = payloadSchema.safeParse(raw);
  return runInOrganization(org as string, async () => {
    const [row] = await db.select({ table: baserowTables, syncEnabled: baserowWorkspaces.syncEnabled }).from(baserowTables)
      .innerJoin(baserowWorkspaces, and(eq(baserowWorkspaces.organizationId, baserowTables.organizationId), eq(baserowWorkspaces.id, baserowTables.workspaceId)))
      .where(and(inOrg(baserowTables), eq(baserowTables.id, table as string)));
    if (!row?.table.webhookSecret || !secretMatches(row.table.webhookSecret, secret)) return { status: 401, body: { ok: false, error: "Unauthorized" } };
    if (!parsed.success) return { status: 400, body: { ok: false, error: "Unrecognized payload" } };
    if (parsed.data.table_id !== row.table.baserowTableId) return { status: 400, body: { ok: false, error: "Wrong table" } };
    if (!row.syncEnabled) return { status: 200, body: { ok: true } }; // sync off: nothing is taken in
    await db.insert(inboundEvents).values({
      organizationId: currentOrganizationId(), source: "baserow", eventType: parsed.data.event_type, title: row.table.name,
      providerEventKey: `baserow:${row.table.id}:${parsed.data.event_id}`, payload: { tableId: row.table.id, event: parsed.data },
      processed: false, retryAt: sql`now()`,
    }).onConflictDoNothing({ target: [inboundEvents.organizationId, inboundEvents.providerEventKey] });
    return { status: 200, body: { ok: true } };
  });
}

function secretMatches(stored: string, given: string): boolean {
  let expected: string;
  try { expected = decryptIntegrationCredentials(stored).secret ?? ""; } catch { return false; }
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

type StoredEvent = { tableId: string; event: z.infer<typeof payloadSchema> };

/** Processes stored deliveries (oldest first, SKIP LOCKED, retried with backoff). */
export async function drainBaserowEvents(options: SyncOptions & { limit?: number } = {}): Promise<{ events: number; rows: number; failed: number }> {
  const organizationId = maybeCurrentOrganizationId();
  const jobs = await db.execute<{ id: string; organizationId: string; attempts: number; payload: StoredEvent }>(sql`
    update crm_webhook_events set attempts = attempts + 1, retry_at = now() + interval '5 minutes'
    where id in (
      select id from crm_webhook_events where source = 'baserow' and (${organizationId}::uuid is null or organization_id = ${organizationId})
        and not processed and attempts < ${MAX_ATTEMPTS} and retry_at <= now()
      order by retry_at, created_at limit ${options.limit ?? 20} for update skip locked
    )
    returning id, organization_id as "organizationId", attempts, payload`);
  const result = { events: jobs.length, rows: 0, failed: 0 };
  for (const job of jobs) await runInOrganization(job.organizationId, async () => {
    const scope = and(inOrg(inboundEvents), eq(inboundEvents.id, job.id), eq(inboundEvents.attempts, job.attempts));
    try {
      const ctx = await tableContext(job.payload.tableId, options);
      if (!ctx.workspace.syncEnabled) throw new Error("Sync is off for this workspace");
      const { event } = job.payload;
      const outcomes: string[] = [];
      if (event.event_type === "rows.deleted") {
        for (const rowId of event.row_ids ?? []) outcomes.push(await receiveDelete(ctx, rowId));
      } else {
        for (const item of event.items ?? []) outcomes.push(await receiveRow(ctx, item as BaserowRow));
      }
      result.rows += outcomes.length;
      await db.update(inboundEvents).set({ processed: true, status: "ok", error: null, retryAt: null,
        steps: outcomes.map((outcome, index) => ({ ts: new Date().toISOString(), level: "info" as const, message: `row ${index + 1}: ${outcome}` })) }).where(scope);
    } catch (error) {
      if (error instanceof TablePaused) {
        // Held, not failed: read once the table is repaired (Fix also releases it at once).
        await db.update(inboundEvents).set({ status: "error", error: error.message.slice(0, 300), attempts: sql`greatest(0, ${inboundEvents.attempts} - 1)`,
          retryAt: new Date(Date.now() + TABLE_PAUSED_RETRY_MS) }).where(scope);
        return;
      }
      result.failed += 1;
      const delay = Math.min(3600, 30 * 2 ** job.attempts);
      await db.update(inboundEvents).set({ status: "error", error: error instanceof Error ? error.message.slice(0, 300) : "Could not process the Baserow event",
        retryAt: job.attempts < MAX_ATTEMPTS ? new Date(Date.now() + delay * 1000) : null }).where(scope);
    }
  });
  return result;
}

/* ---------------------------------------------------------- registration */

/** The URL Baserow posts to, or why it cannot (Baserow Cloud cannot reach a local server). */
export function webhookUrl(tableRegistryId: string): { url: string } | { unavailable: string } {
  const base = publicAppUrl();
  if (!base) return { unavailable: "No public URL is configured (BETTER_AUTH_URL)." };
  let parsed: URL;
  try { parsed = new URL(base); } catch { return { unavailable: "The public URL is not valid." }; }
  if (parsed.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) || parsed.hostname.endsWith(".localhost")) {
    return { unavailable: "Baserow cannot reach this server (not a public https address). Changes made in Baserow arrive with the reconciler instead." };
  }
  const query = new URLSearchParams({ org: currentOrganizationId(), table: tableRegistryId });
  return { url: `${base}/api/webhooks/baserow?${query}` };
}

export function newWebhookSecret(): { plain: string; stored: string } {
  const plain = randomBytes(32).toString("hex");
  return { plain, stored: encryptIntegrationCredentials({ secret: plain }) };
}

export const WEBHOOK_EVENTS = [...EVENTS];

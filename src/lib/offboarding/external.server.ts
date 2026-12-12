import "server-only";
import { and, eq, isNotNull } from "drizzle-orm";
import type { FetchLike } from "@/lib/baserow/client";
import { BaserowError } from "@/lib/baserow/client";
import { baserowClientFor } from "@/lib/baserow/connections.server";
import { baserowConnections, baserowTables, baserowWorkspaces } from "@/lib/baserow/schema";
import { callingStations, callSessions } from "@/lib/calls/schema";
import { deleteObject, headRecording } from "@/lib/calls/storage";
import { db } from "@/lib/db";
import { getPlatformCredentials, isPlatformConnected } from "@/lib/platform/credentials";
import { unregisterUnipileWebhooks } from "@/lib/platform/unipileWebhooks";
import { inOrg } from "@/lib/tenancy/scope";

/**
 * What an organization has outside PostgreSQL, and how its deletion handles
 * each (docs/baserow-cloud/plan.md §3.9 steps 5–7). Run inside the
 * organization's scope, with its stored credentials still readable (they are
 * revoked only after this).
 *
 *  - baserow_workspace: deleted when the customer authorized it (password
 *    connection needed), otherwise disconnected — our webhooks removed, the
 *    workspace left to the customer. Verified by listing workspaces.
 *  - baserow_webhook: each table webhook AgentSDR registered; deleted.
 *  - unipile_webhooks: this organization's registrations at Unipile; deleted.
 *  - r2_object: call recordings and calling-number browser profiles; deleted,
 *    verified by a HEAD that finds nothing.
 *
 * Whatever lives in the customer's own accounts (their Langfuse project, their
 * Gmail and Emailit mailboxes, their Zernio profiles) is theirs: we only drop
 * our stored keys (revoke step) and record that.
 */

export type ResourceSpec = { kind: string; ref: string; label: string; action: "delete" | "disconnect" | "revoke" };
export type ExternalDeps = { baserowFetch?: FetchLike; r2?: { delete: (key: string) => Promise<void>; head: (key: string) => Promise<unknown | null> } };
type Outcome = { status: "done" | "failed" | "skipped"; detail: string | null };

export async function inventoryExternal(deleteBaserowWorkspaces: boolean): Promise<ResourceSpec[]> {
  const out: ResourceSpec[] = [];
  const workspaces = await db.select({ ws: baserowWorkspaces, auth: baserowConnections.authMethod }).from(baserowWorkspaces)
    .leftJoin(baserowConnections, and(eq(baserowConnections.organizationId, baserowWorkspaces.organizationId), eq(baserowConnections.id, baserowWorkspaces.connectionId)))
    .where(and(inOrg(baserowWorkspaces), isNotNull(baserowWorkspaces.baserowWorkspaceId)));
  for (const { ws, auth } of workspaces) {
    const remove = deleteBaserowWorkspaces && auth === "password";
    out.push({ kind: "baserow_workspace", ref: ws.id, label: `Baserow workspace #${ws.baserowWorkspaceId} (${ws.purpose})`, action: remove ? "delete" : "disconnect" });
  }
  const hooks = await db.select({ id: baserowTables.id, webhookId: baserowTables.webhookId, name: baserowTables.name }).from(baserowTables)
    .where(and(inOrg(baserowTables), isNotNull(baserowTables.webhookId)));
  for (const hook of hooks) out.push({ kind: "baserow_webhook", ref: hook.id, label: `Baserow webhook #${hook.webhookId} (${hook.name})`, action: "delete" });
  if (await isPlatformConnected("unipile")) out.push({ kind: "unipile_webhooks", ref: "unipile", label: "Unipile webhook registrations", action: "delete" });
  if (await isPlatformConnected("r2")) {
    const recordings = await db.select({ key: callSessions.recordingKey }).from(callSessions).where(and(inOrg(callSessions), isNotNull(callSessions.recordingKey)));
    const profiles = await db.select({ key: callingStations.profileKey }).from(callingStations).where(and(inOrg(callingStations), isNotNull(callingStations.profileKey)));
    for (const { key } of [...recordings, ...profiles]) if (key) out.push({ kind: "r2_object", ref: key, label: "Stored file (call recording or browser profile)", action: "delete" });
  }
  return out;
}

async function baserowClientForWorkspace(workspaceRowId: string, deps: ExternalDeps) {
  const [row] = await db.select().from(baserowWorkspaces).where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, workspaceRowId)));
  if (!row?.connectionId || !row.baserowWorkspaceId) return null;
  return { row, client: await baserowClientFor(row.connectionId, { fetch: deps.baserowFetch, timeoutMs: 30_000 }) };
}

const gone = (error: unknown) => error instanceof BaserowError && error.status === 404;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** Carry out one resource's action. Idempotent: a thing already gone counts as done. */
export async function processExternal(resource: ResourceSpec, deps: ExternalDeps = {}): Promise<Outcome> {
  try {
    switch (resource.kind) {
      case "baserow_workspace": {
        if (resource.action !== "delete") return { status: "done", detail: "Disconnected: AgentSDR's webhooks are removed and its stored access deleted; the workspace stays the customer's." };
        const found = await baserowClientForWorkspace(resource.ref, deps);
        if (!found) return { status: "skipped", detail: "No workspace or connection recorded." };
        try { await found.client.deleteWorkspace(found.row.baserowWorkspaceId!); } catch (error) { if (!gone(error)) throw error; }
        return { status: "done", detail: "Deleted in Baserow (it stays in Baserow's trash until Baserow empties it)." };
      }
      case "baserow_webhook": {
        const [table] = await db.select({ webhookId: baserowTables.webhookId, workspaceId: baserowTables.workspaceId }).from(baserowTables)
          .where(and(inOrg(baserowTables), eq(baserowTables.id, resource.ref)));
        if (!table?.webhookId) return { status: "done", detail: "Already removed." };
        const found = await baserowClientForWorkspace(table.workspaceId, deps);
        if (!found) return { status: "skipped", detail: "No connection to remove it with; it fails once our endpoint answers 401." };
        try { await found.client.deleteWebhook(table.webhookId); } catch (error) { if (!gone(error)) throw error; }
        return { status: "done", detail: null };
      }
      case "unipile_webhooks": {
        const credentials = await getPlatformCredentials("unipile");
        if (credentials) await unregisterUnipileWebhooks((await import("@/lib/tenancy/scope")).currentOrganizationId(), credentials);
        return { status: "done", detail: "This organization's registrations removed (best effort; deliveries for it are refused either way)." };
      }
      case "r2_object": {
        await (deps.r2?.delete ?? deleteObject)(resource.ref);
        return { status: "done", detail: null };
      }
      default:
        return { status: "skipped", detail: "Nothing to do outside PostgreSQL." };
    }
  } catch (error) {
    return { status: "failed", detail: message(error) };
  }
}

/** Check a done resource really is gone or disconnected. */
export async function verifyExternal(resource: ResourceSpec, deps: ExternalDeps = {}): Promise<{ ok: boolean; detail: string | null }> {
  try {
    switch (resource.kind) {
      case "baserow_workspace": {
        if (resource.action !== "delete") return { ok: true, detail: null };
        const found = await baserowClientForWorkspace(resource.ref, deps);
        if (!found) return { ok: true, detail: null };
        const still = (await found.client.workspaces()).some((w) => w.id === found.row.baserowWorkspaceId);
        return { ok: !still, detail: still ? "Baserow still lists the workspace." : null };
      }
      case "r2_object": {
        const head = await (deps.r2?.head ?? headRecording)(resource.ref);
        return { ok: head === null, detail: head === null ? null : "The object is still there." };
      }
      default:
        return { ok: true, detail: null };
    }
  } catch (error) {
    return { ok: false, detail: message(error) };
  }
}

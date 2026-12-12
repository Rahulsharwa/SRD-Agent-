import "server-only";

import { NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext, type OrgContext } from "@/lib/auth/context";
import { LeadListError } from "@/lib/leads/lists.server";
import { ImportFileError } from "./parse";
import { ImportError } from "./runs.server";

type HasHeaders = Parameters<typeof withOrgContext>[0];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A route for imports and lead lists: the organization scope, and our errors as 4xx. */
export async function leadDataRoute(request: HasHeaders, fn: (ctx: OrgContext) => Promise<unknown>): Promise<Response> {
  try {
    const result = await withOrgContext(request, fn);
    return result instanceof Response ? result : NextResponse.json(result);
  } catch (error) {
    const auth = authContextErrorResponse(error);
    if (auth) return auth;
    if (error instanceof ImportError || error instanceof LeadListError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof ImportFileError) return NextResponse.json({ error: error.message }, { status: 400 });
    throw error;
  }
}

/** An id from the path; anything but a uuid is a 404, never a database error. */
export function idParam(id: string): string {
  if (!UUID.test(id)) throw new ImportError("Not found", 404);
  return id;
}

export async function jsonOf(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ImportError("Send a JSON object");
  return body as Record<string, unknown>;
}

export const actor = (ctx: OrgContext) => ctx.userName || ctx.userEmail;

export function personIdsOf(body: Record<string, unknown>): string[] {
  const ids = body.personIds;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && UUID.test(id))) throw new ImportError("personIds must be a list of lead ids");
  if (ids.length > 5000) throw new ImportError("At most 5,000 leads at a time");
  return ids as string[];
}

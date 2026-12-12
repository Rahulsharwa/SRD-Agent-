import "server-only";

import { NextResponse, type NextRequest } from "next/server";
import { authContextErrorResponse, requirePermission, withOrgContext, type OrgContext } from "@/lib/auth/context";
import { safeMessage } from "@/lib/social/redact";
import { BaserowError } from "./client";
import { BaserowConnectionError } from "./connections.server";

/**
 * Every /api/baserow route: opens the organization scope once, requires
 * `integrations: manage` (owners and admins: these routes manage
 * credentials), and turns errors into answers that never carry a secret or a
 * raw provider body.
 */
export async function baserowRoute(request: NextRequest, handler: (ctx: OrgContext) => Promise<unknown>): Promise<Response> {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { integrations: ["manage"] });
      const result = await handler(ctx);
      return result instanceof Response ? result : NextResponse.json(result ?? { ok: true });
    });
  } catch (error) {
    const denied = authContextErrorResponse(error);
    if (denied) return denied;
    if (error instanceof BaserowConnectionError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof BaserowError) return NextResponse.json({ error: safeMessage(error.message) }, { status: 502 });
    console.error(`[baserow] ${request.method} ${request.nextUrl.pathname}: ${safeMessage(error)}`);
    return NextResponse.json({ error: "Something went wrong. Try again." }, { status: 500 });
  }
}

export async function jsonBody(request: NextRequest): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new BaserowConnectionError("Invalid request body.");
  return body as Record<string, unknown>;
}

export const actorName = (ctx: OrgContext) => ctx.userName || ctx.userEmail || null;

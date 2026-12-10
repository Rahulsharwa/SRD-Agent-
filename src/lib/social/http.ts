import "server-only";

import { NextResponse, type NextRequest } from "next/server";
import { authContextErrorResponse, requirePermission, withOrgContext, type OrgContext } from "@/lib/auth/context";
import { BaserowError } from "./baserow";
import { safeMessage } from "./redact";
import { SocialSettingsError } from "./settings.server";
import { ZernioError } from "./zernio";

/**
 * Every /api/social route: opens the organization scope once
 * (withOrgContext), applies the permission, and turns errors into answers
 * that never carry a secret or a raw provider body.
 *
 * Permissions: connecting Baserow/Zernio, accounts, the field mapping and
 * the schedule are `integrations: manage` (owners and admins); reviewing,
 * publishing and retrying are open to every member.
 */
export async function socialRoute(
  request: NextRequest,
  options: { manage?: boolean },
  handler: (ctx: OrgContext) => Promise<unknown>,
): Promise<Response> {
  try {
    return await withOrgContext(request, async (ctx) => {
      if (options.manage) requirePermission(ctx, { integrations: ["manage"] });
      const result = await handler(ctx);
      return result instanceof Response ? result : NextResponse.json(result ?? { ok: true });
    });
  } catch (error) {
    const denied = authContextErrorResponse(error);
    if (denied) return denied;
    if (error instanceof SocialSettingsError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof BaserowError) return NextResponse.json({ error: error.message }, { status: 502 });
    if (error instanceof ZernioError) return NextResponse.json({ error: error.message }, { status: error.status === 429 ? 429 : 502 });
    console.error(`[social] ${request.method} ${request.nextUrl.pathname}: ${safeMessage(error)}`);
    return NextResponse.json({ error: "Something went wrong. Try again." }, { status: 500 });
  }
}

export async function jsonBody(request: NextRequest): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SocialSettingsError("Invalid request body.", 400);
  return body as Record<string, unknown>;
}

export function actorOf(ctx: OrgContext) {
  return { userId: ctx.userId, name: ctx.userName || ctx.userEmail };
}

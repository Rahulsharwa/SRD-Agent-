import { NextRequest, NextResponse } from "next/server";
import { verifyUnsubscribeToken } from "@/lib/outreach/unsubscribeToken";
import { suppress, suppressEverywhere, type SuppressInput } from "@/lib/suppression/service";
import { runInOrganization } from "@/lib/tenancy/scope";

// POST /api/outreach/unsubscribe — { token } — public, no auth (see proxy.ts).
// Token is a stateless signed email (see lib/outreach/unsubscribeToken.ts),
// so this endpoint can only ever suppress the one address it was issued for.
// A v2 token carries the organization that mailed it and the scope is opened
// from that; a legacy token names none, so the address is suppressed in every
// organization whose outreach leads contain it.
export async function POST(req: NextRequest) {
  // Two callers with different shapes:
  //  - the /unsubscribe page posts JSON { token }
  //  - RFC 8058 one-click (Gmail/Outlook's native Unsubscribe button) posts
  //    "List-Unsubscribe=One-Click" as form data with the token in the query
  //    string, so fall back to ?token= when the body has none.
  let token = new URL(req.url).searchParams.get("token") ?? undefined;
  if (!token) {
    try {
      const body = (await req.json()) as { token?: string };
      token = body.token;
    } catch {
      token = undefined;
    }
  }
  if (!token) {
    return NextResponse.json({ error: "token is required" }, { status: 400 });
  }

  const result = verifyUnsubscribeToken(token);
  if (!result.ok) {
    return NextResponse.json({ error: "invalid or expired unsubscribe link" }, { status: 400 });
  }

  // An unsubscribe is the person's: Do Not Contact everywhere (plan §5.1).
  const input: SuppressInput & { email: string } = {
    event: "unsubscribe", email: result.email, note: "One-click unsubscribe link", source: "unsubscribe_link",
    actor: { type: "integration", ref: "unsubscribe-link" },
  };
  if (result.organizationId) {
    await runInOrganization(result.organizationId, () => suppress(input));
  } else {
    await suppressEverywhere(input);
  }

  return NextResponse.json({ ok: true, email: result.email });
}

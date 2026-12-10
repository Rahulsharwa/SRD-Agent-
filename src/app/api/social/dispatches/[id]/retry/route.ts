import type { NextRequest } from "next/server";
import { socialRoute } from "@/lib/social/http";
import { dispatchView } from "@/lib/social/posts.server";
import { loadDeps, publishDispatch } from "@/lib/social/publisher.server";
import { SocialSettingsError } from "@/lib/social/settings.server";
import { db } from "@/lib/db";
import { and, eq } from "drizzle-orm";
import { inOrg } from "@/lib/tenancy/scope";
import { socialAccounts } from "@/lib/social/schema";

type Ctx = { params: Promise<{ id: string }> };

// POST /api/social/dispatches/:id/retry — controlled retry of an eligible failure (same idempotency key, or Zernio's own retry once it holds the post).
export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return socialRoute(request, {}, async () => {
    const deps = await loadDeps();
    if (!deps) throw new SocialSettingsError("Connect Baserow and Zernio in Settings → Social Media.", 409);
    const row = await publishDispatch(deps, id, "retry");
    const [account] = await db.select().from(socialAccounts).where(and(inOrg(socialAccounts), eq(socialAccounts.id, row.socialAccountId))).limit(1);
    return dispatchView(row, account);
  });
}

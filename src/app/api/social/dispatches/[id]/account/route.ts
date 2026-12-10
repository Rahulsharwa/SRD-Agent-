import type { NextRequest } from "next/server";
import { jsonBody, socialRoute } from "@/lib/social/http";
import { changeDispatchAccount } from "@/lib/social/posts.server";
import { SocialSettingsError } from "@/lib/social/settings.server";

type Ctx = { params: Promise<{ id: string }> };

// PUT /api/social/dispatches/:id/account — { accountId }: another connected account of the same platform.
export async function PUT(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return socialRoute(request, {}, async () => {
    const { accountId } = await jsonBody(request);
    if (typeof accountId !== "string") throw new SocialSettingsError("Choose an account.", 400);
    return changeDispatchAccount(id, accountId);
  });
}

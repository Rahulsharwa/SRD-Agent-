import type { NextRequest } from "next/server";
import { jsonBody, socialRoute } from "@/lib/social/http";
import { disconnectConnection, saveZernioConnection } from "@/lib/social/settings.server";

// PUT /api/social/settings/zernio — { apiKey?, webhookSecret? }: lists profiles to verify, then saves (encrypted).
export async function PUT(request: NextRequest) {
  return socialRoute(request, { manage: true }, async () => saveZernioConnection(await jsonBody(request)));
}

export async function DELETE(request: NextRequest) {
  return socialRoute(request, { manage: true }, async () => disconnectConnection("zernio"));
}

import type { NextRequest } from "next/server";
import { jsonBody, socialRoute } from "@/lib/social/http";
import { disconnectConnection, saveBaserowConnection } from "@/lib/social/settings.server";

// PUT /api/social/settings/baserow — { origin, token? }: read-only check, then save (token encrypted).
export async function PUT(request: NextRequest) {
  return socialRoute(request, { manage: true }, async () => saveBaserowConnection(await jsonBody(request)));
}

// DELETE — forget the connection (Baserow writes stop).
export async function DELETE(request: NextRequest) {
  return socialRoute(request, { manage: true }, async () => disconnectConnection("baserow"));
}

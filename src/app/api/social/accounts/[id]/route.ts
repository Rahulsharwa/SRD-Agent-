import type { NextRequest } from "next/server";
import { disconnectAccount } from "@/lib/social/accounts.server";
import { socialRoute } from "@/lib/social/http";

type Ctx = { params: Promise<{ id: string }> };

// DELETE /api/social/accounts/:id — disconnect in Zernio and here; pending dispatches are cancelled.
export async function DELETE(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return socialRoute(request, { manage: true }, async () => disconnectAccount(id));
}

import type { NextRequest } from "next/server";
import { listAccounts, syncAccounts } from "@/lib/social/accounts.server";
import { socialRoute } from "@/lib/social/http";

export async function GET(request: NextRequest) {
  return socialRoute(request, {}, async () => ({ accounts: await listAccounts() }));
}

// POST /api/social/accounts — re-read the profile's accounts from Zernio.
export async function POST(request: NextRequest) {
  return socialRoute(request, { manage: true }, async () => ({ accounts: await syncAccounts() }));
}

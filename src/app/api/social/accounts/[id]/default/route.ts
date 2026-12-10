import type { NextRequest } from "next/server";
import { setDefaultAccount } from "@/lib/social/accounts.server";
import { socialRoute } from "@/lib/social/http";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return socialRoute(request, { manage: true }, async () => setDefaultAccount(id));
}

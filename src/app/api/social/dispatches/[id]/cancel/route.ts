import type { NextRequest } from "next/server";
import { socialRoute } from "@/lib/social/http";
import { cancelDispatch } from "@/lib/social/posts.server";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return socialRoute(request, {}, async () => cancelDispatch(id));
}

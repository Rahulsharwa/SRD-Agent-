import type { NextRequest } from "next/server";
import { baserowRoute } from "@/lib/baserow/http";
import { checkWorkspaceStructure } from "@/lib/baserow/structure.server";

// POST /api/baserow/structure/:purpose/check — live structure check against the blueprint; read-only in Baserow, stored in the registry.
export async function POST(request: NextRequest, { params }: { params: Promise<{ purpose: string }> }) {
  return baserowRoute(request, async () => checkWorkspaceStructure((await params).purpose));
}

import type { NextRequest } from "next/server";
import { idParam, leadDataRoute } from "@/lib/imports/http";
import { cancelImportRun } from "@/lib/imports/runs.server";

type Params = { params: Promise<{ id: string }> };

// POST — stops the import; what was already committed stays.
export async function POST(request: NextRequest, { params }: Params) {
  return leadDataRoute(request, async () => cancelImportRun(idParam((await params).id)));
}

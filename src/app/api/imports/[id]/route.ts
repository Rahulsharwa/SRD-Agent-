import type { NextRequest } from "next/server";
import { idParam, leadDataRoute } from "@/lib/imports/http";
import { ImportError, getImportRun } from "@/lib/imports/runs.server";

export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };

// GET — progress and counts.
export async function GET(request: NextRequest, { params }: Params) {
  return leadDataRoute(request, async () => {
    const run = await getImportRun(idParam((await params).id));
    if (!run) throw new ImportError("Import not found", 404);
    return run;
  });
}

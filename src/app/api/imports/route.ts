import type { NextRequest } from "next/server";
import { actor, leadDataRoute } from "@/lib/imports/http";
import { ImportError, createImportRun, listImportRuns } from "@/lib/imports/runs.server";

export const dynamic = "force-dynamic";

// GET — the organization's recent background imports.
export async function GET(request: NextRequest) {
  return leadDataRoute(request, async () => ({ runs: await listImportRuns(Number(request.nextUrl.searchParams.get("limit") ?? 20)) }));
}

// POST — multipart `file`: parsed and stored; nothing is imported until /start.
export async function POST(request: NextRequest) {
  return leadDataRoute(request, async (ctx) => {
    const form = await request.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) throw new ImportError("Choose a file to upload");
    return createImportRun({ name: file.name, buffer: await file.arrayBuffer() }, actor(ctx));
  });
}

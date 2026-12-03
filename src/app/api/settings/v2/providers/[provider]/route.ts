import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { disconnectProvider, readBaserowTables, saveProvider, testProvider } from "@/lib/v2/provider-config";
import { ProviderCheckError } from "@/lib/v2/provider-checks";
import { isProviderKey, type ProviderKey } from "@/lib/v2/providers";

type Context = { params: Promise<{ provider: string }> };

async function manage(request: Request, { params }: Context, action: (key: ProviderKey) => Promise<unknown>) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { integrations: ["manage"] });
      const { provider } = await params;
      if (!isProviderKey(provider)) return Response.json({ error: "Unknown provider." }, { status: 404 });
      return Response.json(await action(provider));
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json(
      { error: error instanceof ProviderCheckError ? error.message : "The provider configuration request failed." },
      { status: error instanceof ProviderCheckError ? 400 : 500 },
    );
  }
}

export function PUT(request: Request, context: Context) {
  return manage(request, context, async (key) => saveProvider(key, await request.json().catch(() => null)));
}

export function POST(request: Request, context: Context) {
  return manage(request, context, async (key) => {
    const body = await request.json().catch(() => null);
    if (body?.action === "tables" && key === "baserow") return readBaserowTables();
    if (body?.action === "sender" && key === "emailit") return testProvider(key, true);
    if (body?.action === "test") return testProvider(key, false);
    throw new ProviderCheckError("Unknown provider action.");
  });
}

export function DELETE(request: Request, context: Context) {
  return manage(request, context, disconnectProvider);
}

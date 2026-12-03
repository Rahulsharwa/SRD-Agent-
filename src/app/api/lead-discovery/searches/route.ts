import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { discoveryEntrySchema } from "@/lib/v2/discovery";
import { recordDiscovery } from "@/lib/v2/discovery-store";

export async function POST(request: Request) {
  try {
    return await withOrgContext(request, async () => {
      const parsed = discoveryEntrySchema.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Invalid search criteria." }, { status: 400 });
      return Response.json(await recordDiscovery(parsed.data), { status: 201 });
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json({ error: "Could not save the search." }, { status: 500 });
  }
}

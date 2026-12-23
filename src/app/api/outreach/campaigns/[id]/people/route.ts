import { IntelligenceError } from "@/lib/outreach/intelligence/errors";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { addAudience, audienceFilter, audiencePage, discoveryAudience, MAX_AUDIENCE } from "@/lib/outreach/intelligence/audience";
import { getCampaign } from "@/lib/outreach/campaigns";
import { discoveryHistory } from "@/lib/v2/discovery-store";
import { withOrgContext, authContextErrorResponse } from "@/lib/auth/context";

type Params = { params: Promise<{ id: string }> };
const limits = z.array(z.string().max(50)).max(MAX_AUDIENCE);
const addInput = z.union([
  z.object({ personIds: limits }),
  z.object({ filter: audienceFilter, selection: z.union([z.object({ ids: limits }), z.object({ all: z.literal(true), except: limits })]) }),
]);

export async function GET(req: NextRequest, { params }: Params) {
  try {
    return await withOrgContext(req, async () => {
      const { id } = await params;
      if (!z.uuid().safeParse(id).success || !await getCampaign(id)) return NextResponse.json({ error: "Campaign unavailable." }, { status: 404 });
      const filter = audienceFilter.parse(Object.fromEntries(req.nextUrl.searchParams));
      const page = z.coerce.number().int().min(1).max(10000).parse(req.nextUrl.searchParams.get("page") ?? 1);
      const result = await audiencePage(filter, page);
      const first = page === 1 && filter.source === "people";
      const [{ saved }, discovered] = first ? await Promise.all([discoveryHistory(), discoveryAudience()]) : [{ saved: [] }, null];
      return NextResponse.json({ ...result, saved: saved.map((item) => ({ id: item.id, name: item.criteria.name })), discovered });
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? NextResponse.json({ error: "Could not load this audience. Check the source connection and filters." }, { status: 400 });
  }
}

export async function POST(req: NextRequest, { params }: Params) {
  try {
    return await withOrgContext(req, async () => {
      const { id } = await params;
      const input = addInput.parse(await req.json());
      const result = "personIds" in input ? await addAudience(z.uuid().parse(id), audienceFilter.parse({}), { ids: input.personIds })
        : await addAudience(z.uuid().parse(id), input.filter, input.selection);
      return NextResponse.json(result);
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? NextResponse.json({ error: error instanceof z.ZodError
      ? "Invalid audience selection." : error instanceof IntelligenceError ? error.message : "Could not add the selected people." }, { status: 400 });
  }
}

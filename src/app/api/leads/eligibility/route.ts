import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { eligibilityFor } from "@/lib/suppression/eligibility.server";
import { suppressionFreshness } from "@/lib/suppression/freshness.server";
import { ELIGIBILITY_LABEL } from "@/lib/suppression/rules";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /api/leads/eligibility?ids=<uuid>,<uuid>… (at most 500) — email Outreach Eligibility.
export async function GET(req: NextRequest) {
  try {
    return await withOrgContext(req, async () => {
      const ids = (req.nextUrl.searchParams.get("ids") ?? "").split(",").map((id) => id.trim()).filter((id) => UUID.test(id));
      const [people, freshness] = await Promise.all([eligibilityFor(ids), suppressionFreshness()]);
      return NextResponse.json({
        people: people.map((row) => ({ ...row, label: ELIGIBILITY_LABEL[row.eligibility] })),
        freshness: { state: freshness.state, ageMinutes: freshness.ageMinutes },
      });
    });
  } catch (error) {
    const auth = authContextErrorResponse(error);
    if (auth) return auth;
    throw error;
  }
}

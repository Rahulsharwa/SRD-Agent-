import type { NextRequest } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { listCalcomBookingLinks } from "@/lib/calcom/bookingLinks.server";

/** The organization's Cal.com event types, for the CRM booking link picker (never throws for Cal.com failures). */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async () => Response.json(await listCalcomBookingLinks()));
  } catch (error) {
    const denied = authContextErrorResponse(error);
    if (denied) return denied;
    console.error("[crm:booking-links]", error);
    return Response.json({ error: "Could not load booking links" }, { status: 500 });
  }
}

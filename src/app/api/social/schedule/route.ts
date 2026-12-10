import type { NextRequest } from "next/server";
import { jsonBody, socialRoute } from "@/lib/social/http";
import { loadSocialSettings, saveSchedule } from "@/lib/social/settings.server";

export async function GET(request: NextRequest) {
  return socialRoute(request, {}, async () => (await loadSocialSettings()).schedule);
}

// PUT /api/social/schedule — { timeZone, slots: ["HH:MM"], autoPost } (admins).
export async function PUT(request: NextRequest) {
  return socialRoute(request, { manage: true }, async (ctx) => saveSchedule(await jsonBody(request), ctx.userEmail));
}

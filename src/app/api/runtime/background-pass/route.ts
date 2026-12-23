import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { runBackgroundPass } from "@/lib/runtime/backgroundPass";

/**
 * POST /api/runtime/background-pass — one pass of the background work
 * (src/lib/runtime/backgroundPass.ts), for a serverless deployment where the
 * in-process loops do not run. A scheduler (Vercel Cron, with GET, or any
 * external cron, with POST) calls it with `Authorization: Bearer
 * <CRON_SECRET>`; proxy.ts lets that header through (CRON_PATHS) and this
 * checks it again. Without CRON_SECRET it refuses everyone. A second call in
 * the same minute does nothing (docs/deploy-vercel.md).
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const result = await runBackgroundPass();
  if (result.ran && result.steps.some((s) => !s.ok)) console.error("[background-pass]", JSON.stringify(result));
  return NextResponse.json(result);
}

/** Vercel Cron sends GET; the same secret, the same pass. */
export const GET = POST;

import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { lifecycle, readiness, type ReadinessInput } from "@/lib/runtime/lifecycle";

/**
 * Readiness: should this instance receive traffic? The load balancer and the
 * deploy script poll it (docs/deploy-oci.md). 200 when the database answers
 * within 2 s, the background loops have started and no shutdown is under
 * way; 503 with the failing checks otherwise. Public in proxy.ts; it reports
 * only this process's state, never organization data.
 */
export const dynamic = "force-dynamic";

const DB_TIMEOUT_MS = 2_000;

async function database(): Promise<ReadinessInput["database"]> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      db.execute(sql`select 1`),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), DB_TIMEOUT_MS); }),
    ]);
    return { ok: true, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, reason: error instanceof Error && error.message === "timeout" ? "timeout" : "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

export async function GET() {
  const state = lifecycle();
  const result = readiness({ database: await database(), workersStarted: state.workersStarted, shuttingDown: state.shuttingDown });
  return NextResponse.json(
    { status: result.ready ? "ready" : "not_ready", checks: result.checks, version: process.env.APP_VERSION ?? null, commit: process.env.GIT_COMMIT ?? null },
    { status: result.ready ? 200 : 503, headers: { "cache-control": "no-store" } },
  );
}

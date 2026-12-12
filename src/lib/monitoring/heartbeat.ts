import "server-only";

import { hostname } from "node:os";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";

/**
 * Background loops report that they are alive (plan §9, "worker heartbeat
 * missing"). One row per loop and process; written at most every 30 s per
 * loop, fire-and-forget: a failed beat is logged once and never reaches the
 * loop that called it.
 */

const INSTANCE = `${hostname()}:${process.pid}`;
const MIN_GAP_MS = 30_000;
const last = new Map<string, number>();
let warned = false;

export function beat(worker: string, detail?: Record<string, unknown>): void {
  const now = Date.now();
  if (now - (last.get(worker) ?? 0) < MIN_GAP_MS) return;
  last.set(worker, now);
  db.execute(sql`
    insert into worker_heartbeats (worker, instance, beat_at, detail) values (${worker}, ${INSTANCE}, now(), ${detail ? JSON.stringify(detail) : null}::jsonb)
    on conflict (worker, instance) do update set beat_at = excluded.beat_at, detail = excluded.detail`)
    .catch((error: unknown) => {
      if (warned) return;
      warned = true;
      console.warn(`[monitoring] heartbeat not recorded (${worker}):`, error instanceof Error ? error.message : error);
    });
}

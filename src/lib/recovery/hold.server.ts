import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { isRecoveryHeld, setRecoveryHoldOpen } from "@/lib/migration/controls";
import { recoveryHolds, type RecoveryHoldRow } from "./schema";

/**
 * The recovery hold (docs/baserow-cloud/plan.md §8). After an older backup is
 * restored, `scripts/recover-after-restore.ts --hold` opens one in the restored
 * database before the app starts; every outbound loop (isMigrationControlPaused)
 * and the outbound guard (src/lib/outbound/guard.server.ts) then refuse until
 * the recovery run releases it.
 *
 * The state is read from the database at boot (before any loop starts) and
 * every 15 s after, and pushed into migration/controls.ts. A database that
 * does not have the table yet (the migration not applied) has no hold; any
 * other read error keeps the last known state.
 */
const TTL_MS = 10_000;
const WATCH_MS = 15_000;
let cache: { at: number; hold: RecoveryHoldRow | null } | null = null;
let watch: ReturnType<typeof setInterval> | null = null;

const missingTable = (error: unknown) => (error as { code?: string; cause?: { code?: string } })?.code === "42P01"
  || (error as { cause?: { code?: string } })?.cause?.code === "42P01";

/** The open hold, or null. Cached 10 s; `force` reads the database. */
export async function openRecoveryHold(options: { force?: boolean } = {}): Promise<RecoveryHoldRow | null> {
  if (!options.force && cache && Date.now() - cache.at < TTL_MS) return cache.hold;
  try {
    const [hold] = await db.select().from(recoveryHolds).where(isNull(recoveryHolds.releasedAt)).limit(1);
    cache = { at: Date.now(), hold: hold ?? null };
  } catch (error) {
    if (!missingTable(error)) {
      console.error("[recovery] could not read the recovery hold; keeping the last known state:", error instanceof Error ? error.message : error);
      return cache?.hold ?? null;
    }
    cache = { at: Date.now(), hold: null };
  }
  setRecoveryHoldOpen(Boolean(cache.hold));
  return cache.hold;
}

/** Whether outbound work is held: an open hold in the database or RECOVERY_HOLD. */
export async function recoveryHeld(): Promise<boolean> {
  return Boolean(await openRecoveryHold()) || isRecoveryHeld();
}

/** Read the hold now and every 15 s after (instrumentation.ts, before the loops start). */
export async function startRecoveryHoldWatch(): Promise<void> {
  const hold = await openRecoveryHold({ force: true });
  if (hold) console.warn(`[recovery] outbound work is held since ${hold.createdAt.toISOString()}: ${hold.reason}. Run scripts/recover-after-restore.ts.`);
  if (watch) return;
  watch = setInterval(() => { void openRecoveryHold({ force: true }); }, WATCH_MS);
  watch.unref?.();
}

/** Open the hold (idempotent: an open one is returned as it is). */
export async function placeRecoveryHold(input: { reason: string; restorePoint: Date | null; by: string }): Promise<RecoveryHoldRow> {
  const existing = await openRecoveryHold({ force: true });
  if (existing) return existing;
  const [hold] = await db.insert(recoveryHolds).values({ reason: input.reason, restorePoint: input.restorePoint, createdBy: input.by })
    .onConflictDoNothing().returning();
  const current = hold ?? (await openRecoveryHold({ force: true }))!;
  cache = { at: Date.now(), hold: current };
  setRecoveryHoldOpen(true);
  return current;
}

/** Release the open hold with the recovery run's report. */
export async function releaseRecoveryHold(input: { id: string; by: string; report: Record<string, unknown> }): Promise<boolean> {
  const [released] = await db.update(recoveryHolds).set({ releasedAt: new Date(), releasedBy: input.by, report: input.report })
    .where(and(eq(recoveryHolds.id, input.id), isNull(recoveryHolds.releasedAt))).returning({ id: recoveryHolds.id });
  await openRecoveryHold({ force: true });
  return Boolean(released);
}

/** Record a report on the open hold without releasing it (a dry run or a run with problems). */
export async function noteRecoveryReport(id: string, report: Record<string, unknown>): Promise<void> {
  await db.update(recoveryHolds).set({ report }).where(and(eq(recoveryHolds.id, id), isNull(recoveryHolds.releasedAt)));
}

/**
 * After restoring PostgreSQL from an older backup (docs/baserow-cloud/plan.md
 * §8; runbook: docs/baserow-cloud/recovery.md). Run against the RESTORED
 * database, before the app starts sending:
 *
 *   bun run --conditions=react-server scripts/recover-after-restore.ts --hold [--since <ISO time>] [--reason "…"]
 *       open the recovery hold: nothing is sent, published, called or synced
 *       to Baserow until it is released. --since is the restore point; without
 *       it, the newest write in the restored database is taken.
 *   bun run --conditions=react-server scripts/recover-after-restore.ts [--org <id> …]
 *       dry run: what the recovery would record, settle, hold and re-suppress
 *   bun run --conditions=react-server scripts/recover-after-restore.ts --apply [--org <id> …]
 *       do it: Gmail and Emailit sends since the restore point recorded, so
 *       none is sent twice; bounces, complaints and unsubscribes re-applied;
 *       Baserow Suppressions and Do Not Contact read back. Releases the hold
 *       when nothing blocked (a mailbox or table that could not be read);
 *       otherwise the hold stays and the report says why.
 *   … --apply --release-anyway   release even with blocking problems (a person decided)
 *   … --deleted-orgs <ledger.jsonl>
 *       organizations deleted after the restore point (the deletion ledger,
 *       src/lib/offboarding/ledger.ts) are deleted again before anything else
 *   … --deleted-orgs <ledger.jsonl> --ledger-only [--apply]   only that (the restore drill)
 *   … --status   show the hold
 *
 * The report has counts and ids only. Needs `--conditions=react-server`.
 */
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const values = (name: string) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));

async function main() {
  const hold = await import("@/lib/recovery/hold.server");
  const { runRecovery, estimateRestorePoint } = await import("@/lib/recovery/recover.server");
  const by = `script:${process.env.USER ?? "operator"}`;

  if (flag("--status")) {
    const open = await hold.openRecoveryHold({ force: true });
    console.log(open ? `Hold open since ${open.createdAt.toISOString()} (restore point ${open.restorePoint?.toISOString() ?? "unknown"}): ${open.reason}` : "No recovery hold is open.");
    return;
  }

  if (flag("--hold")) {
    const since = value("--since") ? new Date(value("--since")!) : await estimateRestorePoint();
    if (since && Number.isNaN(since.getTime())) throw new Error("--since is not a time");
    const placed = await hold.placeRecoveryHold({ reason: value("--reason") ?? "Database restored from a backup", restorePoint: since, by });
    console.log(`Recovery hold ${placed.id} open; restore point ${placed.restorePoint?.toISOString() ?? "unknown"}. Nothing goes out until the recovery run releases it.`);
    return;
  }

  const open = await hold.openRecoveryHold({ force: true });
  const sinceArg = value("--since");
  const since = sinceArg ? new Date(sinceArg) : open?.restorePoint ?? await estimateRestorePoint();
  if (!since || Number.isNaN(since.getTime())) throw new Error("No restore point: pass --since <ISO time>.");
  const apply = flag("--apply");
  if (apply && !open) throw new Error("Open the hold first (--hold), so nothing is sent while the recovery runs.");

  const ledger = value("--deleted-orgs");
  if (ledger) {
    const { reapplyDeletions } = await import("@/lib/offboarding/ledger");
    const result = await reapplyDeletions(readFileSync(ledger, "utf8"), { apply });
    console.log(`Deleted organizations in the ledger: ${result.listed}; present in this database: ${result.present.length}${apply ? `; deleted again: ${result.deleted}` : ""}${result.invalid ? `; unreadable lines: ${result.invalid}` : ""}.`);
    if (flag("--ledger-only")) return;
  }

  console.log(`${apply ? "Recovering" : "Dry run"} from ${since.toISOString()}…`);
  const report = await runRecovery({ since, apply, organizationIds: values("--org") });
  for (const org of report.organizations) {
    const parts = [
      `gmail ${JSON.stringify(org.gmail)}`, `emailit ${JSON.stringify(org.emailit)}`, `baserow ${JSON.stringify(org.baserow)}`,
    ];
    console.log(`\n${org.organizationId}\n  ${parts.join("\n  ")}${org.errors.length ? `\n  problems:\n    - ${org.errors.join("\n    - ")}` : ""}`);
  }
  console.log(`\n${report.blocking} blocking problem(s).`);
  if (!apply) return;
  if (report.blocking && !flag("--release-anyway")) {
    await hold.noteRecoveryReport(open!.id, report);
    console.log("The hold stays open. Fix the problems above and run again, or pass --release-anyway once a person has decided.");
    process.exitCode = 2;
    return;
  }
  await hold.releaseRecoveryHold({ id: open!.id, by, report });
  console.log("Recovery hold released: sending resumes on the next tick.");
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

/**
 * Organization deletions by hand (docs/baserow-cloud/plan.md §3.9) — the same
 * runner the platform job `tenant-deletion` uses.
 *
 *   bun run --conditions=react-server scripts/run-tenant-deletion.ts --list
 *   … --run [--job <id>]          advance every open deletion (or one)
 *   … --cancel <job id>           only before anything outside was deleted
 *
 * Requesting a deletion is the owner's (Settings, or POST
 * /api/organization/deletion); this script never starts one.
 */
import { desc } from "drizzle-orm";

const args = process.argv.slice(2);
const value = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };

async function main() {
  const { db } = await import("@/lib/db");
  const { tenantDeletionJobs } = await import("@/lib/offboarding/schema");
  const { DELETION_STEPS } = await import("@/lib/offboarding/steps");
  const jobs = await import("@/lib/offboarding/jobs.server");
  if (args.includes("--cancel")) {
    const id = value("--cancel");
    if (!id) throw new Error("--cancel needs a job id");
    console.log((await jobs.cancelOrganizationDeletion(id, "script")) ? "Cancelled." : "Not cancelled: it is past the external step, finished, or running right now.");
  } else if (args.includes("--run")) {
    const id = value("--job");
    if (id) {
      const job = await jobs.runDeletionJob(id);
      console.log(job ? `${job.status} at ${DELETION_STEPS[job.step]?.key ?? "end"}${job.error ? ` — ${job.error}` : ""}` : "Not claimed (finished, or another runner holds it).");
    } else {
      console.log(await jobs.runTenantDeletions());
    }
  }
  const rows = await db.select().from(tenantDeletionJobs).orderBy(desc(tenantDeletionJobs.requestedAt)).limit(20);
  for (const job of rows) {
    console.log(`${job.id}  ${job.organizationId}  ${job.status.padEnd(9)}  step ${job.step}/${DELETION_STEPS.length} ${DELETION_STEPS[job.step]?.key ?? "done"}${job.error ? `  (${job.error})` : ""}`);
  }
  if (!rows.length) console.log("No deletion jobs.");
  process.exit(0);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });

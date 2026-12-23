/**
 * The monthly restore drill (plan §8, docs/baserow-cloud/recovery.md): an
 * encrypted backup is checked, decrypted as it streams and restored into a
 * disposable database, then put through the same steps a real restore takes:
 *
 *   1. the sha256 beside the backup matches, and GCM authenticates every byte;
 *   2. pg_restore into RESTORE_DATABASE_URL (which must be empty, and is never
 *      DATABASE_URL);
 *   3. a recovery hold is placed in the copy, so nothing sends from it even if
 *      an app is pointed at it;
 *   4. the deletion ledger (TENANT_DELETION_LEDGER) is replayed: organizations
 *      deleted after the backup are deleted again, and the drill fails if any
 *      remains;
 *   5. the tenancy contract check runs against the copy;
 *   6. a summary of row counts is printed (counts only).
 *
 *   bun run --conditions=react-server scripts/restore-drill.ts --file <backup.dump.enc>
 *
 * Env: BACKUP_ENCRYPTION_KEY, RESTORE_DATABASE_URL, PG_RESTORE (default
 * `pg_restore`), TENANT_DELETION_LEDGER (optional). The recovery run itself
 * reads Gmail, Emailit and Baserow; in a drill run it by hand against the copy
 * (`DATABASE_URL=<copy> … recover-after-restore.ts`, a dry run) only when that
 * is wanted. Then run the e2es against the copy and drop it.
 */
import { spawn } from "node:child_process";
import { createDecipheriv, createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { backupKey, BACKUP_MAGIC, libpqEnv, splitCommand } from "./lib/backupFormat";

const args = process.argv.slice(2);
const value = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };

function run(command: string, argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c: Buffer) => { out += c.toString(); process.stdout.write(c); });
    child.stderr.on("data", (c: Buffer) => { out += c.toString(); process.stderr.write(c); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

async function main() {
  const file = value("--file");
  if (!file || !existsSync(file)) throw new Error("--file <backup.dump.enc> is required.");
  const target = process.env.RESTORE_DATABASE_URL;
  if (!target) throw new Error("RESTORE_DATABASE_URL is not set (an empty, disposable database).");
  if (process.env.DATABASE_URL && new URL(target).pathname === new URL(process.env.DATABASE_URL).pathname && new URL(target).host === new URL(process.env.DATABASE_URL).host) {
    throw new Error("RESTORE_DATABASE_URL is the same database as DATABASE_URL. A drill restores into a disposable copy.");
  }
  const key = backupKey();

  console.log("1. Checking the backup");
  const size = (await stat(file)).size;
  const sidecar = `${file}.json`;
  if (existsSync(sidecar)) {
    const meta = JSON.parse(readFileSync(sidecar, "utf8")) as { sha256: string };
    const hash = createHash("sha256");
    await pipeline(createReadStream(file), hash);
    if (hash.digest("hex") !== meta.sha256) throw new Error("The backup's sha256 does not match its .json: it is damaged or not the file that was written.");
    console.log("   sha256 matches.");
  } else {
    console.log("   No .json beside it; relying on the GCM tag alone.");
  }
  const handle = await open(file, "r");
  const head = Buffer.alloc(BACKUP_MAGIC.length + 12);
  await handle.read(head, 0, head.length, 0);
  const tag = Buffer.alloc(16);
  await handle.read(tag, 0, 16, size - 16);
  await handle.close();
  if (!head.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) throw new Error("Not an AgentSDR backup (bad header).");
  const decipher = createDecipheriv("aes-256-gcm", key, head.subarray(BACKUP_MAGIC.length), { authTagLength: 16 });
  decipher.setAuthTag(tag);

  console.log("2. Restoring into the disposable database");
  const env = { ...process.env, ...libpqEnv(target) };
  const [command, ...restoreArgs] = splitCommand(process.env.PG_RESTORE ?? "pg_restore");
  const child = spawn(command, [...restoreArgs, "--no-owner", "--no-privileges", "--exit-on-error", "--dbname", env.PGDATABASE!], { env, stdio: ["pipe", "inherit", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => { stderr += c.toString(); });
  const exited = new Promise<number>((resolve, reject) => { child.on("error", reject); child.on("close", (code) => resolve(code ?? 1)); });
  await pipeline(createReadStream(file, { start: head.length, end: size - 17 }), decipher, child.stdin);
  const code = await exited;
  if (code !== 0) throw new Error(`pg_restore exited with ${code}: ${stderr.trim().split("\n").slice(-3).join(" ")}`);
  console.log("   Restored; the GCM tag authenticated the whole backup.");

  const copy = { ...process.env, DATABASE_URL: target };
  const bun = process.execPath;
  console.log("3. Placing a recovery hold in the copy");
  const held = await run(bun, ["run", "--conditions=react-server", "scripts/recover-after-restore.ts", "--hold", "--reason", "restore drill"], copy);
  if (held.code !== 0) throw new Error("Placing the hold failed.");

  console.log("4. Replaying the deletion ledger");
  const ledger = process.env.TENANT_DELETION_LEDGER;
  if (ledger && existsSync(ledger)) {
    const replay = await run(bun, ["run", "--conditions=react-server", "scripts/recover-after-restore.ts", "--deleted-orgs", ledger, "--ledger-only", "--apply"], copy);
    if (replay.code !== 0) throw new Error("Replaying the ledger failed.");
    const check = await run(bun, ["run", "--conditions=react-server", "scripts/recover-after-restore.ts", "--deleted-orgs", ledger, "--ledger-only"], copy);
    if (!/present in this database: 0\b/.test(check.out)) throw new Error("A deleted organization is still in the restored copy.");
  } else {
    console.log("   No ledger (TENANT_DELETION_LEDGER unset or missing): skipped.");
  }

  console.log("5. Tenancy contract check on the copy");
  const contract = await run(bun, ["run", "--conditions=react-server", "scripts/check-organization-scope.ts", "--contract"], copy);
  if (contract.code !== 0) throw new Error("The contract check failed on the restored copy.");

  console.log("6. Row counts in the copy");
  const { default: postgres } = await import("postgres");
  const sql = postgres(target, { ssl: process.env.DATABASE_SSL === "disable" ? false : "prefer", max: 1 });
  const counts = await sql<{ table: string; n: number }[]>`
    select t as table, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I', t), false, true, '')))[1]::text::int as n
    from unnest(array['organizations','users','people','outreach_campaigns','outreach_emails','crm_records','baserow_workspaces']) as t
    where to_regclass(t) is not null`;
  for (const row of counts) console.log(`   ${row.table.padEnd(22)} ${row.n}`);
  await sql.end();
  console.log("\nDrill passed. Run the e2es against RESTORE_DATABASE_URL if wanted, then drop the copy.");
}

main().then(() => process.exit(0), (error) => {
  console.error(`Drill FAILED: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});

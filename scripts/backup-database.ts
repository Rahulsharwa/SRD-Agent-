/**
 * Encrypted logical backup of the database (docs/baserow-cloud/recovery.md).
 * The daily backup of plan §8: pg_dump's custom format, encrypted with
 * AES-256-GCM as it streams, written to BACKUP_DIR, and backups older than
 * BACKUP_RETENTION_DAYS (default 30) pruned there.
 *
 *   bun run scripts/backup-database.ts            back up DATABASE_URL, prune
 *   bun run scripts/backup-database.ts --no-prune
 *
 * Env:
 *   DATABASE_URL           the database (read only through libpq env vars, so
 *                          the password never appears in a process list)
 *   BACKUP_ENCRYPTION_KEY  32 bytes, base64 — kept apart from the database and
 *                          its backups, and different from
 *                          INTEGRATION_CREDENTIALS_KEY / BETTER_AUTH_SECRET
 *   BACKUP_DIR             where backups go: outside the repository and off
 *                          the database host (required)
 *   BACKUP_RETENTION_DAYS  default 30
 *   PG_DUMP                the pg_dump command (default `pg_dump`; it must be
 *                          the server's major version or newer)
 *
 * PITR (continuous WAL archiving) and the standby are the database host's, not
 * this script's; this is the copy you can restore anywhere.
 *
 * File layout: "ASDRBK1\n" | 12-byte IV | ciphertext | 16-byte GCM tag, plus a
 * `.json` beside it (sha256 of the whole file, size, time, database name — no
 * URL, no credentials). scripts/restore-drill.ts reads it back.
 */
import { spawn } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { backupKey, BACKUP_MAGIC, libpqEnv, splitCommand } from "./lib/backupFormat";

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set.");
  const key = backupKey();
  const dir = process.env.BACKUP_DIR;
  if (!dir) throw new Error("BACKUP_DIR is not set: a directory outside the repository and off the database host.");
  const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS ?? 30);
  if (!Number.isFinite(retentionDays) || retentionDays < 1) throw new Error("BACKUP_RETENTION_DAYS must be a positive number.");
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(dir, `agentsdr-${stamp}.dump.enc`);
  const partial = `${file}.partial`;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const hash = createHash("sha256");
  const out = createWriteStream(partial, { mode: 0o600 });
  const header = Buffer.concat([BACKUP_MAGIC, iv]);
  out.write(header);
  hash.update(header);

  const [command, ...args] = splitCommand(process.env.PG_DUMP ?? "pg_dump");
  const env = libpqEnv(url);
  const child = spawn(command, [...args, "--format=custom", "--no-owner", "--no-privileges"], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const exited = new Promise<number>((resolve, reject) => { child.on("error", reject); child.on("close", (code) => resolve(code ?? 1)); });

  let bytes = header.length;
  const hashing = new Transform({
    transform(chunk: Buffer, _enc, done) { hash.update(chunk); bytes += chunk.length; done(null, chunk); },
  });
  try {
    await pipeline(child.stdout, cipher, hashing, out, { end: false });
    const tag = cipher.getAuthTag();
    hash.update(tag);
    bytes += tag.length;
    await new Promise<void>((resolve, reject) => out.end(tag, (error?: Error | null) => (error ? reject(error) : resolve())));
    const code = await exited;
    if (code !== 0) throw new Error(`pg_dump exited with ${code}: ${stderr.trim().split("\n").slice(-3).join(" ")}`);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  await rename(partial, file);
  const meta = { file: file.split("/").pop(), sha256: hash.digest("hex"), bytes, createdAt: new Date().toISOString(), database: env.PGDATABASE, format: "pg_dump custom, AES-256-GCM (ASDRBK1)" };
  await writeFile(`${file}.json`, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  console.log(`Backup written: ${file} (${(bytes / 1024 / 1024).toFixed(1)} MiB, sha256 ${meta.sha256.slice(0, 12)}…)`);

  if (!process.argv.includes("--no-prune")) {
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    let pruned = 0;
    for (const name of await readdir(dir)) {
      if (!/^agentsdr-.*\.dump\.enc(\.json)?$/.test(name)) continue;
      const path = join(dir, name);
      if ((await stat(path)).mtimeMs < cutoff) { await rm(path); pruned += 1; }
    }
    console.log(`Pruned ${pruned} file(s) older than ${retentionDays} days.`);
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

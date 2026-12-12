/**
 * Shared by scripts/backup-database.ts and scripts/restore-drill.ts: the
 * backup file's header, the key, and how a database URL reaches pg_dump /
 * pg_restore (libpq env vars, never argv).
 */
export const BACKUP_MAGIC = Buffer.from("ASDRBK1\n");

/** BACKUP_ENCRYPTION_KEY: 32 bytes, base64. Refused if it reuses another secret. */
export function backupKey(env: Record<string, string | undefined> = process.env): Buffer {
  const raw = env.BACKUP_ENCRYPTION_KEY;
  if (!raw) throw new Error("BACKUP_ENCRYPTION_KEY is not set (32 bytes, base64: `openssl rand -base64 32`).");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("BACKUP_ENCRYPTION_KEY must be 32 bytes, base64.");
  for (const other of ["INTEGRATION_CREDENTIALS_KEY", "BETTER_AUTH_SECRET"]) {
    if (env[other] && env[other] === raw) throw new Error(`BACKUP_ENCRYPTION_KEY must not be the same as ${other}.`);
  }
  return key;
}

/** libpq environment for a postgres:// URL (PGPASSWORD stays out of the process list). */
export function libpqEnv(url: string): Record<string, string> {
  const u = new URL(url);
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("DATABASE_URL must be a postgres:// URL.");
  const env: Record<string, string> = {
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")),
  };
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  const sslmode = u.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  else if (process.env.DATABASE_SSL === "disable") env.PGSSLMODE = "disable";
  return env;
}

/** A command from an env var, split on spaces (e.g. a wrapper script, or `docker exec -i … pg_dump`). */
export function splitCommand(command: string): string[] {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) throw new Error("Empty command.");
  return parts;
}

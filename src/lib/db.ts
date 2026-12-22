import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "./schema";

// Credentials come from DATABASE_URL — never hardcode them here. The
// scripts/ migrations read the same variable, so the app and the schema
// tooling always point at the same database.
//
// The client is created on first use, not when this module loads: `next
// build` loads every route to collect page data, and a build must not need
// database credentials (the Docker build context carries no .env). A
// missing DATABASE_URL still fails loudly — at the first query.

/** DATABASE_URL, the one connection string this app reads. */
export function databaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.DATABASE_URL || undefined;
}

function createDb() {
  const connectionString = databaseUrl();
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set — copy .env.example to .env.local and fill it in");
  }

  /**
   * Pool size is deliberately small and configurable.
   *
   * This is now the app's ONLY pool — the LinkedIn half used to run a second
   * one through Prisma, which is what made the 50-connection ceiling on the
   * Azure server easy to hit. When it is exhausted every query in the app
   * fails at once with "remaining connection slots are reserved for roles with
   * the SUPERUSER attribute", so keep DB_POOL_MAX well under 50 across all
   * running instances — a rolling deploy briefly runs two containers.
   */
  const client = postgres(connectionString, {
    ssl: process.env.DATABASE_SSL === "disable" ? false : "require",
    max: Number(process.env.DB_POOL_MAX ?? 8),
    idle_timeout: 20,
  });
  return drizzle(client, { schema });
}

type Db = ReturnType<typeof createDb>;
let instance: Db | undefined;

/** The one Drizzle instance, created on first property access. */
export const db: Db = new Proxy({} as Db, {
  get(_, prop) {
    instance ??= createDb();
    const value = Reflect.get(instance, prop, instance);
    return typeof value === "function" ? value.bind(instance) : value;
  },
});

/**
 * The underlying postgres.js client, for the few callers that need its own
 * API (`unsafe` with positional parameters, `begin`). Not through `db`: the
 * Proxy binds functions, and a bound `sql` loses those properties.
 */
export function sqlClient(): Db["$client"] {
  instance ??= createDb();
  return instance.$client;
}

/** A unique-constraint violation (Postgres 23505), from postgres.js or wrapped by Drizzle. */
export function isUniqueViolation(error: unknown): boolean {
  const value = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return value?.code === "23505" || value?.cause?.code === "23505";
}

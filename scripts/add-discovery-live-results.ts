import { SQL } from "bun";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
const client = new SQL(process.env.DATABASE_URL, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
try {
  const ddl = await Bun.file(new URL("../db/migrations/discovery-live-results.sql", import.meta.url)).text();
  await client.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended('agentsdr:discovery-live-results', 0))`;
    await tx.unsafe(ddl);
  });
} finally {
  await client.close();
}

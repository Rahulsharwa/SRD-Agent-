import { SQL } from "bun";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
const client = new SQL(process.env.DATABASE_URL, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
try {
  const migration = await Bun.file(new URL("../db/migrations/campaign-intelligence.sql", import.meta.url)).text();
  await client.begin(async (tx) => { await tx.unsafe(migration); });
} finally {
  await client.close();
}

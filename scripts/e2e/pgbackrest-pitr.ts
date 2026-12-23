/**
 * Proves the OCI database image's backups (docker/postgres/, docs/deploy-oci.md
 * §8) on this machine, with an S3-compatible server standing in for OCI
 * Object Storage (Adobe S3Mock over HTTPS):
 *
 *   1. PostgreSQL starts with the exact command of docker-compose.oci-db.yml;
 *      pgbackrest-init creates the stanza and proves WAL reaches the repository.
 *   2. pgbackrest-backup full succeeds, is encrypted (aes-256-cbc) and is
 *      recorded in database_backups.
 *   3. Rows written after the backup, then a time T, then more rows; WAL is
 *      archived.
 *   4. pgbackrest-drill to T in a throwaway container: the copy holds exactly
 *      the rows written before T (the ones after the backup came from WAL;
 *      the ones after T are absent), pg_amcheck is clean, and the result line
 *      reports success; the drill is recorded as a restore_drill.
 *   5. A drill to a time before the backup fails, and says so.
 *   6. A real recovery (pgbackrest-restore): refused over a non-empty data
 *      directory; into an empty one it restores to T, the database starts
 *      with the production command, holds rows 1-200, takes writes and
 *      archives its new timeline.
 *   7. Disaster recovery with no original server: every container and volume
 *      is deleted, and a fresh one is rebuilt from what the offline record
 *      holds (repository location and the passphrase; no Vault, no old env
 *      file). A wrong passphrase reads nothing; the right one restores the
 *      newest data, following the timeline step 6 created.
 *
 *   bun run scripts/e2e/pgbackrest-pitr.ts
 *
 * Needs Docker. Everything it creates is removed at the end.
 */
import { $ } from "bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const id = `pitr-${process.pid}`;
const net = `${id}-net`;
const s3 = `${id}-s3`;
const db = `${id}-db`;
const recovered = `${id}-recovered`;
const volume = `${id}-data`;
const fresh = `${id}-fresh`;
const freshVolume = `${id}-fresh-data`;
const wrongVolume = `${id}-wrong-data`;
const image = `agentsdr-postgres:${id}`;
const bucket = "agentsdr-backups";
const work = mkdtempSync(join(tmpdir(), "agentsdr-pitr-"));
const envFile = join(work, "db.env");

// What /run/agentsdr/app.env carries on the VM, pointed at the stand-in.
writeFileSync(envFile, [
  "POSTGRES_USER=agentsdr",
  "POSTGRES_DB=agentsdr",
  "POSTGRES_PASSWORD=pitr-test-only",
  "PGBACKREST_PG1_USER=agentsdr",
  "PGBACKREST_REPO1_S3_ENDPOINT=s3mock",
  "PGBACKREST_REPO1_STORAGE_PORT=9191",
  "PGBACKREST_REPO1_STORAGE_VERIFY_TLS=n",
  "PGBACKREST_REPO1_S3_REGION=us-east-1",
  `PGBACKREST_REPO1_S3_BUCKET=${bucket}`,
  "PGBACKREST_REPO1_S3_KEY=test",
  "PGBACKREST_REPO1_S3_KEY_SECRET=test",
  "PGBACKREST_REPO1_CIPHER_PASS=pitr-test-only-passphrase",
  "",
].join("\n"));

let passed = 0;
function check(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(`FAILED: ${what}`);
  passed++;
  console.log(`  ok  ${what}`);
}

const psql = (query: string) => $`docker exec -u postgres ${db} psql -X -A -t -q -U agentsdr -d agentsdr -c ${query}`.text().then((s) => s.trim());

async function composeCommand(): Promise<string[]> {
  const compose = Bun.YAML.parse(await Bun.file("docker-compose.oci-db.yml").text()) as { services: { db: { command: string[] } } };
  // The production command, with WAL switched every 30 s instead of 15 min so the test is quick.
  return [...compose.services.db.command, "-c", "archive_timeout=30"];
}

async function drill(target: string, assertSql: string) {
  const res = await $`docker run --rm --network ${net} -u postgres --env-file ${envFile} -e DRILL_ASSERT_SQL=${assertSql} ${image} pgbackrest-drill ${target}`.nothrow().quiet();
  const out = res.stdout.toString() + res.stderr.toString();
  const line = out.split("\n").filter((l) => l.startsWith("DRILL_RESULT ")).pop();
  return { code: res.exitCode, out, result: line ? JSON.parse(line.slice("DRILL_RESULT ".length)) as { ok: boolean; message: string; gap_minutes?: number } : null };
}

async function main() {
  console.log("Setting up: image, S3 stand-in, database");
  await $`docker build -q -t ${image} docker/postgres`.quiet();
  await $`docker network create ${net}`.quiet();
  await $`docker run -d --name ${s3} --network ${net} --network-alias s3mock -e COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS=${bucket} adobe/s3mock:5.2.3`.quiet();
  for (let i = 0; ; i++) {
    const up = await $`docker run --rm --network ${net} curlimages/curl:8.11.1 -ksf -o /dev/null https://s3mock:9191/${bucket}`.nothrow().quiet();
    if (up.exitCode === 0) break;
    if (i > 60) throw new Error("S3Mock did not start");
    await Bun.sleep(1000);
  }
  await $`docker run -d --name ${db} --network ${net} --env-file ${envFile} ${image} ${await composeCommand()}`.quiet();
  for (let i = 0; ; i++) {
    const ready = await $`docker exec ${db} pg_isready -U agentsdr -d agentsdr`.nothrow().quiet();
    if (ready.exitCode === 0 && i > 1) break;
    if (i > 60) throw new Error("PostgreSQL did not start");
    await Bun.sleep(1000);
  }
  // The tables the drill and the recorder need (the real schema is applied by the app).
  await $`docker exec -i -u postgres ${db} psql -X -q -v ON_ERROR_STOP=1 -U agentsdr -d agentsdr < db/migrations/202612221600-database-backups.sql`.quiet();
  await psql("create table organizations (id serial primary key); create table schema_migrations (name text primary key); create table pitr_probe (n int primary key, at timestamptz not null default clock_timestamp())");

  console.log("\n1. Stanza and WAL archiving");
  const init = await $`docker exec -u postgres ${db} pgbackrest-init`.nothrow().quiet();
  check(init.exitCode === 0, `pgbackrest-init succeeds${init.exitCode ? `: ${init.stderr.toString().slice(-400)}` : ""}`);
  check((await psql("select current_setting('archive_mode')")) === "on", "archive_mode is on, with the production command");

  console.log("\n2. A full backup");
  await psql("insert into pitr_probe (n) select generate_series(1, 100)");
  const backup = await $`docker exec -u postgres ${db} pgbackrest-backup full`.nothrow().quiet();
  check(backup.exitCode === 0, `pgbackrest-backup full succeeds${backup.exitCode ? `: ${backup.stderr.toString().slice(-400)}` : ""}`);
  const info = JSON.parse(await $`docker exec -u postgres ${db} pgbackrest --stanza=agentsdr --output=json info`.text()) as { cipher: string; backup: { type: string }[] }[];
  check(info[0]?.cipher === "aes-256-cbc", "the repository is encrypted with aes-256-cbc");
  check(info[0]?.backup.some((b) => b.type === "full"), "pgBackRest lists the full backup");
  check((await psql("select count(*) from database_backups where kind = 'full' and ok and label is not null")) === "1", "the backup is recorded in database_backups");

  console.log("\n3. Writes after the backup, a target time, more writes");
  await psql("insert into pitr_probe (n) select generate_series(101, 200)");
  await Bun.sleep(1500);
  const target = await psql("select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'");
  await Bun.sleep(1500);
  await psql("insert into pitr_probe (n) select generate_series(201, 300)");
  const archived = await $`docker exec -u postgres ${db} pgbackrest --stanza=agentsdr check`.nothrow().quiet();
  check(archived.exitCode === 0, "WAL up to now is archived (pgbackrest check)");

  console.log(`\n4. Restore drill to ${target}`);
  const good = await drill(target, "select count(*) = 200 and min(n) = 1 and max(n) = 200 from pitr_probe");
  if (good.code !== 0) console.log(good.out.split("\n").slice(-25).join("\n"));
  check(good.code === 0, "the drill passes");
  check(good.result?.ok === true && typeof good.result.gap_minutes === "number", `it reports success (${good.result?.message})`);
  check(/DRILL_ASSERT_SQL holds/.test(good.out), "the copy holds rows 1-200 exactly: WAL replayed past the backup, and stopped at the target");
  check(/amcheck/.test(good.out) && !/corruption/.test(good.out), "pg_amcheck ran clean on the copy");
  await $`docker exec -u postgres ${db} pgbackrest-record restore_drill true ${JSON.stringify(good.result)}`.quiet();
  check((await psql("select count(*) from database_backups where kind = 'restore_drill' and ok")) === "1", "the drill is recorded as a restore_drill");

  console.log("\n5. A target before the first backup cannot be restored");
  const bad = await drill("2000-01-01 00:00:00+00", "select true");
  check(bad.code !== 0 && bad.result?.ok === false, `the drill fails and says so (${bad.result?.message})`);

  console.log(`\n6. A real recovery to ${target}`);
  await $`docker stop -t 60 ${db}`.quiet();
  const refused = await $`docker run --rm --volumes-from ${db} -u postgres --env-file ${envFile} ${image} pgbackrest-restore ${target}`.nothrow().quiet();
  check(refused.exitCode !== 0 && /not empty/.test(refused.stderr.toString()), "pgbackrest-restore refuses a data directory that is not empty");
  await $`docker volume create ${volume}`.quiet();
  const restore = await $`docker run --rm --network ${net} -u postgres --env-file ${envFile} -v ${volume}:/var/lib/postgresql/data ${image} pgbackrest-restore ${target}`.nothrow().quiet();
  check(restore.exitCode === 0, `pgbackrest-restore succeeds into an empty directory${restore.exitCode ? `: ${restore.stderr.toString().slice(-400)}` : ""}`);
  await $`docker run -d --name ${recovered} --network ${net} --env-file ${envFile} -v ${volume}:/var/lib/postgresql/data ${image} ${await composeCommand()}`.quiet();
  const onRecovered = (query: string) => $`docker exec -u postgres ${recovered} psql -X -A -t -q -U agentsdr -d agentsdr -c ${query}`.nothrow().text().then((t) => t.trim());
  for (let i = 0; (await onRecovered("select not pg_is_in_recovery()")) !== "t"; i++) {
    if (i > 120) throw new Error("the recovered database did not finish recovery");
    await Bun.sleep(1000);
  }
  check((await onRecovered("select count(*) = 200 and max(n) = 200 from pitr_probe")) === "t", "the recovered database holds rows 1-200");
  check((await onRecovered("insert into pitr_probe (n) values (1000) returning n")) === "1000", "it is promoted and takes writes");
  const timeline = await $`docker exec -u postgres ${recovered} pgbackrest --stanza=agentsdr check`.nothrow().quiet();
  check(timeline.exitCode === 0, "it archives its new timeline into the same repository");

  console.log("\n7. Disaster recovery: the server is gone; only the offline record is left");
  await $`docker rm -f -v ${recovered} ${db}`.quiet();
  await $`docker volume rm ${volume}`.quiet();
  // Exactly what docs/deploy-oci.md §8 "The offline record" keeps outside OCI,
  // plus the stand-in's port and TLS settings. The S3 key would be re-issued
  // in the Console; the stand-in accepts any.
  const offline = (passphrase: string) => {
    const file = join(work, `offline-${passphrase.length}.env`);
    writeFileSync(file, [
      "POSTGRES_USER=agentsdr",
      "PGBACKREST_REPO1_S3_ENDPOINT=s3mock",
      "PGBACKREST_REPO1_STORAGE_PORT=9191",
      "PGBACKREST_REPO1_STORAGE_VERIFY_TLS=n",
      "PGBACKREST_REPO1_S3_REGION=us-east-1",
      `PGBACKREST_REPO1_S3_BUCKET=${bucket}`,
      "PGBACKREST_REPO1_S3_KEY=reissued",
      "PGBACKREST_REPO1_S3_KEY_SECRET=reissued",
      `PGBACKREST_REPO1_CIPHER_PASS=${passphrase}`,
      "",
    ].join("\n"));
    return file;
  };
  const right = offline("pitr-test-only-passphrase");
  await $`docker volume create ${wrongVolume}`.quiet();
  const wrong = await $`docker run --rm --network ${net} -u postgres --env-file ${offline("not-the-passphrase")} -v ${wrongVolume}:/var/lib/postgresql/data ${image} pgbackrest-restore latest`.nothrow().quiet();
  check(wrong.exitCode !== 0, "with a wrong passphrase the backups cannot be read");
  await $`docker volume create ${freshVolume}`.quiet();
  const rebuilt = await $`docker run --rm --network ${net} -u postgres --env-file ${right} -v ${freshVolume}:/var/lib/postgresql/data ${image} pgbackrest-restore latest`.nothrow().quiet();
  check(rebuilt.exitCode === 0, `with the passphrase, pgbackrest-restore latest rebuilds the data directory${rebuilt.exitCode ? `: ${rebuilt.stderr.toString().slice(-400)}` : ""}`);
  await $`docker run -d --name ${fresh} --network ${net} --env-file ${right} -v ${freshVolume}:/var/lib/postgresql/data ${image} ${await composeCommand()}`.quiet();
  const onFresh = (query: string) => $`docker exec -u postgres ${fresh} psql -X -A -t -q -U agentsdr -d agentsdr -c ${query}`.nothrow().text().then((t) => t.trim());
  for (let i = 0; (await onFresh("select not pg_is_in_recovery()")) !== "t"; i++) {
    if (i > 120) throw new Error("the rebuilt database did not finish recovery");
    await Bun.sleep(1000);
  }
  check((await onFresh("select count(*) = 201 and max(n) = 1000 and count(*) filter (where n between 201 and 300) = 0 from pitr_probe")) === "t", "it holds the newest data: rows 1-200 and the write made after step 6's recovery");
  // The full backup was recorded before T; the drill after T, so step 6's recovery left it out.
  check((await onFresh("select count(*) filter (where kind = 'full' and ok) = 1 and count(*) filter (where kind = 'restore_drill') = 0 from database_backups")) === "t", "the backup history came back as of the timeline it followed");

  console.log(`\n${passed} checks passed. Nothing left this machine.`);
}

async function cleanup() {
  await $`docker rm -f -v ${fresh} ${recovered} ${db} ${s3}`.nothrow().quiet();
  await $`docker volume rm ${volume} ${freshVolume} ${wrongVolume}`.nothrow().quiet();
  await $`docker network rm ${net}`.nothrow().quiet();
  await $`docker image rm ${image}`.nothrow().quiet();
  rmSync(work, { recursive: true, force: true });
}

main().then(cleanup).then(() => process.exit(0), async (error) => {
  console.error(error instanceof Error ? error.message : error);
  const logs = await $`docker logs --tail 30 ${db}`.nothrow().quiet();
  console.error(logs.stdout.toString() + logs.stderr.toString());
  await cleanup();
  process.exit(1);
});

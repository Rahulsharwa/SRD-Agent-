/**
 * Baserow connections, Phase 1 of docs/baserow-cloud/plan.md. Matches
 * src/lib/baserow/schema.ts and src/lib/tenancy/registry.ts (all four tables
 * scoped).
 *
 *   bun run --conditions=react-server scripts/create-baserow-connection-tables.ts            # create + register
 *   bun run --conditions=react-server scripts/create-baserow-connection-tables.ts --ddl-only  # create only
 *   bun run --conditions=react-server scripts/create-baserow-connection-tables.ts --rollback  # drop (see below)
 *
 * Create: one transaction, every statement guarded (IF NOT EXISTS), so a
 * re-run changes nothing and a failure leaves nothing half-made. Existing
 * tables are not altered; existing credentials are not touched.
 *
 * Register: for every organization that has Social Media's (`social-baserow`)
 * or the Imported Leads (`v2-provider-baserow`) Baserow row, records it as a
 * connection with a quota group and credential version 1 (masked hint only).
 * The same code runs lazily on first use, so this step is optional and
 * re-runnable. Needs INTEGRATION_CREDENTIALS_KEY (to compute masked hints).
 *
 * Rollback: drops the four tables in one transaction. Nothing else depends
 * on them yet: Social Media and Imported Leads read their own grid_providers
 * rows, which rollback leaves alone. Connections created through
 * /api/baserow/connections keep their encrypted rows in grid_providers under
 * `baserow-conn-<id>`; add --purge-native to delete those too (they are
 * unusable without the registry). Credential history is lost on rollback.
 */
import { Client } from "pg";

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS baserow_quota_groups (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     name text NOT NULL,
     origin text NOT NULL,
     scope text NOT NULL DEFAULT 'account' CHECK (scope IN ('account', 'workspace', 'instance')),
     max_concurrency integer NOT NULL DEFAULT 8 CHECK (max_concurrency BETWEEN 1 AND 100),
     cooldown_until timestamptz,
     circuit_state text NOT NULL DEFAULT 'closed' CHECK (circuit_state IN ('closed', 'open', 'half_open')),
     circuit_opened_at timestamptz,
     consecutive_failures integer NOT NULL DEFAULT 0,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT baserow_quota_groups_org_id_uq UNIQUE (organization_id, id),
     CONSTRAINT baserow_quota_groups_org_id_origin_uq UNIQUE (organization_id, id, origin)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_quota_groups_org_name_uq ON baserow_quota_groups (organization_id, lower(name))`,

  `CREATE TABLE IF NOT EXISTS baserow_connections (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     provider_key text NOT NULL,
     storage text NOT NULL CHECK (storage IN ('native', 'social', 'imported_leads')),
     name text NOT NULL,
     purpose text NOT NULL DEFAULT 'general' CHECK (purpose IN ('general', 'social', 'provisioning')),
     origin text NOT NULL,
     deployment text NOT NULL CHECK (deployment IN ('cloud', 'self_hosted')),
     auth_method text NOT NULL CHECK (auth_method IN ('token', 'password')),
     account_email text,
     is_default boolean NOT NULL DEFAULT false,
     quota_group_id uuid NOT NULL,
     status text NOT NULL DEFAULT 'unchecked' CHECK (status IN ('unchecked', 'healthy', 'failing', 'auth_failed', 'disconnected')),
     last_checked_at timestamptz,
     last_success_at timestamptz,
     consecutive_failures integer NOT NULL DEFAULT 0,
     last_error text,
     last_http_status integer,
     created_by text,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     disconnected_at timestamptz,
     CONSTRAINT baserow_connections_org_id_uq UNIQUE (organization_id, id),
     CONSTRAINT baserow_connections_quota_group_fk FOREIGN KEY (organization_id, quota_group_id, origin)
       REFERENCES baserow_quota_groups (organization_id, id, origin),
     CONSTRAINT baserow_connections_default_is_general CHECK (NOT is_default OR (purpose = 'general' AND disconnected_at IS NULL)),
     CONSTRAINT baserow_connections_storage_key CHECK (
       (storage = 'native' AND provider_key = 'baserow-conn-' || id::text)
       OR (storage = 'social' AND provider_key = 'social-baserow')
       OR (storage = 'imported_leads' AND provider_key = 'v2-provider-baserow')
     )
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_connections_org_provider_key_uq ON baserow_connections (organization_id, provider_key)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_connections_org_name_uq ON baserow_connections (organization_id, lower(name)) WHERE disconnected_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_connections_org_one_default_uq ON baserow_connections (organization_id) WHERE is_default`,
  `CREATE INDEX IF NOT EXISTS baserow_connections_quota_group_idx ON baserow_connections (organization_id, quota_group_id)`,

  `CREATE TABLE IF NOT EXISTS baserow_workspaces (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     connection_id uuid NOT NULL,
     purpose text NOT NULL CHECK (purpose IN ('access', 'leads_crm', 'campaigns', 'social', 'custom')),
     name text NOT NULL,
     baserow_workspace_id integer,
     database_id integer,
     blueprint_key text,
     blueprint_version text,
     status text NOT NULL DEFAULT 'unchecked',
     rows_used integer,
     row_limit integer,
     rows_checked_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT baserow_workspaces_connection_fk FOREIGN KEY (organization_id, connection_id)
       REFERENCES baserow_connections (organization_id, id)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_workspaces_org_purpose_uq ON baserow_workspaces (organization_id, purpose) WHERE purpose <> 'custom'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_workspaces_org_connection_ws_uq ON baserow_workspaces (organization_id, connection_id, baserow_workspace_id) WHERE baserow_workspace_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS baserow_credential_versions (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     connection_id uuid NOT NULL,
     version integer NOT NULL CHECK (version > 0),
     source text NOT NULL CHECK (source IN ('created', 'rotated', 'legacy_settings', 'backfill', 'revoked')),
     auth_method text NOT NULL CHECK (auth_method IN ('token', 'password')),
     key_hint text,
     origin text NOT NULL,
     changed_by text,
     credential_updated_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     revoked_at timestamptz,
     CONSTRAINT baserow_credential_versions_connection_fk FOREIGN KEY (organization_id, connection_id)
       REFERENCES baserow_connections (organization_id, id)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_credential_versions_org_connection_version_uq ON baserow_credential_versions (organization_id, connection_id, version)`,
  // An earlier draft of this script created the same unique without organization_id leading.
  `DROP INDEX IF EXISTS baserow_credential_versions_connection_version_uq`,
];

const TABLES = ["baserow_quota_groups", "baserow_connections", "baserow_workspaces", "baserow_credential_versions"];

async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set — check .env.local");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("SET statement_timeout = '2min'");
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function create() {
  await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      for (const statement of STATEMENTS) await client.query(statement);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    for (const table of TABLES) {
      const { rows } = await client.query<{ present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${table}`]);
      console.log(`${table} ${rows[0]?.present ? "present" : "MISSING"}`);
    }
  });
}

async function register() {
  const organizations = await withClient(async (client) => (await client.query<{ organization_id: string }>(
    `SELECT DISTINCT organization_id FROM grid_providers WHERE key IN ('social-baserow', 'v2-provider-baserow')`,
  )).rows.map((row) => row.organization_id));
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { ensureBaserowConnections, listBaserowConnections } = await import("@/lib/baserow/connections.server");
  for (const organizationId of organizations) {
    await runInOrganization(organizationId, async () => {
      await ensureBaserowConnections();
      const { connections } = await listBaserowConnections();
      console.log(`organization ${organizationId.slice(0, 8)}…: ${connections.map((c) => `${c.name} (${c.storage}${c.isDefault ? ", default" : ""})`).join("; ") || "none"}`);
    });
  }
  console.log(`registered connections for ${organizations.length} organization(s)`);
}

async function rollback(purgeNative: boolean) {
  await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      if (purgeNative) {
        const { rowCount } = await client.query(`DELETE FROM grid_providers WHERE key LIKE 'baserow-conn-%'`);
        console.log(`deleted ${rowCount ?? 0} native connection credential row(s)`);
      }
      for (const table of [...TABLES].reverse()) await client.query(`DROP TABLE IF EXISTS ${table}`);
      await client.query("COMMIT");
      console.log("dropped the Baserow connection tables");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

const args = new Set(process.argv.slice(2));
const run = args.has("--rollback")
  ? rollback(args.has("--purge-native"))
  : create().then(() => (args.has("--ddl-only") ? undefined : register()));

run.then(() => process.exit(0)).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

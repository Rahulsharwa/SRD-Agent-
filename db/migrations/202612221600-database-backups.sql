-- Backups and restore drills, recorded by the database VM's pgBackRest
-- scripts (docker/postgres/bin/pgbackrest-record) so monitoring can see
-- them: database.backup (the newest good backup is under 26 h old) and
-- database.restore_drill (the newest drill passed, within 8 days).
-- Platform-wide: global in the tenancy registry.
CREATE TABLE IF NOT EXISTS database_backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('full', 'diff', 'incr', 'restore_drill')),
  ok boolean NOT NULL,
  label text,
  started_at timestamptz,
  finished_at timestamptz NOT NULL DEFAULT now(),
  size_bytes bigint,
  repo_size_bytes bigint,
  detail jsonb
);

CREATE INDEX IF NOT EXISTS database_backups_kind_finished_idx
  ON database_backups (kind, finished_at DESC);

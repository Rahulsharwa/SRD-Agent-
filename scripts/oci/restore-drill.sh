#!/bin/bash
# Runs ON the database VM, from .github/workflows/backup.yml (weekly) or by
# hand: a point-in-time restore of the newest backups into a throwaway
# container (no published port, no WAL archiving), checked and deleted, then
# recorded in database_backups as a restore_drill. docs/deploy-oci.md §8.
#   restore-drill.sh ["2026-12-20 03:00:00+00"]   (default: an hour ago)
set -euo pipefail
cd /opt/agentsdr
compose=(docker compose -f docker-compose.oci-db.yml)
drill=/srv/pgdata/drill
# The drill runs the scripts this checkout ships. Building only retags the
# image; the running database keeps its container until the next `up`.
"${compose[@]}" build -q db
# The image's postgres user is uid 999.
install -d -o 999 -g 999 -m 700 "$drill"

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
set +e
"${compose[@]}" run --rm --no-deps -T -u postgres -v "$drill:/var/lib/postgresql/drill" db pgbackrest-drill ${1:+"$1"} 2>&1 | tee "$out"
code=${PIPESTATUS[0]}
set -e

result="$(grep '^DRILL_RESULT ' "$out" | tail -n 1 | cut -d' ' -f2-)"
[ -n "$result" ] || result='{"message":"the drill produced no result"}'
ok=false; [ "$code" -eq 0 ] && ok=true
"${compose[@]}" exec -T -u postgres db pgbackrest-record restore_drill "$ok" "$result"
exit "$code"

#!/bin/sh
# Runs ON the database VM, from agentsdr-backup@<type>.service
# (scripts/oci/systemd/): a pgBackRest backup inside the running database
# container, recorded in database_backups for monitoring. docs/deploy-oci.md §8.
#   db-backup.sh full|diff|incr
set -eu
type="${1:?usage: db-backup.sh full|diff|incr}"
cd /opt/agentsdr
exec docker compose -f docker-compose.oci-db.yml exec -T -u postgres db pgbackrest-backup "$type"

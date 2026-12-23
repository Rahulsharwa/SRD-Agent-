# PostgreSQL 17 with pgBackRest for the OCI database VM (docs/deploy-oci.md
# §4, §8). WAL is archived continuously and backups are taken into OCI Object
# Storage through its S3-compatible API, encrypted (aes-256-cbc) and
# compressed (zstd). Every secret arrives as an environment variable, never in
# the image. See README.md beside this file.
FROM postgres:17-trixie

RUN apt-get update \
 && apt-get install -y --no-install-recommends pgbackrest jq ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && install -d -o postgres -g postgres -m 750 /var/spool/pgbackrest /var/lib/pgbackrest /var/log/pgbackrest \
 && install -d -o postgres -g postgres -m 700 /var/lib/postgresql/drill

COPY pgbackrest.conf /etc/pgbackrest/pgbackrest.conf
COPY bin/ /usr/local/bin/
RUN chmod 755 /usr/local/bin/pgbackrest-*

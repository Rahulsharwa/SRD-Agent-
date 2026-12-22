#!/bin/sh
# Runs ON an OCI VM (docs/deploy-oci.md): writes the app's environment to a
# tmpfs file, /run/agentsdr/app.env (mode 600, gone on reboot), from
#
#   /opt/agentsdr/app.config    plain settings, KEY=value (APP_URL, DB_POOL_MAX, …)
#   /opt/agentsdr/secrets.list  one "ENV_NAME <secret OCID>" per line, read from
#                               OCI Vault with the VM's instance principal
#
# so no secret is ever stored on disk, in the image or in the repository.
# Called by deploy-remote.sh before every start; run it by hand after
# rotating a secret, then `docker compose … up -d`.
set -eu

DIR=/opt/agentsdr
OUT_DIR=/run/agentsdr
OUT="$OUT_DIR/app.env"

mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"
tmp="$(mktemp "$OUT_DIR/app.env.XXXXXX")"
chmod 600 "$tmp"
trap 'rm -f "$tmp"' EXIT

if [ -f "$DIR/app.config" ]; then grep -vE '^[[:space:]]*(#|$)' "$DIR/app.config" >> "$tmp"; fi

count=0
if [ -f "$DIR/secrets.list" ]; then
  while read -r name ocid; do
    case "$name" in ''|\#*) continue ;; esac
    value="$(oci secrets secret-bundle get --auth instance_principal --secret-id "$ocid" \
      --query 'data."secret-bundle-content".content' --raw-output | base64 -d)"
    [ -n "$value" ] || { echo "fetch-secrets: $name is empty in Vault" >&2; exit 1; }
    printf '%s=%s\n' "$name" "$value" >> "$tmp"
    count=$((count + 1))
  done < "$DIR/secrets.list"
fi

mv "$tmp" "$OUT"
trap - EXIT
echo "fetch-secrets: wrote $OUT ($count secret(s) from Vault)"

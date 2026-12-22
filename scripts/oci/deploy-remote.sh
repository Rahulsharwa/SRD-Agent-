#!/bin/sh
# Runs ON the application VM, sent there by .github/workflows/deploy.yml
# through an OCI Bastion session (docs/deploy-oci.md).
#
#   deploy-remote.sh deploy <image@sha256:digest> <commit>
#   deploy-remote.sh rollback
#
# deploy: refreshes secrets from Vault, starts the image by digest (the
# entrypoint applies schema migrations first), and waits up to 120 s for
# /api/health/ready to answer ready FOR THIS COMMIT. On failure it starts the
# previous digest again and exits 1. Every outcome is a line in
# /opt/agentsdr/releases.log: <UTC time> <deploy|rollback|failed> <commit> <image>.
#
# rollback: starts the newest earlier release whose image differs from the
# one running (so a second rollback switches back again). Migrations are
# expand-only (CLAUDE.md), so the previous image runs on the newer schema and
# no database change is needed.
set -eu

HOME_DIR=/opt/agentsdr
LOG="$HOME_DIR/releases.log"
COMPOSE="docker compose -f $HOME_DIR/docker-compose.oci.yml"
READY_URL=http://127.0.0.1:3000/api/health/ready
cd "$HOME_DIR"
touch "$LOG"

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
record() { echo "$(now) $1 $2 $3" >> "$LOG"; }
# The image of the newest successful deploy or rollback, skipping $1 lines of them.
current_image() { grep -E ' (deploy|rollback) ' "$LOG" | tail -n "$((1 + ${1:-0}))" | head -n 1 | awk '{print $4}'; }

start() {
  if [ -x "$HOME_DIR/fetch-secrets.sh" ]; then "$HOME_DIR/fetch-secrets.sh"; fi
  AGENTSDR_IMAGE="$1" $COMPOSE up -d --pull always --remove-orphans
}

# Waits for readiness; with a commit, also that this build is the one answering.
wait_ready() {
  i=0
  while [ "$i" -lt 60 ]; do
    body="$(curl -fsS "$READY_URL" 2>/dev/null || true)"
    if [ -n "$body" ] && echo "$body" | grep -q '"status":"ready"'; then
      if [ -z "${1:-}" ] || echo "$body" | grep -q "\"commit\":\"$1\""; then return 0; fi
    fi
    i=$((i + 1)); sleep 2
  done
  echo "not ready after 120 s: ${body:-no answer}" >&2
  return 1
}

case "${1:-}" in
  deploy)
    image="$2"; commit="$3"
    case "$image" in *@sha256:*) ;; *) echo "refusing an image not pinned by digest: $image" >&2; exit 2 ;; esac
    previous="$(current_image)"
    echo "deploying $commit ($image); previous: ${previous:-none}"
    if start "$image" && wait_ready "$commit"; then
      record deploy "$commit" "$image"
      echo "deployed $commit"
      exit 0
    fi
    record failed "$commit" "$image"
    $COMPOSE logs --tail 80 app || true
    if [ -n "$previous" ]; then
      echo "rolling back to $previous"
      start "$previous" && wait_ready && record rollback "auto" "$previous"
    fi
    exit 1
    ;;
  rollback)
    running="$(current_image)"
    target="$(grep -E ' (deploy|rollback) ' "$LOG" | awk '{print $4}' | grep -vxF "$running" | tail -n 1)"
    [ -n "$target" ] || { echo "no earlier release in $LOG" >&2; exit 1; }
    echo "rolling back to $target"
    start "$target"
    wait_ready
    record rollback "manual" "$target"
    ;;
  *)
    echo "usage: $0 deploy <image@sha256:…> <commit> | rollback" >&2
    exit 2
    ;;
esac

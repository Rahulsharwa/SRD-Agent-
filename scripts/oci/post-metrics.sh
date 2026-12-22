#!/bin/bash
# Runs ON the app VM every minute (scripts/oci/systemd/agentsdr-metrics.timer):
# reads /api/metrics from the local app and posts it to OCI Monitoring,
# namespace "agentsdr", with the VM's instance principal (docs/deploy-oci.md §9).
# When the app does not answer it still posts metrics_scrape_ok 0, so an alarm
# can fire on it as well as on the metrics going absent.
set -euo pipefail

ENV_FILE=/run/agentsdr/app.env
token="$(grep -E '^METRICS_TOKEN=' "$ENV_FILE" | head -n 1 | cut -d= -f2-)"
[ -n "$token" ] || { echo "post-metrics: METRICS_TOKEN is not in $ENV_FILE" >&2; exit 1; }

meta="$(curl -fsS -m 5 -H 'Authorization: Bearer Oracle' http://169.254.169.254/opc/v2/instance/)"
compartment="$(jq -r .compartmentId <<<"$meta")"
region="$(jq -r .canonicalRegionName <<<"$meta")"
host="$(jq -r .displayName <<<"$meta")"

if body="$(curl -fsS -m 20 -H "Authorization: Bearer $token" http://127.0.0.1:3000/api/metrics)"; then
  body="$(jq -c '.metrics += [{name: "metrics_scrape_ok", value: 1}]' <<<"$body")"
else
  body="$(jq -nc --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{time: $t, metrics: [{name: "metrics_scrape_ok", value: 0}]}')"
fi

# OCI's shape: one entry per metric stream, the host as a dimension; 50 per call.
batches="$(jq -c --arg c "$compartment" --arg h "$host" '
  .time as $t
  | [.metrics[] | {namespace: "agentsdr", compartmentId: $c, name: .name,
       dimensions: ({host: $h} + (.dimensions // {})),
       datapoints: [{timestamp: $t, value: .value}]}]
  | [range(0; length; 50) as $i | .[$i:$i + 50]] | .[]' <<<"$body")"

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
while IFS= read -r batch; do
  printf '%s' "$batch" > "$tmp"
  oci monitoring metric-data post --auth instance_principal \
    --endpoint "https://telemetry-ingestion.$region.oraclecloud.com" \
    --metric-data "file://$tmp" >/dev/null
done <<<"$batches"

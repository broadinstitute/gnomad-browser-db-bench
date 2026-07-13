#!/usr/bin/env bash
#
# gnomad-bench — reproducible per-arm smoke sweep.
#
# Turns the by-hand "redeploy the Cloud Run API to arm X, run the runner, repeat"
# ritual into one script. For each arm it:
#   1. points the single `gnomad-bench-api` Cloud Run service at that arm's
#      backend config (`--args --config /mnt/cfg/config/<cfg>.toml`), which
#      `gcloud run services update` blocks on until the new revision is healthy;
#   2. runs benchmark/run.ts against the live API for that arm.
#
# Scope (smoke): width=browser-minimal, cache∈{off,on}, concurrency=1. At smoke
# the gene-view payload is ~22 MB and every request is 6–30 s, so a real
# concurrency/saturation sweep belongs to the subset/full tiers — here c1 gives a
# clean datastore-isolated number (cache off) and the moka cache ceiling (cache
# on) for every arm on ONE consistent image/SHA. The cold-cache SSH protocol and
# the cargo equivalence oracle are NOT run here (--no-oracle, no --execute); the
# HTTP measurements are fully real regardless. Cold-protocol legitimacy is the
# subset→full gate, layered on later against the running DB VMs.
#
#   ./scripts/smoke-sweep.sh                       # all arms
#   ARMS="postgres es" ./scripts/smoke-sweep.sh    # a subset
#   MEASURE=20 ./scripts/smoke-sweep.sh            # more samples per cell
#
# Must run with gcloud auth available (NOT in a restricted sandbox): it calls
# `gcloud run services update` and the runner fetches an identity token via
# `gcloud auth print-identity-token` (--auth-gcloud).
set -uo pipefail

# DEPRECATED — superseded by scripts/bench.sh.
#
# This script drives the OLD single-service topology: it reconfigures ONE
# `gnomad-bench-api` Cloud Run service per arm. infra/cloudrun.tf now templates
# one service PER ARM (gnomad-bench-api-<arm>), and the first `terraform apply`
# DESTROYS `gnomad-bench-api` — after which this script's `services describe
# gnomad-bench-api` fails. Use `scripts/bench.sh sweep` instead (reads per-arm
# URLs from `terraform output api_uris`; no redeploy between arms). Kept for
# reference / pre-migration substrates only.
if [[ -z "${SMOKE_SWEEP_I_KNOW_ITS_DEPRECATED:-}" ]]; then
  echo "smoke-sweep.sh is DEPRECATED — use 'scripts/bench.sh sweep' (per-arm services)." >&2
  echo "To run it anyway against a legacy single-service substrate:" >&2
  echo "  SMOKE_SWEEP_I_KNOW_ITS_DEPRECATED=1 $0" >&2
  exit 2
fi

PROJECT="${PROJECT:-gnomadev}"
REGION="${REGION:-us-east1}"
SERVICE="${SERVICE:-gnomad-bench-api}"
SCALE="${SCALE:-smoke}"
BENCH_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB="${DB:-$BENCH_ROOT/results/bench.sqlite}"
WARMUP="${WARMUP:-3}"
MEASURE="${MEASURE:-12}"
CACHES="${CACHES:-off,on}"
CONCURRENCY="${CONCURRENCY:-1}"
WIDTHS="${WIDTHS:-browser-minimal}"
# Arm to restore the service to when the sweep finishes (its pre-sweep state).
RESTORE_ARM="${RESTORE_ARM:-gcs-cache-mem}"

# All arms the runner knows (DEFAULT_ARMS + postgres-typed), in a sensible order
# (fast arms first so failures surface cheaply; slow GCS-read arms last).
DEFAULT_ARM_LIST="duckdb clickhouse postgres-json postgres-typed es tiered-cds tiered-genebody gcs-cache-mem gcs-cache-file gcs-cache-lazy hail-gcs"
ARMS="${ARMS:-$DEFAULT_ARM_LIST}"

# arm -> config basename under gs://gnomad-bench-export/config/<cfg>.toml
cfg_for_arm() {
  case "$1" in
    gcs-cache-mem)  echo "gcs-cache" ;;        # mem mode lives in gcs-cache.toml
    postgres-json)  echo "postgres" ;;          # JSONB arm: postgres.toml (query_mode=jsonb)
    *)              echo "$1" ;;
  esac
}

API="$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" \
        --format='value(status.url)' 2>/dev/null)"
if [[ -z "$API" ]]; then
  echo "FATAL: could not resolve $SERVICE URL in $PROJECT/$REGION" >&2
  exit 1
fi
echo "API = $API"
echo "DB  = $DB"
echo "arms: $ARMS"
echo

deploy_arm() {
  local arm="$1" cfg
  cfg="$(cfg_for_arm "$arm")"
  echo "── deploy: $SERVICE -> $arm  (config/$cfg.toml)"
  # NB: --args= (equals form) is required — a value beginning with "--" is
  # otherwise parsed by gcloud as another flag.
  gcloud run services update "$SERVICE" \
    --project "$PROJECT" --region "$REGION" \
    --command backend \
    --args="--config,/mnt/cfg/config/$cfg.toml" \
    --quiet >/dev/null
}

run_arm() {
  local arm="$1"
  echo "── bench: $arm  (caches=$CACHES conc=$CONCURRENCY warmup=$WARMUP measure=$MEASURE)"
  node --experimental-strip-types --no-warnings "$BENCH_ROOT/benchmark/run.ts" \
    --scale "$SCALE" --api "$API" --arms "$arm" \
    --widths "$WIDTHS" --caches "$CACHES" --concurrency "$CONCURRENCY" \
    --warmup "$WARMUP" --measure "$MEASURE" --no-oracle --auth-gcloud \
    --db "$DB"
}

declare -a OK=() FAIL=()
for arm in $ARMS; do
  echo "============================================================"
  echo "ARM: $arm   ($(date -u +%H:%M:%SZ))"
  echo "============================================================"
  if ! deploy_arm "$arm"; then
    echo "  ✗ deploy failed for $arm — skipping" >&2
    FAIL+=("$arm(deploy)")
    continue
  fi
  if run_arm "$arm"; then
    OK+=("$arm")
  else
    echo "  ✗ benchmark failed for $arm" >&2
    FAIL+=("$arm(run)")
  fi
  echo
done

echo "============================================================"
echo "restoring $SERVICE -> $RESTORE_ARM"
deploy_arm "$RESTORE_ARM" || echo "  ! restore failed — set the arm manually" >&2

echo
echo "SWEEP COMPLETE"
echo "  ok:     ${OK[*]:-none}"
echo "  failed: ${FAIL[*]:-none}"

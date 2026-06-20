#!/usr/bin/env bash
#
# gnomad-bench — Phase 4 ingest & cache-build orchestrator.
#
# Drives the smoke -> subset -> full staging across all arms:
#   1. genes-table load   (postgres + es)  — closes the genes-table gap
#   2. variants load       (postgres / es / clickhouse / duckdb-parquet)
#   3. gene-view cache build (gcs-cache arm) via the genohype spot pool
#   4. verification         (per-arm row reconciliation, footprint, blob count)
#
# DATASTORE TOPOLOGY (DESIGN.md "Data ingest"): genohype reads the Hail tables
# directly from GCS (hail_adapter) and streams into each datastore, so the DB VMs
# run `genohype export …` against their LOCAL DB while pulling the HT from GCS. The
# cache build runs on the spot pool (untimed). The browser-direct Parquet for the
# duckdb / wasm-gcs-duckdb arms is written to the CORS-enabled export bucket.
#
# SAFETY — this script DEFAULTS TO DRY-RUN. It prints every command without running
# it. Pass --execute to actually run (the final-pass operator action). `--scale full`
# additionally requires --i-understand-full-cost: the full gnomAD v4 ingest is the
# major spend and is gated behind explicit human authorization (see DESIGN.md
# Phase 4 and docs/phase4-ingest.md "Execution (final pass)").
#
# Validate the script itself with:   bash -n scripts/ingest.sh
#                                     ./scripts/ingest.sh --scale smoke   # dry-run
set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration (defaults mirror infra/variables.tf + gnomad-bench/genohype.toml).
# Override via environment.
# ---------------------------------------------------------------------------
PROJECT="${PROJECT:-gnomadev}"
ZONE="${ZONE:-us-east1-c}"                       # DB VM zone (infra/variables.tf)
POOL="${POOL:-ingest}"                            # genohype-pool name (genohype.toml)
DATA_BUCKET="${DATA_BUCKET:-gnomad-bench-data}"   # private intermediates / pool-ops
EXPORT_BUCKET="${EXPORT_BUCKET:-gnomad-bench-export}" # parquet + cache blobs (CORS)

# Source public gnomAD Hail tables (gnomad-browser-lite hail.rs DEFAULT_*_PATH).
VARIANTS_HT="${VARIANTS_HT:-gs://gcp-public-data--gnomad/release/4.1.1/ht/browser/gnomad.browser.v4.1.1.sites.ht}"
GENES_HT="${GENES_HT:-gs://gcp-public-data--gnomad/resources/grch38/browser/gnomad.genes.GRCh38.GENCODEv39.pext.ht}"

# Cache blob prefix (1d backend reads {gene_id}.json from here; axis-3 fetches it).
CACHE_PREFIX="${CACHE_PREFIX:-gs://${EXPORT_BUCKET}/cache/variants}"

# Results SQLite store — the SAME file the Phase 5 runner (benchmark/run.ts) writes
# and the Phase 6 dashboard exporter reads (run.ts default: results/bench.sqlite).
# The verify stage's footprint capture INSERTs arm_footprints rows here.
RESULTS_DB="${RESULTS_DB:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/results/bench.sqlite}"
RECORD_FOOTPRINT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/benchmark/record-footprint.ts"

# Data mount we measure for disk_bytes (local-SSD per DESIGN sizing; '/' fallback).
DATA_MOUNT="${DATA_MOUNT:-/mnt/disks/ssd}"

# Per-arm VM shape for the active scale's db_profiles (infra/variables.tf). Function
# (not assoc array) for bash 3.2 (macOS) portability. GCS-backed arms have no DB VM.
arm_vm_type() {
  local arm="$1"
  case "$arm" in
    gcs-cache-mem) case "$SCALE" in smoke) echo n2-highmem-4 ;; subset) echo n2-highmem-8 ;; full) echo n2-highmem-16 ;; esac ;;
    hail-gcs|gcs-cache-file|gcs-cache-lazy|wasm-*) echo '— ($0 compute)' ;;
    *) case "$SCALE" in smoke) echo n2-standard-4 ;; subset) echo n2-standard-8 ;; full) echo n2-standard-16 ;; esac ;;
  esac
}
# RAM (bytes) of the VM shape — n2-standard = 4GB/vCPU, n2-highmem = 8GB/vCPU.
arm_ram_bytes() {
  case "$1" in
    n2-standard-4)  echo 17179869184 ;;   # 16 GiB
    n2-standard-8)  echo 34359738368 ;;   # 32 GiB
    n2-standard-16) echo 68719476736 ;;   # 64 GiB
    n2-highmem-4)   echo 34359738368 ;;   # 32 GiB
    n2-highmem-8)   echo 68719476736 ;;   # 64 GiB
    n2-highmem-16)  echo 137438953472 ;;  # 128 GiB
    *) echo "" ;;                          # GCS-backed arm: no serving VM
  esac
}
# Steady-state monthly $ ESTIMATE (on-demand us-east1 VM + local-SSD; rough — see
# DESIGN cost table). GCS-backed arms are ~$0 compute (storage only, nominal).
arm_monthly_cost_usd() {
  case "$1" in
    n2-standard-4)  echo 140 ;;
    n2-standard-8)  echo 280 ;;
    n2-standard-16) echo 540 ;;
    n2-highmem-4)   echo 200 ;;
    n2-highmem-8)   echo 360 ;;
    n2-highmem-16)  echo 700 ;;
    *) echo 12 ;;                           # GCS storage-only nominal
  esac
}

# Shards for ES = vCPU count of the es DB VM for the active profile (DESIGN: one
# Lucene shard per core); defaults match infra db_profiles. Function (not an assoc
# array) for bash 3.2 (macOS) portability.
es_shards() {
  case "$1" in
    smoke) echo 4 ;;
    subset) echo 8 ;;
    full) echo 16 ;;
  esac
}
# ---------------------------------------------------------------------------
# Arg parsing
# ---------------------------------------------------------------------------
SCALE=""
EXECUTE=0
CONFIRM_FULL=0
WIDTH="browser-minimal"          # DoE headline width; --width full for the wide run
SKIP_GENES=0; SKIP_VARIANTS=0; SKIP_CACHE=0; SKIP_VERIFY=0

usage() {
  cat <<EOF
Usage: $0 --scale {smoke|subset|full} [options]

  --scale S                smoke (~1Mb chr21 slice) | subset (chr21+chr22) | full (gnomAD v4)
  --execute                actually run (default: dry-run, prints commands only)
  --i-understand-full-cost required with --scale full (major spend gate)
  --width W                schema width: browser-minimal (default) | full
  --skip-genes             skip the genes-table load step
  --skip-variants          skip the variants load step
  --skip-cache             skip the gcs-cache build step
  --skip-verify            skip the verification step
  -h, --help               this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --scale) SCALE="${2:-}"; shift 2 ;;
    --execute) EXECUTE=1; shift ;;
    --i-understand-full-cost) CONFIRM_FULL=1; shift ;;
    --width) WIDTH="${2:-}"; shift 2 ;;
    --skip-genes) SKIP_GENES=1; shift ;;
    --skip-variants) SKIP_VARIANTS=1; shift ;;
    --skip-cache) SKIP_CACHE=1; shift ;;
    --skip-verify) SKIP_VERIFY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

case "$SCALE" in
  smoke|subset|full) ;;
  *) echo "ERROR: --scale must be smoke|subset|full" >&2; usage; exit 2 ;;
esac

if [[ "$SCALE" == "full" && "$CONFIRM_FULL" -ne 1 ]]; then
  cat >&2 <<EOF
================================ HUMAN GATE ================================
 --scale full ingests the COMPLETE gnomAD v4 dataset (~800M variants) into
 every arm and materializes ~20k cache blobs. This is the major spend.

 Re-run with --i-understand-full-cost to proceed (and --execute to actually
 run). Review docs/phase4-ingest.md "Execution (final pass)" first, and
 confirm subset disk footprints justify the full-profile VM shapes.
===========================================================================
EOF
  exit 3
fi

# ---------------------------------------------------------------------------
# run / run_db: execute or echo (dry-run). run_db wraps a command to run on a DB
# VM over IAP SSH. We never hold open VPC DB connections from here — the export
# runs ON the DB VM against localhost.
# ---------------------------------------------------------------------------
run() {
  if [[ "$EXECUTE" -eq 1 ]]; then
    echo "+ $*"
    "$@"
  else
    echo "DRY-RUN: $*"
  fi
}

# run_db <arm> <remote-command-string>
run_db() {
  local arm="$1"; shift
  local vm="gnomad-bench-${SCALE}-db-${arm}"
  run gcloud compute ssh "$vm" --project "$PROJECT" --zone "$ZONE" --tunnel-through-iap \
      --command "$*"
}

# ---------------------------------------------------------------------------
# Parallel fan-out: the per-arm loads run on SEPARATE VMs (and the parquet export
# on the operator), so they have no shared bottleneck — running them concurrently
# turns a stage from sum-of-arms into max-of-arms. `prun <label> <cmd...>` queues a
# job (own log file); `pwait` blocks on all queued jobs, streams each job's log in
# order, and exits non-zero if ANY failed (preserves the `set -e` halt-on-error
# contract). In dry-run the inner `run` just prints, so parallelism is harmless.
# ---------------------------------------------------------------------------
_PRUN_PIDS=(); _PRUN_LOGS=(); _PRUN_LABELS=(); _PRUN_OPT=()
# prun <label> <cmd...>           — required job; its failure halts the stage.
# prun_optional <label> <cmd...>  — best-effort job; failure is warned, not fatal
#   (used for arms that can fail without invalidating the rest, e.g. clickhouse
#   OOM on a small VM — postgres/es/duckdb still give a valid comparison).
_prun_impl() {
  local opt="$1" label="$2"; shift 2
  local log="/tmp/gnomad-bench-${SCALE}-${label}.$$.log"
  ( "$@" ) >"$log" 2>&1 &
  _PRUN_PIDS+=("$!"); _PRUN_LOGS+=("$log"); _PRUN_LABELS+=("$label"); _PRUN_OPT+=("$opt")
  echo "  [parallel] started ${label} (pid $!${opt:+, best-effort})"
}
prun()          { _prun_impl ""  "$@"; }
prun_optional() { _prun_impl "1" "$@"; }
pwait() {
  local fail=0 i
  declare -A _rc
  for i in "${!_PRUN_PIDS[@]}"; do
    if wait "${_PRUN_PIDS[$i]}"; then _rc[$i]=0; else _rc[$i]=1; [[ -z "${_PRUN_OPT[$i]}" ]] && fail=1; fi
  done
  for i in "${!_PRUN_LOGS[@]}"; do
    echo "───────────────── ${_PRUN_LABELS[$i]} ─────────────────"
    cat "${_PRUN_LOGS[$i]}" 2>/dev/null; rm -f "${_PRUN_LOGS[$i]}"
    if [[ "${_rc[$i]}" -ne 0 ]]; then
      [[ -n "${_PRUN_OPT[$i]}" ]] \
        && echo "  ⚠ WARN: best-effort step '${_PRUN_LABELS[$i]}' failed (continuing)" \
        || echo "  ✗ required step '${_PRUN_LABELS[$i]}' failed"
    fi
  done
  _PRUN_PIDS=(); _PRUN_LOGS=(); _PRUN_LABELS=(); _PRUN_OPT=()
  if [[ $fail -ne 0 ]]; then
    echo "ERROR: a required parallel step failed (see per-arm logs above)"; exit 1
  fi
}

# Interval flags for the active scale (empty for full = whole genome).
scale_interval_flags() {
  case "$SCALE" in
    smoke)  echo "--interval chr21:10000000-11000000" ;;
    subset) echo "--interval chr21 --interval chr22" ;;
    full)   echo "" ;;
  esac
}

banner() { echo; echo "=== $* ==="; }

# ---------------------------------------------------------------------------
# Step 1 — genes-table load (closes the genes-table gap for postgres + es).
# Gene-view queries (the dominant workload) fail on these arms without it.
# ---------------------------------------------------------------------------
load_genes() {
  banner "Step 1: genes-table load (postgres + es + clickhouse) — parallel"
  local ivl; ivl="$(scale_interval_flags)"

  # Postgres genes table + Elasticsearch genes index + ClickHouse genes table,
  # concurrently (separate VMs).
  prun genes-postgres run_db postgres \
    "genohype export genes-postgres '$GENES_HT' postgres://bench@localhost/bench genes $ivl --recreate"
  prun genes-es run_db es \
    "genohype export genes-elasticsearch '$GENES_HT' http://localhost:9200 genes_grch38 --shards $(es_shards "$SCALE") $ivl --recreate"
  # ClickHouse flat genes table (gene_id, gencode_symbol, ..., transcripts_json),
  # matching the CH backend's flat genes query. Best-effort like its variants load.
  prun_optional genes-clickhouse run_db clickhouse \
    "genohype export genes-clickhouse '$GENES_HT' http://localhost:8123 genes $ivl --recreate"
  pwait
}

# ---------------------------------------------------------------------------
# Step 2 — variants load per arm. Each export reads the HT from GCS and streams
# into the local datastore; duckdb/wasm-gcs-duckdb get browser-tuned Parquet on
# the export bucket. clickhouse/duckdb reuse the existing genohype exporters.
# ---------------------------------------------------------------------------
load_variants() {
  banner "Step 2: variants load (width=$WIDTH) — parallel"
  local ivl; ivl="$(scale_interval_flags)"

  # Each DB load runs ON its own VM (in-cloud GCS read); the parquet export runs on
  # the operator. No shared bottleneck, so fan them out concurrently — wall-clock is
  # the slowest single arm, not the sum.
  prun var-postgres run_db postgres \
    "genohype export postgres '$VARIANTS_HT' postgres://bench@localhost/bench variants --width $WIDTH $ivl --recreate"
  prun var-es run_db es \
    "genohype export elasticsearch '$VARIANTS_HT' http://localhost:9200 gnomad_v4_variants --shards $(es_shards "$SCALE") --width $WIDTH $ivl --recreate --forcemerge"
  # clickhouse is best-effort: its exporter POSTs the whole Parquet in one INSERT,
  # which OOMs the small smoke VM on the nested-array columns. postgres/es/duckdb
  # still give a valid comparison; clickhouse needs a streaming insert or bigger VM.
  prun_optional var-clickhouse run_db clickhouse \
    "genohype export clickhouse '$VARIANTS_HT' http://localhost:8123 variants --width $WIDTH $ivl"

  # duckdb arm + axis-3 wasm-gcs-duckdb: Parquet to the CORS export bucket. Runs
  # on the operator host (GCS→here→GCS); for subset/full move it to the spot pool.
  # --width narrows the parquet schema/rows so the duckdb arm's footprint is
  # apples-to-apples with the other browser-minimal arms (only honored on the
  # streaming/interval path — smoke/subset pass --interval; full has no flag).
  prun var-parquet run genohype export parquet \
    "$VARIANTS_HT" "gs://${EXPORT_BUCKET}/parquet/${SCALE}/variants.parquet" --width $WIDTH $ivl

  pwait
}

# ---------------------------------------------------------------------------
# Step 3 — gcs-cache build: enumerate the active scale's genes and materialize one
# {gene_id}.json GeneVariantsResponse blob per gene under $CACHE_PREFIX via the
# genohype CLI (`genohype export cache-build`; logic = genohype_core::export::
# build_cache, the single source of truth for the blob contract). Runs serially on
# the operator host — no distributed pool, no external task handler, no gnomad-lr.
# For full-scale (~20k genes) parallelism, shard --gene-ids-file across several
# invocations / VMs, or add a build_cache worker to genohype itself.
# ---------------------------------------------------------------------------
build_cache() {
  banner "Step 3: gcs-cache build -> $CACHE_PREFIX"
  local ivl; ivl="$(scale_interval_flags)"

  # Materialize one {gene_id}.json blob per IN-REGION gene straight to the (gs://)
  # cache prefix. cache-build applies the scale interval as a post-decode
  # gene-body-overlap filter — the genes HT is gene_id-keyed, so a Hail interval
  # scan can't slice it (a prior `query --fields gene_id` enumeration silently
  # returned ALL ~61k genes genome-wide). For full scale, scale_interval_flags is
  # empty and cache-build builds every gene.
  run genohype export cache-build "$GENES_HT" "$VARIANTS_HT" "$CACHE_PREFIX" $ivl
}

# ---------------------------------------------------------------------------
# Step 4 — verification (acceptance checks). Real reconciliation needs loaded data
# and is the final-pass authority; here we emit the exact checks.
# ---------------------------------------------------------------------------
verify() {
  banner "Step 4: verification"

  # Source row count per region (the reconciliation target). `loaded == source`.
  # Best-effort: this is an informational GCS read (the genohype `query` path has
  # no retry yet, unlike the export paths) and a transient "Generic GCS error"
  # must not abort the per-arm counts + footprint capture that follow.
  run genohype query "$VARIANTS_HT" $(scale_interval_flags) --count \
    || echo "WARN: source-count query failed (transient GCS read) — informational only, continuing"

  # Per-arm loaded counts.
  run_db postgres "sudo -u postgres psql -At -d bench -c 'SELECT count(*) FROM variants;'"
  run_db postgres "sudo -u postgres psql -At -d bench -c 'SELECT count(*) FROM genes;'"
  run_db es       "curl -s localhost:9200/gnomad_v4_variants/_count"
  run_db es       "curl -s localhost:9200/genes_grch38/_count"
  run_db clickhouse "clickhouse-client -q 'SELECT count(*) FROM variants'"
  run_db clickhouse "clickhouse-client -q 'SELECT count(*) FROM genes'"

  # Disk footprint per arm (Phase-0 extrapolation validation; DESIGN sizing table).
  for arm in postgres es clickhouse duckdb; do
    run_db "$arm" "df -h /mnt/disks/ssd 2>/dev/null || df -h /"
  done

  # gcs-cache: blob count should equal the loaded (in-region) genes count above
  # (postgres `SELECT count(*) FROM genes` / es genes_grch38/_count). NB: a raw
  # `genohype query "$GENES_HT" --fields gene_id --count` is NOT a valid expectation
  # here — the genes HT is gene_id-keyed so --interval doesn't filter it (returns
  # all ~61k genome-wide); use the loaded genes count as the reconciliation target.
  run bash -c "gsutil ls '${CACHE_PREFIX}/*.json' | wc -l"
}

# ---------------------------------------------------------------------------
# Footprint capture — INSERT one arm_footprints row per arm into the shared
# results SQLite (RESULTS_DB), feeding the Phase-6 dashboard's disk/$ table.
#
# Maps the verify-stage measurements to the schema.sql columns:
#   disk_bytes        <- `df -B1 $DATA_MOUNT` "used" column on the DB VM
#                        (df -h is human-readable; -B1 gives exact bytes to store)
#   ram_bytes         <- arm_ram_bytes(vm_type)         (VM shape RAM)
#   ingest_secs       <- $INGEST_SECS (wall time of the load steps, this run)
#   n_variants        <- the reconciled loaded count this stage already computes
#   cache_blob_count  <- `gsutil ls $CACHE_PREFIX/*.json | wc -l` (gcs-cache arms)
#   vm_type           <- arm_vm_type(arm) for the active scale's db_profile
#   monthly_cost_usd  <- arm_monthly_cost_usd(vm_type)  (ESTIMATE, is_estimate=0
#                        as it's a measured-run row but cost itself is derived)
#
# SAFETY: only runs under --execute. In dry-run it prints the df/gsutil/SQL it
# WOULD run (no SSH, no DB write). Sourcing/`bash -n` never reach here.
# ---------------------------------------------------------------------------

# fp_disk_bytes <arm> — used bytes on the DB VM's data mount (0 / empty on error).
fp_disk_bytes() {
  local arm="$1"
  local vm="gnomad-bench-${SCALE}-db-${arm}"
  # `df -B1 --output=used` prints a header + one number; tail to the number.
  # Fall back to '/' if the SSD mount is absent. GCS arms have no VM → empty.
  gcloud compute ssh "$vm" --project "$PROJECT" --zone "$ZONE" --tunnel-through-iap \
    --command "( df -B1 --output=used '$DATA_MOUNT' 2>/dev/null || df -B1 --output=used / ) | tail -1 | tr -d '[:space:]'" \
    2>/dev/null || echo ""
}

# fp_arm_count <arm> — loaded variant row count for the arm (reconciliation aid).
fp_arm_count() {
  local arm="$1"
  local vm="gnomad-bench-${SCALE}-db-${arm}"
  case "$arm" in
    postgres)   gcloud compute ssh "$vm" --project "$PROJECT" --zone "$ZONE" --tunnel-through-iap --command "sudo -u postgres psql -At -d bench -c 'SELECT count(*) FROM variants;'" 2>/dev/null || echo "" ;;
    es)         gcloud compute ssh "$vm" --project "$PROJECT" --zone "$ZONE" --tunnel-through-iap --command "curl -s localhost:9200/gnomad_v4_variants/_count | sed -E 's/.*\"count\":([0-9]+).*/\\1/'" 2>/dev/null || echo "" ;;
    clickhouse) gcloud compute ssh "$vm" --project "$PROJECT" --zone "$ZONE" --tunnel-through-iap --command "clickhouse-client -q 'SELECT count(*) FROM variants'" 2>/dev/null || echo "" ;;
    *)          echo "" ;;
  esac
}

record_footprints() {
  banner "Step 5: footprint capture -> arm_footprints in $RESULTS_DB"

  # Cache blob count (shared across arms; gcs-cache arms record it, others NULL).
  local blob_count=""

  for arm in postgres es clickhouse duckdb hail-gcs gcs-cache-mem; do
    local vm_type ram_bytes cost disk n
    vm_type="$(arm_vm_type "$arm")"
    ram_bytes="$(arm_ram_bytes "$vm_type")"
    cost="$(arm_monthly_cost_usd "$vm_type")"

    case "$arm" in
      gcs-cache-mem)
        if [[ "$EXECUTE" -eq 1 && -z "$blob_count" ]]; then
          blob_count="$(gsutil ls "${CACHE_PREFIX}/*.json" 2>/dev/null | wc -l | tr -d '[:space:]')"
        fi
        disk=""; n=""
        ;;
      hail-gcs|duckdb)
        # GCS/object-storage arms: no local DB VM disk to measure here.
        disk=""; n=""
        ;;
      *)
        if [[ "$EXECUTE" -eq 1 ]]; then
          disk="$(fp_disk_bytes "$arm")"
          n="$(fp_arm_count "$arm")"
        else
          disk=""; n=""
        fi
        ;;
    esac

    if [[ "$EXECUTE" -eq 1 ]]; then
      echo "+ record arm_footprints: arm=$arm vm=$vm_type disk=${disk:-null}B ram=${ram_bytes:-null}B ingest=${INGEST_SECS}s n=${n:-null} blobs=${blob_count:-null} cost=\$$cost"
      "$RECORD_FOOTPRINT" \
        --db "$RESULTS_DB" --arm "$arm" --scale "$SCALE" --width "$WIDTH" \
        --is-estimate 0 \
        --disk-bytes "${disk}" --ram-bytes "${ram_bytes}" \
        --ingest-secs "${INGEST_SECS}" --n-variants "${n}" \
        --cache-blob-count "${blob_count}" \
        --vm-type "$vm_type" --monthly-cost-usd "$cost" \
        --notes "phase4 ingest ${SCALE}/${WIDTH}; cost is an estimate"
    else
      echo "DRY-RUN: would measure df -B1 '$DATA_MOUNT' on gnomad-bench-${SCALE}-db-${arm} and gsutil ls '${CACHE_PREFIX}/*.json' | wc -l"
      echo "DRY-RUN: $RECORD_FOOTPRINT --db $RESULTS_DB --arm $arm --scale $SCALE --width $WIDTH --is-estimate 0 --disk-bytes <df> --ram-bytes ${ram_bytes:-null} --ingest-secs <wall> --n-variants <count> --cache-blob-count <blobs> --vm-type $vm_type --monthly-cost-usd $cost --notes 'phase4 ingest ${SCALE}/${WIDTH}; cost is an estimate'"
    fi
  done
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
echo "gnomad-bench ingest — scale=$SCALE width=$WIDTH execute=$EXECUTE"
echo "  project=$PROJECT zone=$ZONE pool=$POOL"
echo "  variants_ht=$VARIANTS_HT"
echo "  genes_ht=$GENES_HT"
echo "  cache_prefix=$CACHE_PREFIX"

# Wall-clock the load/cache stages so the footprint capture has ingest_secs.
INGEST_START="$SECONDS"
[[ "$SKIP_GENES"    -eq 1 ]] || load_genes
[[ "$SKIP_VARIANTS" -eq 1 ]] || load_variants
[[ "$SKIP_CACHE"    -eq 1 ]] || build_cache
INGEST_SECS="$(( SECONDS - INGEST_START ))"

if [[ "$SKIP_VERIFY" -ne 1 ]]; then
  # verify is an informational sanity-print step (source/loaded counts, df). Its
  # checks can fail transiently (GCS reads) or on a VM's local-socket auth without
  # invalidating the run — and they must NOT abort the footprint capture that
  # follows (the actual arm_footprints deliverable; its measurements are already
  # best-effort). Calling it via `||` also suppresses set -e inside verify.
  verify || echo "WARN: Step 4 verify sanity-checks failed (informational) — continuing to footprint capture"
  record_footprints
fi

banner "ingest ($SCALE) complete"
if [[ "$EXECUTE" -ne 1 ]]; then
  echo "(dry-run — no commands executed; re-run with --execute to perform the ingest)"
fi

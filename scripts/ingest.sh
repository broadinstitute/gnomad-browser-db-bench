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
# How many genes per cache-build pool task (chunk size).
CACHE_CHUNK="${CACHE_CHUNK:-500}"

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
  banner "Step 1: genes-table load (postgres + es)"
  local ivl; ivl="$(scale_interval_flags)"

  # Postgres genes table.
  run_db postgres \
    "genohype export genes-postgres '$GENES_HT' postgres://bench@localhost/bench genes $ivl --recreate"

  # Elasticsearch genes index.
  run_db es \
    "genohype export genes-elasticsearch '$GENES_HT' http://localhost:9200 genes_grch38 --shards $(es_shards "$SCALE") $ivl --recreate"
}

# ---------------------------------------------------------------------------
# Step 2 — variants load per arm. Each export reads the HT from GCS and streams
# into the local datastore; duckdb/wasm-gcs-duckdb get browser-tuned Parquet on
# the export bucket. clickhouse/duckdb reuse the existing genohype exporters.
# ---------------------------------------------------------------------------
load_variants() {
  banner "Step 2: variants load (width=$WIDTH)"
  local ivl; ivl="$(scale_interval_flags)"

  run_db postgres \
    "genohype export postgres '$VARIANTS_HT' postgres://bench@localhost/bench variants --width $WIDTH $ivl --recreate"

  run_db es \
    "genohype export elasticsearch '$VARIANTS_HT' http://localhost:9200 gnomad_v4_variants --shards $(es_shards "$SCALE") --width $WIDTH $ivl --recreate --forcemerge"

  run_db clickhouse \
    "genohype export clickhouse '$VARIANTS_HT' http://localhost:8123 variants $ivl"

  # duckdb arm + axis-3 wasm-gcs-duckdb: browser-tuned Parquet (~100k-row groups,
  # sorted by (contig,pos)) to the CORS export bucket. Run on the spot pool.
  run genohype export parquet "$VARIANTS_HT" "gs://${EXPORT_BUCKET}/parquet/${SCALE}/variants.parquet" \
      --width "$WIDTH" $ivl
}

# ---------------------------------------------------------------------------
# Step 3 — gcs-cache build: enumerate genes for the active scale, chunk them, and
# submit a `build_cache` pool job. The worker (gnomad-lr LrTaskHandler) writes one
# {gene_id}.json GeneVariantsResponse blob per gene to $CACHE_PREFIX.
# ---------------------------------------------------------------------------
build_cache() {
  banner "Step 3: gcs-cache build -> $CACHE_PREFIX"
  local ivl; ivl="$(scale_interval_flags)"
  local geneids="/tmp/gnomad-bench-${SCALE}-gene-ids.txt"
  local manifest="/tmp/gnomad-bench-${SCALE}-cache-manifest.json"

  # Enumerate gene_ids on the active scale's region(s) from the genes HT.
  run genohype query "$GENES_HT" $ivl --fields gene_id --format tsv --output "$geneids"

  # Chunk gene_ids into a pool manifest (one task per CACHE_CHUNK genes). Built in
  # Python for clean JSON; skipped in dry-run (no gene-id file exists yet).
  if [[ "$EXECUTE" -eq 1 ]]; then
    python3 - "$geneids" "$manifest" "$CACHE_CHUNK" <<'PY'
import json, sys
ids = [l.strip() for l in open(sys.argv[1]) if l.strip() and l.strip() != "gene_id"]
chunk = int(sys.argv[3])
tasks = [{"gene_ids": ids[i:i+chunk], "label": f"cache {i}-{i+chunk}"}
         for i in range(0, len(ids), chunk)]
json.dump(tasks, open(sys.argv[2], "w"))
print(f"{len(ids)} genes -> {len(tasks)} cache tasks")
PY
  else
    echo "DRY-RUN: chunk $geneids into $manifest (${CACHE_CHUNK} genes/task)"
  fi

  # Job-wide payload carries the table paths + output prefix; each task carries its
  # gene_ids chunk. The pool worker reuses genohype_core::export::build_cache.
  local payload
  payload="$(printf '{"action":"build_cache","genes_path":"%s","variants_path":"%s","output_prefix":"%s"}' \
             "$GENES_HT" "$VARIANTS_HT" "$CACHE_PREFIX")"
  run genohype pool submit "$POOL" -- custom --payload "$payload" --manifest "$manifest"
}

# ---------------------------------------------------------------------------
# Step 4 — verification (acceptance checks). Real reconciliation needs loaded data
# and is the final-pass authority; here we emit the exact checks.
# ---------------------------------------------------------------------------
verify() {
  banner "Step 4: verification"

  # Source row count per region (the reconciliation target). `loaded == source`.
  run genohype query "$VARIANTS_HT" $(scale_interval_flags) --count

  # Per-arm loaded counts.
  run_db postgres "psql -At -U bench -d bench -c 'SELECT count(*) FROM variants;'"
  run_db postgres "psql -At -U bench -d bench -c 'SELECT count(*) FROM genes;'"
  run_db es       "curl -s localhost:9200/gnomad_v4_variants/_count"
  run_db es       "curl -s localhost:9200/genes_grch38/_count"
  run_db clickhouse "clickhouse-client -q 'SELECT count(*) FROM variants'"

  # Disk footprint per arm (Phase-0 extrapolation validation; DESIGN sizing table).
  for arm in postgres es clickhouse duckdb; do
    run_db "$arm" "df -h /mnt/disks/ssd 2>/dev/null || df -h /"
  done

  # gcs-cache: blob count must equal gene count.
  run bash -c "gsutil ls '${CACHE_PREFIX}/*.json' | wc -l"
  run genohype query "$GENES_HT" $(scale_interval_flags) --fields gene_id --count
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
echo "gnomad-bench ingest — scale=$SCALE width=$WIDTH execute=$EXECUTE"
echo "  project=$PROJECT zone=$ZONE pool=$POOL"
echo "  variants_ht=$VARIANTS_HT"
echo "  genes_ht=$GENES_HT"
echo "  cache_prefix=$CACHE_PREFIX"

[[ "$SKIP_GENES"    -eq 1 ]] || load_genes
[[ "$SKIP_VARIANTS" -eq 1 ]] || load_variants
[[ "$SKIP_CACHE"    -eq 1 ]] || build_cache
[[ "$SKIP_VERIFY"   -eq 1 ]] || verify

banner "ingest ($SCALE) complete"
if [[ "$EXECUTE" -ne 1 ]]; then
  echo "(dry-run — no commands executed; re-run with --execute to perform the ingest)"
fi

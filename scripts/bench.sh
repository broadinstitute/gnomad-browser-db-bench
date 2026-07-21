#!/usr/bin/env bash
#
# gnomad-bench — deploy + sweep driver for the per-arm Cloud Run topology.
#
# Replaces scripts/smoke-sweep.sh, which drove the OLD single-service model
# (reconfigure one `gnomad-bench-api` service per arm via `gcloud run services
# update`, then benchmark). infra/cloudrun.tf now templates ONE service per arm
# (`gnomad-bench-api-<arm>`, var.api_arms), all standing at once and scaled to
# zero. This script owns the two operator actions that topology needs:
#
#   bench.sh up    [--scale smoke|subset|full] [--no-build]   image build + config
#                                                             sync + terraform apply
#   bench.sh sweep [--scale …] [--arms a,b,…] [runner opts]   per-arm benchmark, each
#                                                             arm hitting ITS OWN URL
#   bench.sh urls  [--scale …]                                print `api_uris` map
#   bench.sh down  [--scale …]                                terraform destroy
#   bench.sh export [--scale …]                               results DB -> dashboard JSON
#   bench.sh e2e   [--scale …] [--load] [--down] [--arms a,b] up->[load]->sweep->export->[down]
#
# WHY per-arm URLs: benchmark/run.ts takes a single --api URL. Under the new
# topology each arm is a separate service, so the sweep reads
# `terraform output -json api_uris` (arm -> URL, keyed by run.ts arm names) and
# invokes the runner once per arm against that arm's URL — no redeploy between
# arms.
#
# WHY serial: shared-backend arms (postgres-json/postgres-typed/tiered-* share the
# ONE postgres VM; gcs-cache-*/hail-gcs share the GCS bucket) must never be *timed*
# concurrently or they pollute each other's numbers (cloudrun.tf). Running one
# run.ts at a time makes that impossible by construction.
#
# Must run with gcloud auth available (NOT in a restricted sandbox): it calls
# terraform (which talks to GCP), `gcloud storage`, `gcloud builds`, and the runner
# fetches an identity token via `gcloud auth print-identity-token` (--auth-gcloud).
#
# Validate without running:   bash -n scripts/bench.sh
set -uo pipefail

PROJECT="${PROJECT:-gnomadev}"
REGION="${REGION:-us-east1}"
EXPORT_BUCKET="${EXPORT_BUCKET:-gnomad-bench-export}"
IMAGE="${IMAGE:-us-docker.pkg.dev/gnomadev/gnomad/gnomad-bench-api}"

BENCH_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ECO_ROOT="$(cd "$BENCH_ROOT/.." && pwd)"
INFRA="$BENCH_ROOT/infra"
BACKEND="$ECO_ROOT/gnomad-browser-lite/backend"

# Runner knobs (defaults mirror the smoke sweep: a clean c1 datastore-isolated
# number + moka ceiling per arm). Override via env.
DB="${DB:-$BENCH_ROOT/results/bench.sqlite}"
WARMUP="${WARMUP:-3}"
MEASURE="${MEASURE:-12}"
CACHES="${CACHES:-off,on}"
CONCURRENCY="${CONCURRENCY:-1}"
WIDTHS="${WIDTHS:-browser-minimal}"

# Preferred sweep order: fast arms first so failures surface cheaply; slow
# GCS-read arms last. Arms with no `api_uris` entry (not templated) are skipped.
DEFAULT_ARM_ORDER="duckdb clickhouse postgres-json postgres-typed es tiered-cds tiered-genebody gcs-cache-mem gcs-cache-file gcs-cache-lazy hail-gcs"

die() { echo "FATAL: $*" >&2; exit 1; }

# --scale <s> pulled out of "$@"; remaining args are echoed back for the caller to
# forward (runner passthrough). Sets globals SCALE and REST (array).
SCALE="smoke"
parse_scale_and_rest() {
  REST=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --scale) SCALE="${2:?--scale needs a value}"; shift 2 ;;
      --scale=*) SCALE="${1#*=}"; shift ;;
      *) REST+=("$1"); shift ;;
    esac
  done
  case "$SCALE" in smoke|subset|full) ;; *) die "--scale must be smoke|subset|full (got $SCALE)";; esac
}

tfvars_for_scale() {
  local f="$INFRA/$SCALE.tfvars"
  [[ -f "$f" ]] || die "missing $f (expected infra/$SCALE.tfvars)"
  echo "$f"
}

# Resolve the per-arm URL map from terraform state -> writes "arm<TAB>url" lines.
api_uris() {
  terraform -chdir="$INFRA" output -json api_uris 2>/dev/null \
    | node -e 'const m=JSON.parse(require("fs").readFileSync(0,"utf8")||"{}");for(const[k,v]of Object.entries(m))console.log(k+"\t"+v)'
}

# ---------------------------------------------------------------------------
cmd_up() {
  parse_scale_and_rest "$@"
  local no_build=0 full_ack=0
  if [[ ${#REST[@]} -gt 0 ]]; then
    for a in "${REST[@]}"; do
      case "$a" in
        --no-build) no_build=1 ;;
        --i-understand-full-cost) full_ack=1 ;;
        *) die "up: unknown arg '$a'";;
      esac
    done
  fi
  [[ "$SCALE" == "full" && $full_ack -ne 1 ]] && \
    die "refusing 'up --scale full' without --i-understand-full-cost (the full profile is the major spend — see infra/full.tfvars)."

  # 1. Config sync — the per-arm services gcsfuse-mount the export bucket and read
  #    /mnt/cfg/config/<arm>.toml, so infra/configs must be current in the bucket
  #    (closes drift such as a locally-added hail-gcs.toml never uploaded).
  echo "── sync configs -> gs://$EXPORT_BUCKET/config/"
  gcloud storage cp "$INFRA"/configs/*.toml "gs://$EXPORT_BUCKET/config/" --project "$PROJECT" \
    || die "config sync failed"

  # 2. Build & push the API image; apply against the reproducible :<backend-sha>
  #    tag (build-api-image.sh always tags both :latest and :<sha>).
  local sha img
  sha="$(git -C "$BACKEND" rev-parse --short HEAD 2>/dev/null || echo manual)"
  img="$IMAGE:$sha"
  if [[ $no_build -eq 1 ]]; then
    echo "── skip build (--no-build); applying with existing image $img"
  else
    echo "── build image -> $img"
    TAG="$sha" IMAGE="$IMAGE" PROJECT="$PROJECT" "$BENCH_ROOT/scripts/build-api-image.sh" \
      || die "image build failed"
  fi

  # 3. terraform apply for this profile, pinning the freshly-built image.
  local vf; vf="$(tfvars_for_scale)"
  echo "── terraform apply (-var-file=$SCALE.tfvars, api_image=$img)"
  terraform -chdir="$INFRA" apply -var-file="$vf" -var "api_image=$img" \
    || die "terraform apply failed"

  echo
  echo "UP COMPLETE ($SCALE). Per-arm URLs:"
  api_uris | sed 's/^/  /'
}

# ---------------------------------------------------------------------------
cmd_sweep() {
  parse_scale_and_rest "$@"
  local arms_csv="" passthrough=()
  local rest=(); [[ ${#REST[@]} -gt 0 ]] && rest=("${REST[@]}")
  local i=0
  while [[ $i -lt ${#rest[@]} ]]; do
    case "${rest[$i]}" in
      --arms) arms_csv="${rest[$((i+1))]:?--arms needs a value}"; i=$((i+2)) ;;
      --arms=*) arms_csv="${rest[$i]#*=}"; i=$((i+1)) ;;
      *) passthrough+=("${rest[$i]}"); i=$((i+1)) ;;
    esac
  done

  # Build arm -> URL lookup from live terraform state.
  declare -A URL
  local any=0
  while IFS=$'\t' read -r arm url; do
    [[ -n "$arm" ]] || continue
    URL["$arm"]="$url"; any=1
  done < <(api_uris)
  [[ $any -eq 1 ]] || die "no api_uris in terraform state — run 'bench.sh up --scale $SCALE' first (from $INFRA)."

  # Which arms to sweep: explicit --arms (in given order), else the preferred
  # order intersected with what's actually templated.
  local arms=()
  if [[ -n "$arms_csv" ]]; then
    IFS=',' read -r -a arms <<< "$arms_csv"
  else
    for a in $DEFAULT_ARM_ORDER; do [[ -n "${URL[$a]:-}" ]] && arms+=("$a"); done
  fi
  [[ ${#arms[@]} -gt 0 ]] || die "no arms to sweep (empty --arms, or none of the preferred arms are templated)"

  echo "scale=$SCALE  db=$DB"
  echo "arms: ${arms[*]}"
  echo

  local -a OK=() FAIL=() SKIP=()
  for arm in "${arms[@]}"; do
    local url="${URL[$arm]:-}"
    if [[ -z "$url" ]]; then
      echo "  ⚠ no service URL for '$arm' (not in api_arms?) — skipping" >&2
      SKIP+=("$arm"); continue
    fi
    echo "============================================================"
    echo "ARM: $arm  ->  $url   ($(date -u +%H:%M:%SZ))"
    echo "============================================================"
    local -a cmd=(node --experimental-strip-types --no-warnings "$BENCH_ROOT/benchmark/run.ts"
      --scale "$SCALE" --api "$url" --arms "$arm"
      --widths "$WIDTHS" --caches "$CACHES" --concurrency "$CONCURRENCY"
      --warmup "$WARMUP" --measure "$MEASURE" --no-oracle --auth-gcloud --db "$DB")
    [[ ${#passthrough[@]} -gt 0 ]] && cmd+=("${passthrough[@]}")
    if "${cmd[@]}"; then
      OK+=("$arm")
    else
      echo "  ✗ benchmark failed for $arm" >&2
      FAIL+=("$arm")
    fi
    echo
  done

  echo "============================================================"
  echo "SWEEP COMPLETE ($SCALE)"
  echo "  ok:      ${OK[*]:-none}"
  echo "  failed:  ${FAIL[*]:-none}"
  echo "  skipped: ${SKIP[*]:-none}"
  [[ ${#FAIL[@]} -eq 0 ]]
}

# ---------------------------------------------------------------------------
cmd_urls() {
  parse_scale_and_rest "$@"
  api_uris
}

cmd_down() {
  parse_scale_and_rest "$@"
  local vf; vf="$(tfvars_for_scale)"
  echo "── terraform destroy (-var-file=$SCALE.tfvars)"
  terraform -chdir="$INFRA" destroy -var-file="$vf"
}

# Regenerate the dashboard's data snapshot from the results DB. The frontend
# fetches frontend/public/benchmark-data.json (else falls back to the synthetic
# fixture), so this is the "browse data" prep step.
cmd_export() {
  parse_scale_and_rest "$@"   # accepts --db via env; ignores --scale
  local out="$BENCH_ROOT/frontend/public/benchmark-data.json"
  echo "── export $DB -> $out"
  ( cd "$BENCH_ROOT/frontend" && \
    node --experimental-strip-types --no-warnings scripts/export-results.ts \
      --db "$DB" --out "$out" ) || die "export-results failed"
  echo "  serve it:  (cd frontend && npm run dev)   # or: npm run build && npm run preview"
}

# One-shot loop: up -> [load] -> sweep -> export -> [down]. `load` and `down` are
# OFF by default — a warm cycle reuses the standing DB VMs (data persists across a
# per-arm Cloud Run re-apply) and teardown is destructive (kills the DB VMs, so the
# next cold cycle must re-ingest). `sweep` failures don't abort the export; partial
# results are still worth browsing.
cmd_e2e() {
  local do_load=0 do_down=0 full_ack=0
  local up_extra=() sweep_extra=()
  SCALE="smoke"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --scale) SCALE="${2:?--scale needs a value}"; shift 2 ;;
      --scale=*) SCALE="${1#*=}"; shift ;;
      --load) do_load=1; shift ;;
      --down) do_down=1; shift ;;
      --no-build) up_extra+=(--no-build); shift ;;
      --i-understand-full-cost)
        full_ack=1
        up_extra+=(--i-understand-full-cost)
        sweep_extra+=(--i-understand-full-cost)
        shift
        ;;
      --arms) sweep_extra+=(--arms "${2:?--arms needs a value}"); shift 2 ;;
      --arms=*) sweep_extra+=("$1"); shift ;;
      *) die "e2e: unknown arg '$1'";;
    esac
  done
  case "$SCALE" in smoke|subset|full) ;; *) die "--scale must be smoke|subset|full (got $SCALE)";; esac
  [[ "$SCALE" == "full" && $full_ack -ne 1 ]] && \
    die "refusing 'e2e --scale full' without --i-understand-full-cost."

  echo "########## e2e ($SCALE): up$([[ $do_load -eq 1 ]] && echo ' -> load') -> sweep -> export$([[ $do_down -eq 1 ]] && echo ' -> down') ##########"

  local up_args=(--scale "$SCALE"); [[ ${#up_extra[@]} -gt 0 ]] && up_args+=("${up_extra[@]}")
  cmd_up "${up_args[@]}"

  if [[ $do_load -eq 1 ]]; then
    echo "########## load (ingest --execute) ##########"
    local ing=("$BENCH_ROOT/scripts/ingest.sh" --scale "$SCALE" --execute)
    [[ "$SCALE" == "full" ]] && ing+=(--i-understand-full-cost)
    "${ing[@]}" || die "ingest failed"
  fi

  echo "########## sweep ##########"
  local sweep_ok=1
  local sweep_args=(--scale "$SCALE"); [[ ${#sweep_extra[@]} -gt 0 ]] && sweep_args+=("${sweep_extra[@]}")
  cmd_sweep "${sweep_args[@]}" || sweep_ok=0

  echo "########## export ##########"
  cmd_export --scale "$SCALE"

  if [[ $do_down -eq 1 ]]; then
    echo "########## down ##########"
    cmd_down --scale "$SCALE"
  fi

  echo
  echo "E2E COMPLETE ($SCALE). sweep=$([[ $sweep_ok -eq 1 ]] && echo ok || echo 'some-arms-failed')"
  echo "Browse:  cd frontend && npm run dev   (dashboard reads public/benchmark-data.json)"
  [[ $sweep_ok -eq 1 ]]
}

# ---------------------------------------------------------------------------
main() {
  local sub="${1:-}"; shift || true
  case "$sub" in
    up)     cmd_up "$@" ;;
    sweep)  cmd_sweep "$@" ;;
    urls)   cmd_urls "$@" ;;
    down)   cmd_down "$@" ;;
    export) cmd_export "$@" ;;
    e2e)    cmd_e2e "$@" ;;
    ""|-h|--help)
      sed -n '/^# gnomad-bench —/,/^# Validate without running/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      ;;
    *) die "unknown subcommand '$sub' (want: up|sweep|urls|down|export|e2e)";;
  esac
}
main "$@"

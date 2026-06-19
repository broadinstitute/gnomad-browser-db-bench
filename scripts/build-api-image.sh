#!/usr/bin/env bash
#
# Build & push the gnomad-bench shared API image via Cloud Build.
#
# Assembles a pruned, HERMETIC build context — the sibling
# gnomad-browser-lite/backend crate plus the genohype workspace it path-depends on
# (core/cli/pool/mcp), minus ~65G of build artifacts — and submits it to Cloud
# Build. No git auth, no Cargo.toml edits: the image is built from your local
# source-of-truth. (See docs/phase4 / DESIGN; Dockerfile lives with the crate.)
#
#   ./scripts/build-api-image.sh                 # -> :latest + :<backend-sha>
#   TAG=smoke ./scripts/build-api-image.sh       # custom tag
#   DRY_RUN=1 ./scripts/build-api-image.sh        # stage only, print the submit cmd
set -euo pipefail

PROJECT="${PROJECT:-gnomadev}"
IMAGE="${IMAGE:-us-docker.pkg.dev/gnomadev/gnomad/gnomad-bench-api}"
TAG="${TAG:-latest}"
DRY_RUN="${DRY_RUN:-0}"

BENCH_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ECO_ROOT="$(cd "$BENCH_ROOT/.." && pwd)"
GENOHYPE="$ECO_ROOT/genohype"
BACKEND="$ECO_ROOT/gnomad-browser-lite/backend"

for p in "$GENOHYPE/Cargo.toml" "$BACKEND/Cargo.toml"; do
  [[ -f "$p" ]] || { echo "ERROR: missing $p — run from a full genohype-eco checkout." >&2; exit 1; }
done

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
echo "Staging hermetic build context -> $STAGE"

mkdir -p "$STAGE/genohype" "$STAGE/gnomad-browser-lite"
# genohype workspace: manifests + the 4 members (core cli pool mcp); drop target/.
cp "$GENOHYPE/Cargo.toml" "$GENOHYPE/Cargo.lock" "$STAGE/genohype/"
rsync -a --exclude='target/' \
  "$GENOHYPE/core" "$GENOHYPE/cli" "$GENOHYPE/pool" "$GENOHYPE/mcp" "$STAGE/genohype/"
# the API crate itself; drop its target/.
rsync -a --exclude='target/' "$BACKEND" "$STAGE/gnomad-browser-lite/"

echo "Context size: $(du -sh "$STAGE" | cut -f1)"

SHA="$(git -C "$BACKEND" rev-parse --short HEAD 2>/dev/null || echo manual)"
SUBS="_IMAGE=${IMAGE}:${TAG},_IMAGE_SHA=${IMAGE}:${SHA},_CACHE_REPO=${IMAGE}-cache"

if [[ "$DRY_RUN" == "1" ]]; then
  echo "DRY-RUN — would run:"
  echo "  gcloud builds submit '$STAGE' --project '$PROJECT' \\"
  echo "    --config '$BENCH_ROOT/infra/cloudbuild.yaml' --substitutions '$SUBS'"
  echo "(staging dir left in place for inspection: $STAGE)"
  trap - EXIT
  exit 0
fi

echo "Submitting to Cloud Build -> ${IMAGE}:${TAG} (and :${SHA})"
gcloud builds submit "$STAGE" \
  --project "$PROJECT" \
  --config "$BENCH_ROOT/infra/cloudbuild.yaml" \
  --substitutions "$SUBS"

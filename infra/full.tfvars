# gnomad-bench — FULL profile (gnomAD v4, production shapes from docs/phase0-sizing.md).
#
# Apply with:   terraform apply -var-file=full.tfvars
# Or:           scripts/bench.sh up --scale full  (gated behind --i-understand-full-cost)
#
# THIS IS THE MAJOR SPEND. multi-TB local-SSD on n2-highmem-16 shapes. Do not
# apply without confirming the subset footprints justify the full-profile shapes
# (DESIGN Phase 4 human gate).

scale_profile = "full"

api_image = "us-docker.pkg.dev/gnomadev/gnomad/gnomad-bench-api:xpos"

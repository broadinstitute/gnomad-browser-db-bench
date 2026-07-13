# gnomad-bench — SUBSET profile (chr21+chr22 on n2 + 1x375GB local-SSD).
#
# Apply with:   terraform apply -var-file=subset.tfvars
# Or:           scripts/bench.sh up --scale subset
#
# The plan's first real cost/disk/IO milestone (see inbox/20260622-next-steps.md).
# Switching smoke -> subset REPLACES the DB VMs (different machine_type + local-SSD)
# and re-ingest is required — data on the smoke boot disks does not carry over.

scale_profile = "subset"

api_image = "us-docker.pkg.dev/gnomadev/gnomad/gnomad-bench-api:xpos"

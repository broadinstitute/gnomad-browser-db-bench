# gnomad-bench — SMOKE profile (chr21:10-11Mb slice on tiny e2 VMs, no local-SSD).
#
# Apply with:   terraform apply -var-file=smoke.tfvars
# Or (preferred, handles image build + config sync + drift): scripts/bench.sh up --scale smoke
#
# WHY THIS FILE EXISTS: variables.tf defaults scale_profile="subset". The live
# smoke substrate was stood up with a throwaway `-var scale_profile=smoke`, so a
# bare `terraform apply` would try to REPLACE every smoke VM at subset size. This
# file pins the profile (and the known-good image tag) so applies are reproducible.

scale_profile = "smoke"

# Image tag currently proven at smoke. scripts/bench.sh overrides this with the
# freshly-built `:<backend-sha>` tag it produces; pin here so a direct
# `terraform apply -var-file=smoke.tfvars` reproduces the known-good deployment.
api_image = "us-docker.pkg.dev/gnomadev/gnomad/gnomad-bench-api:xpos"

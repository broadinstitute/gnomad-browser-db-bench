# gnomad-bench — Phase 3 infrastructure variables.
#
# All values have safe, non-secret defaults sourced from DESIGN.md ("Infrastructure"),
# docs/phase0-sizing.md (§5 VM shapes), and gnomad-lr's lr-viewer Terraform. No secrets
# live here or in any committed file — DB credentials are injected at runtime (Phase 4/5),
# never via Terraform. Override with a (gitignored) terraform.tfvars when applying.

# ---------------------------------------------------------------------------
# Project / location / network. Lives in the gnomadev project, but gnomad-bench
# manages its OWN VPC/subnet/NAT (see network.tf) rather than borrowing the shared
# gnomad-v4-dev network — Scope A decoupling from gnomad-lr.
# ---------------------------------------------------------------------------

variable "project" {
  description = "GCP project hosting the benchmark."
  type        = string
  default     = "gnomadev"
}

variable "region" {
  description = "Region for Cloud Run, buckets, and VMs."
  type        = string
  default     = "us-east1"
}

variable "zone" {
  description = "Zone for the DB VMs and the spot ingest MIG (must offer local-SSD for n2)."
  type        = string
  default     = "us-east1-c"
}

variable "network_name" {
  description = "Name of the gnomad-bench-managed VPC network (created in network.tf)."
  type        = string
  default     = "gnomad-bench-vpc"
}

variable "subnet_name" {
  description = "Name of the gnomad-bench-managed subnetwork in var.region (created in network.tf)."
  type        = string
  default     = "gnomad-bench-subnet"
}

variable "subnet_cidr" {
  description = <<-EOT
    Primary CIDR for the gnomad-bench subnet. This is the DB firewall's internal
    source range and the pool Cloud Run direct-VPC egress draws from it. Any
    private range works (it's an isolated custom-mode VPC); pick one that doesn't
    overlap anything you intend to VPC-peer with later.
  EOT
  type        = string
  default     = "10.190.0.0/20"
}

variable "cloud_run_egress_ranges" {
  description = <<-EOT
    EXTRA internal CIDR(s) to add to the INTERNAL-ONLY DB firewall source set, on
    top of the gnomad-bench subnet CIDR (var.subnet_cidr). With our own VPC and
    Cloud Run direct-VPC egress allocating from that subnet, the subnet range
    already covers Cloud Run, so this defaults to empty.
  EOT
  type        = list(string)
  default     = []
}

# ---------------------------------------------------------------------------
# On-demand DB benchmark VMs, selected by scale profile.
#
# On-demand (NOT spot) so the timed axis-1/axis-2 runs see zero preemption and no
# CPU-steal noise. Three profiles tier cost to intent (this is the DESIGN scale
# staging, plus a tiny "smoke" tier below it):
#
#   smoke  — tiny e2 VMs, NO local-SSD; the minimal-width DBs run on the boot disk.
#            Just big enough to prove ETL + query plumbing on a ~1 Mb region.
#            (e2 doesn't support local-SSD, and 375 GB is overkill for a smoke run.)
#   subset — medium n2 + 1×375 GB local-SSD. Sized for the chr21+chr22 subset
#            (full-width ES/Postgres subset ≈ 50-65 GB — fits one local-SSD).
#   full   — production shapes from docs/phase0-sizing.md §5 (multi-TB local-SSD).
#
# local_ssd_count is in 375 GB NVMe units (n2 allows 0,1,2,4,8,16,24; 0 = data on
# the boot disk). Pick a profile with `scale_profile`; override `db_profiles` to tune.
# ---------------------------------------------------------------------------

variable "scale_profile" {
  description = "Which DB-VM sizing profile to provision: smoke | subset | full."
  type        = string
  default     = "subset"

  validation {
    condition     = contains(["smoke", "subset", "full"], var.scale_profile)
    error_message = "scale_profile must be one of: smoke, subset, full (the built-in db_profiles keys)."
  }
}

variable "db_profiles" {
  description = <<-EOT
    Per-profile, per-arm on-demand DB VM shapes. Outer key = profile
    (smoke|subset|full); inner key = arm. `scale_profile` selects the profile.
    local_ssd_count = 0 puts DB data on the (boot_disk_gb-sized) boot disk.
  EOT
  type = map(map(object({
    machine_type    = string
    local_ssd_count = number
    boot_disk_gb    = number
  })))

  default = {
    # Tiny — ETL/query smoke test on ~1 Mb. No local-SSD; DB data on the boot disk.
    smoke = {
      clickhouse = { machine_type = "e2-standard-4", local_ssd_count = 0, boot_disk_gb = 50 }
      duckdb     = { machine_type = "e2-standard-4", local_ssd_count = 0, boot_disk_gb = 50 }
      es         = { machine_type = "e2-standard-4", local_ssd_count = 0, boot_disk_gb = 50 }
      postgres   = { machine_type = "e2-standard-4", local_ssd_count = 0, boot_disk_gb = 50 }
      tiered     = { machine_type = "e2-standard-4", local_ssd_count = 0, boot_disk_gb = 50 }
      gcs-cache  = { machine_type = "e2-standard-2", local_ssd_count = 0, boot_disk_gb = 50 }
    }
    # Medium — chr21+chr22 subset run. One 375 GB local-SSD is ample.
    subset = {
      clickhouse = { machine_type = "n2-standard-8", local_ssd_count = 1, boot_disk_gb = 100 }
      duckdb     = { machine_type = "n2-standard-8", local_ssd_count = 1, boot_disk_gb = 100 }
      es         = { machine_type = "n2-highmem-8", local_ssd_count = 1, boot_disk_gb = 100 }
      postgres   = { machine_type = "n2-highmem-8", local_ssd_count = 1, boot_disk_gb = 100 }
      tiered     = { machine_type = "n2-highmem-8", local_ssd_count = 1, boot_disk_gb = 100 }
      gcs-cache  = { machine_type = "n2-highmem-8", local_ssd_count = 0, boot_disk_gb = 100 }
    }
    # Full — production scale (docs/phase0-sizing.md §5).
    full = {
      clickhouse = { machine_type = "n2-standard-16", local_ssd_count = 4, boot_disk_gb = 100 }
      duckdb     = { machine_type = "n2-standard-16", local_ssd_count = 4, boot_disk_gb = 100 }
      es         = { machine_type = "n2-highmem-16", local_ssd_count = 8, boot_disk_gb = 100 }
      postgres   = { machine_type = "n2-highmem-16", local_ssd_count = 8, boot_disk_gb = 100 }
      tiered     = { machine_type = "n2-highmem-16", local_ssd_count = 8, boot_disk_gb = 100 }
      gcs-cache  = { machine_type = "n2-highmem-16", local_ssd_count = 0, boot_disk_gb = 100 }
    }
  }
}

variable "db_vm_public_ip" {
  description = <<-EOT
    Attach an ephemeral public IP to DB VMs. Default false keeps DBs off the public
    internet (defense-in-depth alongside the INTERNAL-ONLY firewall); egress for
    apt/GCS then relies on Private Google Access / Cloud NAT on the subnet. Set true
    only if the subnet lacks those and you accept a public egress IP (ingress to DB
    ports stays internal-only regardless).
  EOT
  type        = bool
  default     = false
}

# ---------------------------------------------------------------------------
# Spot ingest pool (genohype workers — untimed extract/format → GCS).
# Spot is acceptable here because this work is untimed (DESIGN spot/on-demand split).
# Provisioned as an instance template + zonal MIG; target_size defaults to 0 so the
# genohype-pool CLI (genohype.toml) owns runtime scaling without a Terraform fight.
# ---------------------------------------------------------------------------

variable "ingest_machine_type" {
  description = "Machine type for spot ingest workers."
  type        = string
  default     = "n2-standard-16"
}

variable "ingest_worker_count" {
  description = "MIG target size for spot ingest workers (0 = pool CLI manages scaling)."
  type        = number
  default     = 0
}

variable "ingest_boot_disk_gb" {
  description = "Boot disk size for spot ingest workers."
  type        = number
  default     = 100
}

# ---------------------------------------------------------------------------
# Cloud Run API (the shared Rust VariantBackend API).
# ---------------------------------------------------------------------------

variable "api_image" {
  description = "Container image for the shared Rust benchmark API (tag-pinned)."
  type        = string
  default     = "us-docker.pkg.dev/gnomadev/gnomad/gnomad-bench-api:latest"
}

variable "api_arms" {
  description = <<-EOT
    One Cloud Run service is templated per entry (see cloudrun.tf). Key = the
    runner arm name (benchmark/run.ts DEFAULT_ARMS + postgres-typed); value = the
    config basename under gs://<export_bucket>/config/<value>.toml that the
    service is launched against (`backend --config /mnt/cfg/config/<value>.toml`).
    Each service reads the SAME image; only the --config arg differs. This is the
    "N per-arm services, no redeploy" topology (replaces reconfiguring one service
    per arm). Services coexist, but scripts/bench.sh times them serially to avoid
    interference between configurations that share a datastore.
  EOT
  type        = map(string)
  default = {
    es              = "es"
    clickhouse      = "clickhouse"
    duckdb          = "duckdb"
    postgres-json   = "postgres"
    postgres-typed  = "postgres-typed"
    hail-gcs        = "hail-gcs"
    tiered-cds      = "tiered-cds"
    tiered-genebody = "tiered-genebody"
    gcs-cache-mem   = "gcs-cache"
    gcs-cache-file  = "gcs-cache-file"
    gcs-cache-lazy  = "gcs-cache-lazy"
  }
}

variable "api_startup_probe_seconds" {
  description = <<-EOT
    TCP startup-probe period/timeout (seconds) for the API services. The
    gcs-cache-mem arm preloads every {gene_id}.json blob into RAM before it binds
    the port, so the probe must tolerate a slow first listen; a uniform generous
    value is harmless for the fast arms (it only delays failure detection).
  EOT
  type        = number
  default     = 240
}

variable "api_port" {
  description = "Port the API container listens on (passed as both container_port and $PORT)."
  type        = number
  default     = 8000
}

variable "api_cpu" {
  description = "Cloud Run API CPU limit."
  type        = string
  default     = "4"
}

variable "api_memory" {
  description = "Cloud Run API memory limit."
  type        = string
  default     = "8Gi"
}

variable "api_max_instances" {
  description = "Cloud Run API max instances (keep low; one DB under test at a time)."
  type        = number
  default     = 4
}

variable "api_allow_public" {
  description = <<-EOT
    Grant allUsers run.invoker on the API. Default false: only the benchmark service
    account may invoke it (the runner authenticates with that SA from the same zone).
  EOT
  type        = bool
  default     = false
}

# ---------------------------------------------------------------------------
# Buckets: bench data (private intermediates + pool-ops) and the export bucket
# (Parquet + gene-view cache blobs) which needs CORS for axis-3 browser-direct.
# ---------------------------------------------------------------------------

variable "data_bucket" {
  description = "Private bucket for ingest intermediates and genohype pool-ops DB."
  type        = string
  default     = "gnomad-bench-data"
}

variable "export_bucket" {
  description = "Bucket for browser-direct artifacts (Parquet + {gene_id}.json cache blobs)."
  type        = string
  default     = "gnomad-bench-export"
}

variable "export_bucket_public" {
  description = <<-EOT
    Grant allUsers objectViewer on the export bucket so axis-3 browser-direct
    (wasm-gcs-cached / wasm-gcs-duckdb) can fetch objects from a browser origin.
    Default false — the user opts in (cost/exposure is their call at the gate).
  EOT
  type        = bool
  default     = false
}

variable "export_cors_origins" {
  description = "Allowed CORS origins for browser Range reads against the export bucket."
  type        = list(string)
  default     = ["*"]
}

variable "force_destroy_buckets" {
  description = "Allow `terraform destroy` to delete non-empty buckets. Default false protects data."
  type        = bool
  default     = false
}

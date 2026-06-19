# gnomad-bench — Phase 3 infrastructure variables.
#
# All values have safe, non-secret defaults sourced from DESIGN.md ("Infrastructure"),
# docs/phase0-sizing.md (§5 VM shapes), and gnomad-lr's lr-viewer Terraform. No secrets
# live here or in any committed file — DB credentials are injected at runtime (Phase 4/5),
# never via Terraform. Override with a (gitignored) terraform.tfvars when applying.

# ---------------------------------------------------------------------------
# Project / location / network (project gnomadev, network gnomad-v4-dev — per
# DESIGN.md "Infrastructure" and gnomad-lr/genohype.toml).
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
  description = "Existing VPC network (data source, not managed here)."
  type        = string
  default     = "gnomad-v4-dev"
}

variable "subnet_name" {
  description = "Existing subnetwork in var.region (data source, not managed here)."
  type        = string
  default     = "gnomad-v4-dev-main"
}

variable "cloud_run_egress_ranges" {
  description = <<-EOT
    Internal CIDR(s) used by Cloud Run direct-VPC egress to reach the DB VMs.
    Combined with the subnet CIDR to form the INTERNAL-ONLY DB firewall source set.
    192.168.0.0/20 mirrors the gnomad-lr lr-viewer firewall.
  EOT
  type        = list(string)
  default     = ["192.168.0.0/20"]
}

# ---------------------------------------------------------------------------
# On-demand DB benchmark VMs (shapes from docs/phase0-sizing.md §5).
# On-demand (NOT spot) so the timed axis-1/axis-2 runs see zero preemption and
# no CPU-steal noise. local_ssd_count is in 375 GB NVMe units (n2 allows 0,1,2,4,8,16,24).
# ---------------------------------------------------------------------------

variable "db_vms" {
  description = "Per-arm on-demand DB VM shapes. Key = arm name (used in the VM name)."
  type = map(object({
    machine_type    = string
    local_ssd_count = number
    description     = string
  }))
  default = {
    clickhouse = { machine_type = "n2-standard-16", local_ssd_count = 4, description = "ClickHouse — ZSTD columnar, ~500GB, RAM-light" }
    duckdb     = { machine_type = "n2-standard-16", local_ssd_count = 4, description = "DuckDB over Parquet — ZSTD columnar" }
    es         = { machine_type = "n2-highmem-16", local_ssd_count = 8, description = "Elasticsearch — 1.5-2TB Lucene index, big page cache" }
    postgres   = { machine_type = "n2-highmem-16", local_ssd_count = 8, description = "Postgres JSONB+TOAST — 2TB+, shared_buffers" }
    tiered     = { machine_type = "n2-highmem-16", local_ssd_count = 8, description = "Tiered fast-tier Postgres (cds/genebody) + Hail-GCS cold" }
    gcs-cache  = { machine_type = "n2-highmem-16", local_ssd_count = 0, description = "Materialized gene-view cache — ~60GB blobs resident in RAM" }
  }
}

variable "db_boot_disk_gb" {
  description = "Boot disk size for DB VMs (data lives on local-SSD, hydrated in Phase 4)."
  type        = number
  default     = 100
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

# gnomad-bench — Phase 3 infrastructure (Terraform).
#
# Provisions the benchmark substrate described in DESIGN.md "Infrastructure" and
# docs/phase0-sizing.md §5:
#   * a GCP Spot pool (instance template + zonal MIG) for genohype ingest workers,
#   * on-demand n2-standard-16 / n2-highmem-16 DB VMs with attached local-SSD (NVMe),
#   * Cloud Run for the shared Rust API,
#   * CORS on the export bucket for axis-3 browser-direct Range reads.
#
# HARD HUMAN GATE: stop at `terraform plan`. Do NOT `terraform apply` — machine types,
# the spot/on-demand split, and DBs-not-public are the user's spend/security call.
# No secrets are committed here; DB credentials are injected at runtime (Phase 4/5).

terraform {
  backend "gcs" {
    bucket = "gnomadev-terraform-state"
    prefix = "gnomad-bench"
  }

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 7.22.0"
    }
  }
}

provider "google" {
  project = var.project
  region  = var.region
  zone    = var.zone
}

# --- Network is managed by gnomad-bench (see network.tf) ---

locals {
  # INTERNAL-ONLY source set for the DB firewall: this VPC's subnet CIDR (covers
  # VM↔VM, the IAP SSH bastion, and Cloud Run direct-VPC egress, which allocates
  # from the subnet's primary range) plus any extra ranges. No public ranges.
  db_internal_source_ranges = concat(
    [google_compute_subnetwork.bench.ip_cidr_range],
    var.cloud_run_egress_ranges,
  )

  # DB VM shapes for the selected scale profile (smoke | subset | full).
  db_vms = var.db_profiles[var.scale_profile]

  # ---------------------------------------------------------------------------
  # Per-arm DB-VM provisioning (metadata_startup_script).
  #
  # Each script = the shared common.sh header (logging, idempotency helpers, and
  # the genohype-binary staging from the export bucket) concatenated with the
  # arm-specific installer. Only the arms that actually run a local DB get a
  # script; arms whose data lives in files/GCS (duckdb-Parquet built on the spot
  # pool, tiered, gcs-cache) get "" → no startup script (bare Debian is enough,
  # they only ever receive `df`/file ops over SSH). See infra/provision/*.sh.
  #
  # ARM (each VM's arm key) and EXPORT_BUCKET are injected as plain shell lines
  # BEFORE common.sh runs, so common.sh's stage_genohype() pulls
  # gs://<export_bucket>/bin/genohype to /usr/local/bin. common.sh is read with
  # file() (not templatefile) so its literal bash ${VAR} expansions are preserved.
  provision_common = file("${path.module}/provision/common.sh")

  provision_scripts = {
    postgres = join("\n", [
      "#!/usr/bin/env bash",
      "ARM=postgres",
      "EXPORT_BUCKET=${var.export_bucket}",
      local.provision_common,
      file("${path.module}/provision/postgres.sh"),
    ])
    es = join("\n", [
      "#!/usr/bin/env bash",
      "ARM=es",
      "EXPORT_BUCKET=${var.export_bucket}",
      local.provision_common,
      file("${path.module}/provision/elasticsearch.sh"),
    ])
    clickhouse = join("\n", [
      "#!/usr/bin/env bash",
      "ARM=clickhouse",
      "EXPORT_BUCKET=${var.export_bucket}",
      local.provision_common,
      file("${path.module}/provision/clickhouse.sh"),
    ])
  }
}

# ---------------------------------------------------------------------------
# Service account for all Terraform-managed compute (DB VMs, ingest MIG, API).
# The genohype-pool CLI separately uses the SA named in genohype.toml; this SA is
# exported so that config can point at it if desired.
# ---------------------------------------------------------------------------

resource "google_service_account" "bench" {
  account_id   = "gnomad-bench-sa"
  display_name = "gnomAD Bench Service Account"
}

# Read source Hail tables / intermediates that live in gnomadev.
resource "google_project_iam_member" "bench_storage_viewer" {
  project = var.project
  role    = "roles/storage.objectViewer"
  member  = "serviceAccount:${google_service_account.bench.email}"
}

# Pull the API image from Artifact Registry.
resource "google_project_iam_member" "bench_artifact_reader" {
  project = var.project
  role    = "roles/artifactregistry.reader"
  member  = "serviceAccount:${google_service_account.bench.email}"
}

# ---------------------------------------------------------------------------
# Buckets
# ---------------------------------------------------------------------------

# Private: ingest intermediates (Parquet/NDJSON) + genohype pool-ops DB.
resource "google_storage_bucket" "data" {
  name          = var.data_bucket
  project       = var.project
  location      = upper(var.region)
  force_destroy = var.force_destroy_buckets

  uniform_bucket_level_access = true
}

resource "google_storage_bucket_iam_member" "data_admin" {
  bucket = google_storage_bucket.data.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.bench.email}"
}

# Export: Parquet + {gene_id}.json cache blobs served to browser-direct (axis 3).
# CORS exposes the headers DuckDB-WASM needs to assemble HTTP Range chunks
# (Accept-Ranges, Content-Range, Content-Length, Content-Encoding) and caches the
# preflight OPTIONS for a day so it isn't paid per query (DESIGN.md axis 3).
resource "google_storage_bucket" "export" {
  name          = var.export_bucket
  project       = var.project
  location      = upper(var.region)
  force_destroy = var.force_destroy_buckets

  uniform_bucket_level_access = true

  cors {
    origin          = var.export_cors_origins
    method          = ["GET", "HEAD", "OPTIONS"]
    response_header = ["Content-Type", "Accept-Ranges", "Content-Range", "Content-Length", "Content-Encoding"]
    max_age_seconds = 86400
  }
}

resource "google_storage_bucket_iam_member" "export_admin" {
  bucket = google_storage_bucket.export.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.bench.email}"
}

# Optional public read so browser origins can fetch cache blobs / Parquet directly.
resource "google_storage_bucket_iam_member" "export_public" {
  count  = var.export_bucket_public ? 1 : 0
  bucket = google_storage_bucket.export.name
  role   = "roles/storage.objectViewer"
  member = "allUsers"
}

# ---------------------------------------------------------------------------
# Firewalls
# ---------------------------------------------------------------------------

# DB ports reachable INTERNAL-ONLY (subnet + Cloud Run egress range). Never 0.0.0.0/0.
# Postgres 5432, ClickHouse 8123/9000, Elasticsearch 9200/9300.
resource "google_compute_firewall" "db_internal" {
  name      = "gnomad-bench-db-internal"
  network   = google_compute_network.bench.name
  project   = var.project
  direction = "INGRESS"

  allow {
    protocol = "tcp"
    ports    = ["5432", "8123", "9000", "9200", "9300"]
  }

  source_ranges = local.db_internal_source_ranges
  target_tags   = ["gnomad-bench-db"]
}

# SSH only via IAP TCP forwarding (Google's 35.235.240.0/20 range) — no public SSH.
resource "google_compute_firewall" "iap_ssh" {
  name      = "gnomad-bench-iap-ssh"
  network   = google_compute_network.bench.name
  project   = var.project
  direction = "INGRESS"

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["gnomad-bench-db", "gnomad-bench-ingest"]
}

# ---------------------------------------------------------------------------
# On-demand DB benchmark VMs (one per arm; shapes from the selected scale profile).
# Profile is part of the VM name so smoke/subset/full shapes are unambiguous and
# switching profiles cleanly replaces the VMs (local-SSD is re-hydrated per stage).
# ---------------------------------------------------------------------------

resource "google_compute_instance" "db" {
  for_each = local.db_vms

  name         = "gnomad-bench-${var.scale_profile}-db-${each.key}"
  machine_type = each.value.machine_type
  zone         = var.zone
  project      = var.project

  description               = "gnomad-bench ${each.key} DB VM (${var.scale_profile} profile)"
  allow_stopping_for_update = true

  labels = {
    scale = var.scale_profile
    arm   = each.key
  }

  service_account {
    email  = google_service_account.bench.email
    scopes = ["cloud-platform"]
  }

  network_interface {
    network    = google_compute_network.bench.self_link
    subnetwork = google_compute_subnetwork.bench.self_link

    dynamic "access_config" {
      for_each = var.db_vm_public_ip ? [1] : []
      content {} # ephemeral public IP only if explicitly enabled
    }
  }

  boot_disk {
    initialize_params {
      image = "debian-cloud/debian-12"
      size  = each.value.boot_disk_gb
      type  = "pd-balanced"
    }
    auto_delete = true
  }

  # Local-SSD scratch disks (375 GB NVMe each). Ephemeral by design: the cold-cache
  # protocol never stops the VM, so on-demand keeps the loaded data safe. When
  # local_ssd_count is 0 (smoke profile) there are none — DB data lives on the boot disk.
  dynamic "scratch_disk" {
    for_each = toset([for i in range(each.value.local_ssd_count) : tostring(i)])
    content {
      interface = "NVME"
    }
  }

  metadata = {
    enable-oslogin = "TRUE"
  }

  # Per-arm DB software install + genohype-binary staging (idempotent; runs as
  # root on every boot). Arms with no local DB (duckdb/tiered/gcs-cache) get ""
  # → GCE installs no startup script. NOTE: changing this forces VM REPLACEMENT.
  metadata_startup_script = lookup(local.provision_scripts, each.key, "")

  tags = ["gnomad-bench-db"]
}

# ---------------------------------------------------------------------------
# Spot ingest pool: instance template + zonal MIG.
# target_size defaults to 0; the genohype-pool CLI scales it at ingest time.
# ---------------------------------------------------------------------------

resource "google_compute_instance_template" "ingest" {
  name_prefix = "gnomad-bench-ingest-"
  project     = var.project
  region      = var.region

  machine_type = var.ingest_machine_type

  scheduling {
    provisioning_model          = "SPOT"
    preemptible                 = true
    automatic_restart           = false
    instance_termination_action = "STOP"
  }

  disk {
    source_image = "debian-cloud/debian-12"
    auto_delete  = true
    boot         = true
    disk_size_gb = var.ingest_boot_disk_gb
    disk_type    = "pd-balanced"
  }

  network_interface {
    network    = google_compute_network.bench.self_link
    subnetwork = google_compute_subnetwork.bench.self_link
    access_config {} # ephemeral IP for GCS/apt egress (untimed workers, no DB ports open)
  }

  service_account {
    email  = google_service_account.bench.email
    scopes = ["cloud-platform"]
  }

  tags = ["gnomad-bench-ingest"]

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_compute_instance_group_manager" "ingest" {
  name               = "gnomad-bench-ingest-mig"
  project            = var.project
  zone               = var.zone
  base_instance_name = "gnomad-bench-ingest"
  target_size        = var.ingest_worker_count

  version {
    instance_template = google_compute_instance_template.ingest.self_link
  }
}

# ---------------------------------------------------------------------------
# Cloud Run — shared Rust API. Reaches DB VMs over the VPC (private egress).
# ---------------------------------------------------------------------------

resource "google_cloud_run_v2_service" "api" {
  name                = "gnomad-bench-api"
  location            = var.region
  project             = var.project
  deletion_protection = false

  template {
    service_account = google_service_account.bench.email

    scaling {
      min_instance_count = 0
      max_instance_count = var.api_max_instances
    }

    vpc_access {
      network_interfaces {
        network    = google_compute_network.bench.name
        subnetwork = google_compute_subnetwork.bench.name
      }
      egress = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = var.api_image

      ports {
        container_port = var.api_port
      }

      # Backend selection + DB connection are supplied at runtime (Phase 4/5),
      # not baked in here. No secrets in Terraform.
      env {
        name  = "RUST_LOG"
        value = "info"
      }

      # genohype-core caches Hail index files under dirs::cache_dir() (=$XDG_CACHE_HOME
      # or $HOME/.cache). Cloud Run's root FS is read-only except /tmp, so point the
      # cache at /tmp (writable tmpfs) or Hail-GCS index seeks fail with EACCES.
      env {
        name  = "XDG_CACHE_HOME"
        value = "/tmp/cache"
      }

      # Do NOT set a PORT env: Cloud Run reserves it and injects
      # PORT=container_port automatically. The backend reads $PORT (else 3000),
      # so configuring container_port (var.api_port) is sufficient.

      resources {
        limits = {
          cpu    = var.api_cpu
          memory = var.api_memory
        }
      }
    }
  }
}

# The benchmark runner (same-zone) invokes the API as the bench SA.
resource "google_cloud_run_v2_service_iam_member" "api_runner" {
  name     = google_cloud_run_v2_service.api.name
  location = google_cloud_run_v2_service.api.location
  project  = google_cloud_run_v2_service.api.project
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.bench.email}"
}

# Optional public invoker (off by default).
resource "google_cloud_run_v2_service_iam_member" "api_public" {
  count    = var.api_allow_public ? 1 : 0
  name     = google_cloud_run_v2_service.api.name
  location = google_cloud_run_v2_service.api.location
  project  = google_cloud_run_v2_service.api.project
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ---------------------------------------------------------------------------
# Outputs
# ---------------------------------------------------------------------------

output "service_account_email" {
  description = "Service account used by Terraform-managed compute."
  value       = google_service_account.bench.email
}

output "scale_profile" {
  description = "Active DB-VM sizing profile (smoke | subset | full)."
  value       = var.scale_profile
}

output "db_vm_internal_ips" {
  description = "Internal IP of each on-demand DB VM, keyed by arm."
  value       = { for k, vm in google_compute_instance.db : k => vm.network_interface[0].network_ip }
}

output "ingest_mig" {
  description = "Spot ingest MIG (scaled by the genohype-pool CLI)."
  value       = google_compute_instance_group_manager.ingest.name
}

output "api_uri" {
  description = "Cloud Run API URL."
  value       = google_cloud_run_v2_service.api.uri
}

output "data_bucket_url" {
  description = "Private intermediates / pool-ops bucket."
  value       = "gs://${google_storage_bucket.data.name}"
}

output "export_bucket_url" {
  description = "Browser-direct export bucket (Parquet + cache blobs, CORS-enabled)."
  value       = "gs://${google_storage_bucket.export.name}"
}

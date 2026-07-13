# gnomad-bench — Cloud Run API services, one PER ARM.
#
# Previously a single `gnomad-bench-api` service was reconfigured per arm at
# sweep time with `gcloud run services update --args ...` (see the old
# smoke-sweep.sh). That had two problems: (1) every sweep mutated the live
# service out-of-band, so Terraform state drifted (image, args, the gcsfuse
# volume, the startup probe, cpu-throttling and HOME env were ALL live-only and
# absent from TF); (2) it forced serial runs — ~2 min redeploy per arm.
#
# This templates ONE service per arm (var.api_arms), each launched against its
# own config, so the sweep hits every arm in parallel with no redeploy and the
# full working spec is captured in code. Services scale to zero, so idle cost is
# ~$0 regardless of how many arms are templated.
#
# NB: shared-backend arms (postgres-json/postgres-typed/tiered-* share ONE
# postgres VM; gcs-cache-*/hail-gcs share the GCS bucket) must NOT be *timed*
# concurrently or they pollute each other's numbers — that grouping is the
# sweep runner's job (scripts/bench.sh), not Terraform's. Templating all the
# services here is free.

resource "google_cloud_run_v2_service" "api" {
  for_each = var.api_arms

  name                = "gnomad-bench-api-${each.key}"
  location            = var.region
  project             = var.project
  deletion_protection = false

  labels = {
    arm   = each.key
    scale = var.scale_profile
  }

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

    # The bench export bucket (Parquet + {gene_id}.json cache blobs + the arm
    # config tomls) is gcsfuse-mounted at /mnt/cfg. Every config references
    # /mnt/cfg/config/<arm>.toml, and the duckdb / gcs-cache arms read their
    # Parquet / blob dirs from under this mount too. read_only: the API never
    # writes here (cache-build runs on the ingest path, not in the service).
    volumes {
      name = "cfg"
      gcs {
        bucket    = var.export_bucket
        read_only = true
      }
    }

    containers {
      image = var.api_image

      # backend --config /mnt/cfg/config/<cfg>.toml — the ONLY per-arm difference.
      command = ["backend"]
      args    = ["--config", "/mnt/cfg/config/${each.value}.toml"]

      ports {
        container_port = var.api_port
      }

      volume_mounts {
        name       = "cfg"
        mount_path = "/mnt/cfg"
      }

      env {
        name  = "RUST_LOG"
        value = "info"
      }

      # genohype-core caches Hail index files under dirs::cache_dir() (=$XDG_CACHE_HOME
      # or $HOME/.cache). Cloud Run's root FS is read-only except /tmp, so point BOTH
      # at /tmp (writable tmpfs) or Hail-GCS index seeks fail with EACCES.
      env {
        name  = "XDG_CACHE_HOME"
        value = "/tmp/cache"
      }
      env {
        name  = "HOME"
        value = "/tmp"
      }

      # Do NOT set a PORT env: Cloud Run reserves it and injects
      # PORT=container_port automatically. The backend reads $PORT (else 3000),
      # so configuring container_port (var.api_port) is sufficient.

      resources {
        limits = {
          cpu    = var.api_cpu
          memory = var.api_memory
        }
        # CPU always allocated (throttling off): the gcs-cache-mem preload and
        # duckdb/hail scans do real work between requests; throttled CPU would
        # stall the boot preload and distort timings.
        cpu_idle = false
      }

      # gcs-cache-mem binds the port only after loading every blob into RAM, so
      # the default fast TCP probe would kill the revision mid-preload. A single
      # long-period/long-timeout TCP probe tolerates that; harmless for fast arms.
      startup_probe {
        tcp_socket {
          port = var.api_port
        }
        period_seconds    = var.api_startup_probe_seconds
        timeout_seconds   = var.api_startup_probe_seconds
        failure_threshold = 1
      }
    }
  }
}

# The benchmark runner (same-zone) invokes each API service as the bench SA.
resource "google_cloud_run_v2_service_iam_member" "api_runner" {
  for_each = google_cloud_run_v2_service.api

  name     = each.value.name
  location = each.value.location
  project  = each.value.project
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.bench.email}"
}

# Optional public invoker (off by default) — per arm when enabled.
resource "google_cloud_run_v2_service_iam_member" "api_public" {
  for_each = var.api_allow_public ? google_cloud_run_v2_service.api : {}

  name     = each.value.name
  location = each.value.location
  project  = each.value.project
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# FIRST APPLY of this refactor: the previous single `gnomad-bench-api` service is
# DESTROYED and 11 per-arm services are created. A `moved` block can't avoid that
# — Cloud Run's `name` is immutable, so renaming gnomad-bench-api ->
# gnomad-bench-api-<arm> forces replacement either way. There's no downtime cost
# that matters (the runner reads URLs fresh from `terraform output api_uris`, and
# the dashboard reads results/bench.sqlite, not a live URL). The old service's
# out-of-band `:xpos` image + gcs-cache args are reproduced by the gcs-cache-mem
# service here, now fully in code.

output "api_uris" {
  description = "Per-arm Cloud Run API URLs, keyed by arm (benchmark/run.ts arm names)."
  value       = { for k, svc in google_cloud_run_v2_service.api : k => svc.uri }
}

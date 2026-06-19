# gnomad-bench — own networking (Phase 3, Scope A decoupling).
#
# Previously this stack borrowed the shared `gnomad-v4-dev` VPC/subnet (a gnomad-lr
# / gnomadev resource) via data sources. To make the benchmark substrate
# self-contained while staying in the `gnomadev` project, we now manage a
# gnomad-bench-specific VPC, subnet, and Cloud NAT here.
#
# - Custom-mode VPC (no auto subnets) so the only subnet is ours.
# - Subnet has Private Google Access so no-public-IP DB VMs reach GCS / Google APIs
#   (the gnomAD Hail tables + Artifact Registry) without a public address.
# - Cloud NAT covers non-Google egress (apt, etc.) for VMs without an external IP.
#
# Cloud Run uses direct-VPC egress into this subnet, so the DB firewall's
# internal source set is simply this subnet's primary CIDR (see main.tf locals).

resource "google_compute_network" "bench" {
  name                    = var.network_name
  project                 = var.project
  auto_create_subnetworks = false
  description             = "gnomad-bench dedicated VPC (Scope A: own networking)."
}

resource "google_compute_subnetwork" "bench" {
  name                     = var.subnet_name
  project                  = var.project
  region                   = var.region
  network                  = google_compute_network.bench.id
  ip_cidr_range            = var.subnet_cidr
  private_ip_google_access = true
}

# Cloud NAT — egress for apt/etc. from VMs without a public IP (DB VMs default to
# no public IP). Google APIs/GCS go via Private Google Access, not NAT.
resource "google_compute_router" "bench" {
  name    = "${var.network_name}-router"
  project = var.project
  region  = var.region
  network = google_compute_network.bench.id
}

resource "google_compute_router_nat" "bench" {
  name                               = "${var.network_name}-nat"
  project                            = var.project
  region                             = var.region
  router                             = google_compute_router.bench.name
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"

  log_config {
    enable = false
    filter = "ERRORS_ONLY"
  }
}

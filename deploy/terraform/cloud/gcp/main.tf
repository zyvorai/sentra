# Sentra on one Compute Engine VM with nested virtualization. Not run on a real project: see docs/cloud/gcp.md.

locals {
  ssh_user = "sentra-admin"
  cloud_init = templatefile("${path.module}/../shared/cloud-init.yaml.tftpl", {
    bootstrap_gz_b64 = base64gzip(file("${path.module}/../../../../scripts/cloud/bootstrap-node.sh"))
    sentra_ref       = var.sentra_ref
    sentra_repo      = var.sentra_repo
    fluxvm_version   = var.fluxvm_version
    fluxvm_sha256    = var.fluxvm_sha256
    preflight        = var.preflight
    imds_guard       = var.imds_guard ? 1 : 0
  })
  v4_cidrs = [for c in var.allowed_cidrs : c if !strcontains(c, ":")]
  v6_cidrs = [for c in var.allowed_cidrs : c if strcontains(c, ":")]
}

provider "google" {
  project = var.project
  region  = var.region
  zone    = var.zone
}

resource "google_compute_network" "this" {
  name                    = var.name
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "this" {
  name          = var.name
  network       = google_compute_network.this.id
  ip_cidr_range = var.subnet_cidr
  region        = var.region
}

# Inbound: SSH from allowed_cidrs only (the VPC denies everything else inbound by default). The console is loopback-only.
resource "google_compute_firewall" "ssh" {
  count         = length(local.v4_cidrs) > 0 ? 1 : 0
  name          = "${var.name}-ssh"
  network       = google_compute_network.this.name
  direction     = "INGRESS"
  source_ranges = local.v4_cidrs
  target_tags   = [var.name]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

resource "google_compute_firewall" "ssh_v6" {
  count         = length(local.v6_cidrs) > 0 ? 1 : 0
  name          = "${var.name}-ssh-v6"
  network       = google_compute_network.this.name
  direction     = "INGRESS"
  source_ranges = local.v6_cidrs
  target_tags   = [var.name]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

resource "google_compute_router" "this" {
  count   = var.external_ip ? 0 : 1
  name    = var.name
  network = google_compute_network.this.id
  region  = var.region
}

resource "google_compute_router_nat" "this" {
  count                              = var.external_ip ? 0 : 1
  name                               = var.name
  router                             = google_compute_router.this[0].name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"
}

resource "google_compute_instance" "this" {
  name             = var.name
  machine_type     = var.machine_type
  zone             = var.zone
  min_cpu_platform = var.min_cpu_platform
  tags             = [var.name]

  advanced_machine_features {
    enable_nested_virtualization = true
  }

  boot_disk {
    initialize_params {
      image = var.image
      size  = var.disk_gib
      type  = "pd-ssd"
    }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.this.id
    dynamic "access_config" {
      for_each = var.external_ip ? [1] : []
      content {}
    }
  }

  # No service_account block: the VM has no Google identity, so nothing on it (or in a microVM that escapes) holds cloud credentials.

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  metadata = {
    ssh-keys               = "${local.ssh_user}:${var.ssh_public_key}"
    block-project-ssh-keys = "true"
    user-data              = local.cloud_init
  }

  lifecycle {
    ignore_changes = [metadata["ssh-keys"]]
  }
}

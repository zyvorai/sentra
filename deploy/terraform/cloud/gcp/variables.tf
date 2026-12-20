variable "project" {
  description = "GCP project id."
  type        = string
}

variable "region" {
  type = string
}

variable "zone" {
  type = string
}
variable "allowed_cidrs" {
  description = "Networks allowed to reach SSH (tcp/22). Required; no default; /0 is rejected."
  type        = list(string)

  validation {
    condition     = length(var.allowed_cidrs) > 0
    error_message = "allowed_cidrs must list at least one network (for example your office /32)."
  }
  validation {
    condition     = alltrue([for c in var.allowed_cidrs : can(cidrhost(c, 0)) && tonumber(split("/", c)[1]) > 0])
    error_message = "allowed_cidrs entries must be valid CIDRs with a prefix length above 0 (0.0.0.0/0 and ::/0 are refused)."
  }
}

variable "sentra_ref" {
  description = "Git tag or commit of zyvorai/sentra to build. It must contain scripts/sentra-userland.sh."
  type        = string
}

variable "sentra_repo" {
  type    = string
  default = "https://github.com/zyvorai/sentra.git"
}

variable "fluxvm_version" {
  type    = string
  default = "0.4.36"
}

variable "fluxvm_sha256" {
  description = "Expected sha256 of the FluxVM release tarball for this architecture. Empty = use the checksum published beside it."
  type        = string
  default     = ""
}

variable "preflight" {
  description = "KVM preflight mode on the instance: strict stops the install when /dev/kvm is missing."
  type        = string
  default     = "strict"
  validation {
    condition     = contains(["strict", "warn", "skip"], var.preflight)
    error_message = "preflight must be strict, warn or skip."
  }
}

variable "imds_guard" {
  description = "Install the nftables rule that stops microVM guests reaching the cloud metadata endpoints through the host (scripts/cloud/imds-guard.sh)."
  type        = bool
  default     = true
}

variable "ssh_public_key" {
  description = "Public key for the sentra-admin user (a public key is not a secret)."
  type        = string
}

variable "machine_type" {
  description = "Machine type. Default is an Intel N2 type. Google's page (docs.cloud.google.com/compute/docs/instances/nested-virtualization/overview, 2026-12-20) excludes E2, most memory-optimized series, Arm and AMD other than N4D, and requires Intel Haswell or newer."
  type        = string
  default     = "n2-standard-8"
}

variable "min_cpu_platform" {
  type    = string
  default = "Intel Haswell"
}

variable "image" {
  type    = string
  default = "projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64"
}

variable "disk_gib" {
  type    = number
  default = 100
}

variable "external_ip" {
  description = "Give the instance an external IPv4. SSH is still limited to allowed_cidrs. Without it a Cloud NAT is created for outbound access."
  type        = bool
  default     = true
}

variable "subnet_cidr" {
  type    = string
  default = "10.42.0.0/24"
}

variable "name" {
  type    = string
  default = "sentra"
}

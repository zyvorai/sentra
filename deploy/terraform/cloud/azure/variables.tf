variable "location" {
  description = "Azure region."
  type        = string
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
  description = "Public key for the azureuser account (a public key is not a secret). Password login is disabled."
  type        = string
}

variable "vm_size" {
  description = "VM size. Default is Dsv5, whose size-series page lists Nested Virtualization as Supported (learn.microsoft.com/en-us/azure/virtual-machines/sizes/general-purpose/dsv5-series, 2026-12-20). For any other size, read that series' Feature support table first."
  type        = string
  default     = "Standard_D8s_v5"
}

variable "disk_gib" {
  type    = number
  default = 128
}

variable "encryption_at_host" {
  description = "Encryption at host (the subscription must have the EncryptionAtHost feature registered)."
  type        = bool
  default     = false
}

variable "vnet_cidr" {
  type    = string
  default = "10.42.0.0/24"
}

variable "name" {
  type    = string
  default = "sentra"
}

variable "tags" {
  type    = map(string)
  default = {}
}

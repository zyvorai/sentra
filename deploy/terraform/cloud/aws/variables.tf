variable "region" {
  description = "AWS region."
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
  description = "Public key for the ubuntu user (a public key is not a secret)."
  type        = string
}

variable "instance_type" {
  description = "Instance type. Default is a family AWS lists for nested virtualization (docs.aws.amazon.com/AWSEC2/latest/UserGuide/amazon-ec2-nested-virtualization.html, 2026-12-20); a .metal type needs no nesting. Check your region with `aws ec2 describe-instance-types`."
  type        = string
  default     = "m8i.2xlarge"
}

variable "nested_virtualization" {
  description = "Enable nested virtualization (ignored for .metal types, which are not virtualized)."
  type        = bool
  default     = true
}

variable "ami_id" {
  description = "AMI id. Empty = Canonical's Ubuntu 24.04 amd64 AMI from its public SSM parameter."
  type        = string
  default     = ""
}

variable "root_volume_gib" {
  type    = number
  default = 100
}

variable "associate_public_ip" {
  description = "Give the instance a public IPv4 (needed to reach GitHub without a NAT gateway). SSH is still limited to allowed_cidrs."
  type        = bool
  default     = true
}

variable "vpc_cidr" {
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

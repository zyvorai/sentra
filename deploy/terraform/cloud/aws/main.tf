# Sentra on one EC2 instance with KVM (nested virtualization or bare metal).
# Not run on a real AWS account: see docs/cloud/aws.md.

locals {
  is_metal = can(regex("\\.metal", var.instance_type))
  cloud_init = templatefile("${path.module}/../shared/cloud-init.yaml.tftpl", {
    bootstrap_gz_b64 = base64gzip(file("${path.module}/../../../../scripts/cloud/bootstrap-node.sh"))
    sentra_ref       = var.sentra_ref
    sentra_repo      = var.sentra_repo
    fluxvm_version   = var.fluxvm_version
    fluxvm_sha256    = var.fluxvm_sha256
    preflight        = var.preflight
    imds_guard       = var.imds_guard ? 1 : 0
  })
  tags = merge({ Name = var.name, "managed-by" = "opentofu", app = "sentra" }, var.tags)
}

data "aws_ssm_parameter" "ubuntu" {
  count = var.ami_id == "" ? 1 : 0
  name  = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  tags                 = local.tags
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = local.tags
}

resource "aws_subnet" "this" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = var.vpc_cidr
  map_public_ip_on_launch = false
  tags                    = local.tags
}

resource "aws_route_table" "this" {
  vpc_id = aws_vpc.this.id
  route {
    cidr_block = "0.0.0.0/0" # outbound default route to the internet gateway; this is not an inbound rule
    gateway_id = aws_internet_gateway.this.id
  }
  tags = local.tags
}

resource "aws_route_table_association" "this" {
  subnet_id      = aws_subnet.this.id
  route_table_id = aws_route_table.this.id
}

#trivy:ignore:AWS-0104 egress is limited to HTTPS, HTTP, DNS and NTP for package, source and release downloads; the destinations are CDNs and mirrors with no fixed address range
resource "aws_security_group" "this" {
  name_prefix = "${var.name}-"
  description = "Sentra: SSH from allowed_cidrs only; the console is loopback-only on the instance"
  vpc_id      = aws_vpc.this.id
  tags        = local.tags

  # IPv4 only: an IPv6 allowed_cidrs entry would be rejected here, so split by family.
  ingress {
    description = "SSH from allowed_cidrs"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = [for c in var.allowed_cidrs : c if !strcontains(c, ":")]
  }

  dynamic "egress" {
    for_each = { https = [443, "tcp"], http = [80, "tcp"], dns_tcp = [53, "tcp"], dns_udp = [53, "udp"], ntp = [123, "udp"] }
    content {
      description = "package, source and release downloads: ${egress.key}"
      from_port   = egress.value[0]
      to_port     = egress.value[0]
      protocol    = egress.value[1]
      cidr_blocks = ["0.0.0.0/0"]
    }
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_key_pair" "this" {
  key_name_prefix = "${var.name}-"
  public_key      = var.ssh_public_key
  tags            = local.tags
}

resource "aws_instance" "this" {
  ami                         = var.ami_id != "" ? var.ami_id : data.aws_ssm_parameter.ubuntu[0].value
  instance_type               = var.instance_type
  subnet_id                   = aws_subnet.this.id
  vpc_security_group_ids      = [aws_security_group.this.id]
  key_name                    = aws_key_pair.this.key_name
  associate_public_ip_address = var.associate_public_ip
  user_data                   = local.cloud_init
  user_data_replace_on_change = true

  dynamic "cpu_options" {
    for_each = (!local.is_metal && var.nested_virtualization) ? [1] : []
    content {
      nested_virtualization = "enabled"
    }
  }

  # IMDSv2 only, one hop: a process in a container or microVM cannot reach it through the host.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = var.root_volume_gib
    encrypted   = true
  }

  tags = local.tags
}

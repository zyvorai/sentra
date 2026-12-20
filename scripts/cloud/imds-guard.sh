#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
#
# Keep FluxVM microVM guests (and anything else forwarded through this host) away from the cloud's metadata endpoints. The host
# itself keeps using them: the rules sit in the FORWARD hook only, never INPUT or OUTPUT.
#
#   imds-guard.sh print      write the nftables ruleset to stdout (no root, no changes)
#   imds-guard.sh install    load it (root): table `inet sentra_imds`, hook forward, priority -10
#   imds-guard.sh remove     delete that table (root)
#   imds-guard.sh status     show the table if loaded
#
# What it drops, per the providers' documentation (read 2026-12-20, docs/cloud/hardening.md):
#   169.254.169.254        AWS, GCP and Azure metadata (IPv4)
#   fd00:ec2::254          AWS IPv6 metadata endpoint (only if IPv6 IMDS is enabled on the instance)
#   fd20:ce::254           GCP IPv6 metadata endpoint (IPv6-only VMs)
#   168.63.129.16 tcp 80, 32526   Azure WireServer (Azure's page names these two ports for the VM agent)
# It does not touch 168.63.129.16 DNS (53), which a guest may legitimately reach through the host's resolver.
# It is a backstop. The first line of defence is the host not holding credentials at all (no instance role, no service account,
# no managed identity: the modules in deploy/terraform/cloud do that) and IMDSv2 with hop limit 1 on AWS.
set -euo pipefail
TABLE=sentra_imds

ruleset() {
    cat <<RULES
table inet $TABLE {
    chain forward {
        type filter hook forward priority -10; policy accept;
        ip daddr 169.254.169.254 counter drop comment "sentra: cloud metadata (IPv4)"
        ip6 daddr { fd00:ec2::254, fd20:ce::254 } counter drop comment "sentra: cloud metadata (IPv6)"
        ip daddr 168.63.129.16 tcp dport { 80, 32526 } counter drop comment "sentra: Azure WireServer"
    }
}
RULES
}

need_root() { [ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }; }

case "${1:-print}" in
print) ruleset ;;
install)
    need_root; command -v nft >/dev/null 2>&1 || { echo "nft not found (install nftables)" >&2; exit 1; }
    nft delete table inet "$TABLE" 2>/dev/null || true
    ruleset | nft -f -
    echo "loaded table inet $TABLE (not persistent across reboot: add it to /etc/nftables.conf or run this from a unit)" ;;
remove) need_root; nft delete table inet "$TABLE" ;;
status) nft list table inet "$TABLE" ;;
*) echo "usage: $0 print|install|remove|status" >&2; exit 2 ;;
esac

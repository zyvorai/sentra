#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
#
# Installer preflight: tells the operator, before anything is built, whether this machine can run FluxVM microVMs (KVM) and
# what the cloud provider's own documentation says to change if it cannot.
#
#   SENTRA_CLOUD_PREFLIGHT=warn    (default) print the report, never stop the install
#   SENTRA_CLOUD_PREFLIGHT=strict  stop the install (exit 1) when a check fails
#   SENTRA_CLOUD_PREFLIGHT=skip    do nothing
#
# Source it and call `cloud_preflight`, or run it directly. A machine that is not a recognised cloud only gets the KVM,
# disk and time checks and never makes a metadata request.

_PF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/cloud-check.sh
. "$_PF_DIR/../lib/cloud-check.sh"

cloud_preflight() {
    local mode="${SENTRA_CLOUD_PREFLIGHT:-warn}" rc=0
    case "$mode" in
    skip) return 0 ;;
    warn|strict) ;;
    *) echo "SENTRA_CLOUD_PREFLIGHT must be warn, strict or skip (got '$mode')" >&2; return 2 ;;
    esac
    echo "=== Cloud / KVM preflight ==="
    cloud_check || rc=1
    cloud_print
    if [ "$rc" = 1 ]; then
        if [ "$mode" = strict ]; then
            echo "Preflight failed and SENTRA_CLOUD_PREFLIGHT=strict: stopping. See docs/cloud/readiness.md." >&2
            return 1
        fi
        echo "Preflight reported failures; continuing because SENTRA_CLOUD_PREFLIGHT=warn. sentrad installs, but agents cannot run in microVMs without KVM."
    fi
    echo ""
    return 0
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then cloud_preflight "$@"; fi

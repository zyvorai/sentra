#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
#
# Renders charts/sentra with each managed-Kubernetes overlay and checks both DaemonSets (sentrad and FluxVM) are pinned to KVM nodes,
# and that the default values still run on every node. Offline: `helm template` and `helm lint` only; no cluster, no credentials.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"; C="$REPO/charts/sentra"
command -v helm >/dev/null 2>&1 || { echo "skip helm not installed"; exit 0; }
fail=0; ok() { echo "ok   $1"; }; bad() { echo "FAIL $1"; fail=1; }
count() { grep -c -- "$1" <<<"$2" || true; }

def="$(helm template t "$C" 2>&1)"
[ "$(count '^kind: DaemonSet' "$def")" = 2 ] && ok "default renders two DaemonSets" || bad "default DaemonSet count"
[ "$(count 'nodeSelector:' "$def")" = 0 ] && ok "default has no nodeSelector" || bad "default has a nodeSelector"
[ "$(count '^      - operator: Exists' "$def")" = 2 ] && ok "default tolerates every taint (unchanged behaviour)" || bad "default tolerations changed"

for pair in eks:sentra.zyvor.dev/kvm gke:nested-virtualization aks:sentra.zyvor.dev/kvm; do
    o="${pair%%:*}"; key="${pair#*:}"; f="$C/values-$o.yaml"
    helm lint "$C" -f "$f" >/dev/null 2>&1 && ok "$o overlay lints" || bad "$o overlay lint"
    r="$(helm template t "$C" -f "$f" 2>&1)"
    [ "$(count '^      nodeSelector:' "$r")" = 2 ] && ok "$o: both DaemonSets have a nodeSelector" || bad "$o: nodeSelector count"
    [ "$(count "^        $key:" "$r")" = 2 ] && ok "$o: selector key $key on both" || bad "$o: selector key $key"
    [ "$(count '^      - operator: Exists' "$r")" = 0 ] && ok "$o: no tolerate-everything left" || bad "$o: still tolerates everything"
done
exit $fail

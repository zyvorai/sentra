#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
#
# Lab post-deploy verify for Sentra:
#   devops contract + live gate + proven-infra + health/readyz + edge e2e.
#
# Auth for edge e2e (first match wins):
#   SENTRA_TOKEN (legacy: FABRIC_TOKEN)
#   SENTRA_PASSWORD / SENTRAD_ADMIN_PASSWORD
#   /var/lib/sentrad/.admin_password (if readable)
#   lab default Admin@321 (when auth.db was seeded with SENTRA_LAB_DEFAULTS)
#
#   ./scripts/test-lab-verify.sh
#   RUN_CARGO=1 ./scripts/test-lab-verify.sh
#   SENTRA_URL=https://127.0.0.1:9095 FLUXVM_URL=http://127.0.0.1:7788 \
#     ./scripts/test-lab-verify.sh
set -euo pipefail

# Legacy FABRIC_* names are still honoured as fallbacks for SENTRA_*.
[ -n "${SENTRA_LAB_DEFAULTS:-}" ] || [ -z "${FABRIC_LAB_DEFAULTS:-}" ] || SENTRA_LAB_DEFAULTS=$FABRIC_LAB_DEFAULTS
[ -n "${SENTRA_PASSWORD:-}" ] || [ -z "${FABRIC_PASSWORD:-}" ] || SENTRA_PASSWORD=$FABRIC_PASSWORD
[ -n "${SENTRA_TOKEN:-}" ] || [ -z "${FABRIC_TOKEN:-}" ] || SENTRA_TOKEN=$FABRIC_TOKEN
[ -n "${SENTRA_URL:-}" ] || [ -z "${FABRIC_URL:-}" ] || SENTRA_URL=$FABRIC_URL
[ -n "${SENTRA_USER:-}" ] || [ -z "${FABRIC_USER:-}" ] || SENTRA_USER=$FABRIC_USER

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/.."
cd "$ROOT"

# Keep stdin closed so nested tools never consume an outer ssh/heredoc pipe.
exec </dev/null

SENTRA_URL="${SENTRA_URL:-https://127.0.0.1:9095}"
FLUXVM_URL="${FLUXVM_URL:-http://127.0.0.1:7788}"
SENTRA_USER="${SENTRA_USER:-admin}"
export SENTRA_URL FLUXVM_URL SENTRA_USER

resolve_password() {
  if [[ -n "${SENTRA_PASSWORD:-}" ]]; then
    printf '%s' "$SENTRA_PASSWORD"
    return
  fi
  if [[ -n "${SENTRAD_ADMIN_PASSWORD:-}" ]]; then
    printf '%s' "$SENTRAD_ADMIN_PASSWORD"
    return
  fi
  local f="/var/lib/sentrad/.admin_password"
  if [[ -r "$f" ]]; then
    tr -d '\n' <"$f"
    return
  fi
  if [[ -f "$f" ]] && command -v sudo >/dev/null 2>&1; then
    sudo cat "$f" 2>/dev/null | tr -d '\n' && return
  fi
  # Lab default used when SENTRA_LAB_DEFAULTS=1 seeded auth.db (file may be stale).
  printf '%s' 'Admin@321'
}

chmod +x scripts/test-proven-infra.sh scripts/test-edge-dataplane-e2e.sh \
  scripts/test-upgrade-rollback.sh scripts/upgrade-rollback.sh \
  scripts/chaos-qualify.sh scripts/devops-gate.sh scripts/test-devops-gate.sh \
  2>/dev/null || true

echo "########## Sentra: devops contract units ##########"
python3 -m unittest discover -s examples/devops -p 'test_*.py' -v

echo "########## Sentra: devops-gate (offline contract) ##########"
bash scripts/test-devops-gate.sh

echo "########## Sentra: devops-gate (live) ##########"
ZYVOR_ALLOW_OFFLINE=0 bash scripts/devops-gate.sh

echo "########## Sentra: proven-infra ##########"
./scripts/test-proven-infra.sh

echo "########## Sentra: health / readyz ##########"
H=$(curl -sk "$SENTRA_URL/health" || true)
R=$(curl -sk "$SENTRA_URL/readyz" || true)
echo "  health=$H"
echo "  readyz=$(echo "$R" | head -c 160)"
[[ "$H" == "OK" || "$H" == *"ok"* ]] || { echo "sentra /health failed" >&2; exit 1; }
echo "$R" | grep -qiE 'fluxvm|ok|ready' || { echo "sentra /readyz failed" >&2; exit 1; }
echo "  [PASS] sentra health+readyz"

echo "########## Sentra: edge dataplane e2e ##########"
if [[ -z "${SENTRA_TOKEN:-}" ]]; then
  export SENTRA_PASSWORD
  SENTRA_PASSWORD="$(resolve_password)"
fi
# If file password is stale vs auth.db, try lab default on login failure.
set +e
./scripts/test-edge-dataplane-e2e.sh
EC=$?
set -e
if [[ $EC -ne 0 && -z "${SENTRA_TOKEN:-}" ]]; then
  echo "  retry edge e2e with lab default Admin@321"
  SENTRA_PASSWORD='Admin@321' ./scripts/test-edge-dataplane-e2e.sh
fi

if [[ "${SKIP_WIREGUARD_SF:-}" != "1" ]]; then
  echo "########## Sentra: WireGuard + Service Fabric underlay ##########"
  chmod +x scripts/test-wireguard-service-fabric.sh 2>/dev/null || true
  ./scripts/test-wireguard-service-fabric.sh
fi

echo "########## Sentra lab verify: ALL GREEN ##########"

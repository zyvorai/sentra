#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
# CI/CD gate: Sentra /health + /readyz, optional FluxVM /healthz + /readyz.
set -euo pipefail

# Legacy FABRIC_* names are still honoured as fallbacks for SENTRA_*.
[ -n "${SENTRA_URL:-}" ] || [ -z "${FABRIC_URL:-}" ] || SENTRA_URL=$FABRIC_URL

TIMEOUT="${ZYVOR_DEVOPS_TIMEOUT:-3}"
CHECK_FLUXVM="${ZYVOR_CHECK_FLUXVM:-1}"
ALLOW_OFFLINE="${ZYVOR_ALLOW_OFFLINE:-0}"
FLUXVM_URL="${FLUXVM_URL:-http://127.0.0.1:7788}"

probe() {
  local url="$1" code
  # -k: lab/self-signed TLS (Sentra HTTPS) must not fail the gate on cert verify
  # curl still prints http_code (often 000) on connect failure; do not append another 000.
  code="$(curl -sS -k -m "$TIMEOUT" -o /tmp/zyvor-devops-body.$$ -w '%{http_code}' "$url" 2>/dev/null || true)"
  echo "${code:-000}"
}

# Prefer explicit SENTRA_URL; otherwise pick a live lab listener (HTTPS first).
if [[ -z "${SENTRA_URL:-}" ]]; then
  SENTRA_URL=""
  for candidate in https://127.0.0.1:9095 http://127.0.0.1:9095; do
    if [[ "$(probe "$candidate/health")" == "200" ]]; then
      SENTRA_URL="$candidate"
      break
    fi
  done
  SENTRA_URL="${SENTRA_URL:-https://127.0.0.1:9095}"
fi

fail() {
  echo "devops-gate FAIL: $*" >&2
  if [[ "$ALLOW_OFFLINE" == "1" ]]; then
    echo "devops-gate: offline allowed"
    exit 0
  fi
  exit 1
}

echo "devops-gate: SENTRA_URL=$SENTRA_URL FLUXVM_URL=$FLUXVM_URL"

health="$(probe "$SENTRA_URL/health")"
echo "sentra /health $health"
if [[ "$health" != "200" ]]; then
  fail "sentra /health"
fi

ready="$(probe "$SENTRA_URL/readyz")"
echo "sentra /readyz $ready"
if [[ "$ready" != "200" && "$ready" != "503" ]]; then
  fail "sentra /readyz unexpected $ready"
fi
if [[ "$ready" != "200" ]]; then
  fail "sentra not ready (HTTP $ready) — check FluxVM"
fi

if [[ "$CHECK_FLUXVM" == "1" ]]; then
  hz="$(probe "$FLUXVM_URL/healthz")"
  echo "fluxvm /healthz $hz"
  [[ "$hz" == "200" ]] || fail "fluxvm /healthz"
  rz="$(probe "$FLUXVM_URL/readyz")"
  echo "fluxvm /readyz $rz"
  if [[ "$rz" != "200" && "$rz" != "503" ]]; then
    fail "fluxvm /readyz unexpected $rz"
  fi
  [[ "$rz" == "200" ]] || fail "fluxvm not ready"
fi

echo "devops-gate PASS"

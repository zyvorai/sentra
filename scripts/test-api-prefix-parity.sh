#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
# Verify /api/* and /api/v1/* return equivalent JSON for core VM routes.
set -euo pipefail

# Legacy FABRIC_* names are still honoured as fallbacks for SENTRA_*.
[ -n "${SENTRA_PASS:-}" ] || [ -z "${FABRIC_PASS:-}" ] || SENTRA_PASS=$FABRIC_PASS
[ -n "${SENTRA_USER:-}" ] || [ -z "${FABRIC_USER:-}" ] || SENTRA_USER=$FABRIC_USER

HOST="${1:-http://127.0.0.1:9095}"
USER="${SENTRA_USER:-admin}"
PASS="${SENTRA_PASS:-}"

if [[ -z "$PASS" ]]; then
  echo "Set SENTRA_PASS (or pass credentials via env)" >&2
  exit 1
fi

login() {
  curl -sf -X POST "${HOST}/api/auth/login" \
    -H 'Content-Type: application/json' \
    -d "{\"username\":\"${USER}\",\"password\":\"${PASS}\"}" \
    | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])'
}

TOKEN="$(login)"
AUTH=(-H "Authorization: Bearer ${TOKEN}")

fetch() {
  curl -sf "${AUTH[@]}" "${HOST}$1"
}

compare_paths() {
  local legacy="$1"
  local canonical="$2"
  local a b
  a="$(fetch "$legacy")"
  b="$(fetch "$canonical")"
  if [[ "$a" != "$b" ]]; then
    echo "MISMATCH: $legacy vs $canonical" >&2
    exit 1
  fi
  echo "OK $legacy == $canonical"
}

compare_paths "/api/v1/vms" "/api/vms"
compare_paths "/api/v1/capabilities" "/api/capabilities"
compare_paths "/api/v1/events" "/api/events"

echo "API prefix parity passed"

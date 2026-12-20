#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
#
# scripts/cloud/imds-guard.sh: the printed ruleset drops the documented metadata addresses in the forward hook only, and, when nft
# and root are available, the kernel's own syntax check (`nft -c`) accepts it. A live traffic test needs network namespaces and
# root and is not part of this script.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; G="$HERE/../../scripts/cloud/imds-guard.sh"
fail=0; ok() { echo "ok   $1"; }; bad() { echo "FAIL $1"; fail=1; }
r="$(bash "$G" print)"
for needle in "hook forward" "169.254.169.254" "fd00:ec2::254" "fd20:ce::254" "168.63.129.16" "32526"; do
    case "$r" in *"$needle"*) ok "ruleset mentions $needle" ;; *) bad "ruleset lacks $needle" ;; esac
done
case "$r" in *"hook input"*|*"hook output"*) bad "ruleset touches the host's own input/output" ;; *) ok "forward hook only" ;; esac
case "$r" in *"dport 53"*|*"dport { 53"*) bad "ruleset drops DNS" ;; *) ok "DNS to 168.63.129.16 untouched" ;; esac
[ "$(printf '%s\n' "$r" | grep -c ' drop ')" = 3 ] && ok "three drop rules" || bad "drop rule count"
bash "$G" bogus >/dev/null 2>&1; [ "$?" = 2 ] && ok "unknown command exits 2" || bad "unknown command"
if command -v nft >/dev/null 2>&1 && [ "$(id -u)" = 0 ]; then
    printf '%s\n' "$r" | nft -c -f - >/dev/null 2>&1 && ok "nft -c accepts the ruleset" || bad "nft -c rejected the ruleset"
else
    echo "skip nft -c (needs nft and root)"
fi
exit $fail

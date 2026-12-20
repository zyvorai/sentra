#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
#
# Offline checks of the cloud provisioning: the bootstrap script's dry run and argument checks, and (when OpenTofu or Terraform is
# installed) fmt, init -backend=false, validate and the allowed_cidrs rules of each module. It creates NO cloud resources and
# needs no credentials; `init` downloads providers, which needs the network.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
BOOT="$REPO/scripts/cloud/bootstrap-node.sh"; TF_DIR="$REPO/deploy/terraform/cloud"
fail=0; ok() { echo "ok   $1"; }; bad() { echo "FAIL $1"; fail=1; }

# --- bootstrap-node.sh -------------------------------------------------------------------------------------------------
out="$(BOOTSTRAP_DRY_RUN=1 SENTRA_REF=v0.7.0 bash "$BOOT" 2>&1)"; rc=$?
[ "$rc" = 0 ] && ok "dry run succeeds" || bad "dry run exit $rc"
for needle in "git clone" "preflight.sh" "sha256" "share/install.sh" "sentra-userland.sh install" "sentra-userland.service" "imds-guard.sh"; do
    case "$out" in *"$needle"*) ok "dry run mentions $needle" ;; *) bad "dry run lacks $needle" ;; esac
done
BOOTSTRAP_DRY_RUN=1 bash "$BOOT" >/dev/null 2>&1 && bad "missing SENTRA_REF accepted" || ok "missing SENTRA_REF refused"
BOOTSTRAP_DRY_RUN=1 SENTRA_REF='main; rm -rf /' bash "$BOOT" >/dev/null 2>&1 && bad "hostile SENTRA_REF accepted" || ok "hostile SENTRA_REF refused"
BOOTSTRAP_DRY_RUN=1 SENTRA_REF=v1 FLUXVM_VERSION='0.4.36; id' bash "$BOOT" >/dev/null 2>&1 && bad "hostile FLUXVM_VERSION accepted" || ok "hostile FLUXVM_VERSION refused"
# the script must neither read nor write secrets
if grep -nE 'admin_password|JWT|jwt_secret|runtime_token|ANTHROPIC_API_KEY' "$BOOT" | grep -vE '^[0-9]+:\s*#|echo|log |cat ~|secrets/admin_password' >/dev/null; then bad "bootstrap handles secrets"; else ok "bootstrap handles no secrets"; fi

# --- Terraform / OpenTofu ----------------------------------------------------------------------------------------------
TF="$(command -v tofu || command -v terraform || true)"
if [ -z "$TF" ]; then echo "skip tofu/terraform not installed"; exit $fail; fi
"$TF" fmt -recursive -check "$TF_DIR" >/dev/null 2>&1 && ok "fmt clean" || bad "fmt: run $TF fmt -recursive deploy/terraform/cloud"
for m in aws gcp azure; do
    d="$TF_DIR/$m"
    ( cd "$d" && "$TF" init -backend=false -input=false -no-color >/dev/null 2>&1 && "$TF" validate -no-color >/dev/null 2>&1 ) && ok "$m validates" || bad "$m init/validate failed"
    # allowed_cidrs: required, no /0
    base=(-no-color); common=(-var "sentra_ref=v1" -var "ssh_public_key=ssh-ed25519 AAAA")
    case "$m" in aws) common+=(-var region=us-east-1) ;; gcp) common+=(-var project=p -var region=r -var zone=z) ;; azure) common+=(-var location=westeurope) ;; esac
    for bad_val in '["0.0.0.0/0"]' '["::/0"]' '[]'; do
        o="$(cd "$d" && echo 'var.allowed_cidrs' | "$TF" console "${base[@]}" "${common[@]}" -var "allowed_cidrs=$bad_val" 2>&1)"
        case "$o" in *"Invalid value for variable"*) ok "$m refuses allowed_cidrs=$bad_val" ;; *) bad "$m accepted allowed_cidrs=$bad_val" ;; esac
    done
    o="$(cd "$d" && echo 'var.allowed_cidrs' | "$TF" console "${base[@]}" "${common[@]}" -var 'allowed_cidrs=["203.0.113.5/32"]' 2>&1)"
    case "$o" in *"203.0.113.5/32"*) ok "$m accepts a /32" ;; *) bad "$m rejected a /32: $o" ;; esac
    awk '/^variable "allowed_cidrs"/{f=1} f&&/^}/{exit} f&&/^[[:space:]]*default[[:space:]]*=/{found=1} END{exit found?1:0}' "$d/variables.tf" && ok "$m has no default for allowed_cidrs" || bad "$m allowed_cidrs has a default"
    # no secret-looking input variables
    grep -nE '^variable "[a-z_]*(password|secret|token|api_key)[a-z_]*"' "$d/variables.tf" >/dev/null && bad "$m declares a secret variable" || ok "$m declares no secret variables"
    rm -rf "$d/.terraform"
done
exit $fail

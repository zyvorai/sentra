#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
#
# Install Sentra on ONE fresh cloud Linux instance, by the repo's own route (docs/agents/operator/install.md): build from source as an
# ordinary user, FluxVM from its published release, `scripts/sentra-userland.sh install|start`. The Terraform modules under
# deploy/terraform/cloud embed this file in cloud-init; you can also run it by hand over SSH:
#
#   sudo SENTRA_REF=<tag-or-commit> ./bootstrap-node.sh
#
# Environment (all optional except SENTRA_REF):
#   SENTRA_REF           git tag or commit of zyvorai/sentra to build (REQUIRED; nothing is installed from a moving branch)
#   SENTRA_REPO          default https://github.com/zyvorai/sentra.git
#   FLUXVM_VERSION       default 0.4.36 (https://github.com/zyvorai/fluxvm/releases)
#   FLUXVM_SHA256        expected sha256 of fluxvm-<ver>-linux-<arch>.tar.gz. Without it the .sha256 published next to the
#                        tarball is used, which protects against a corrupt download but not against a swapped release
#   SENTRA_RUN_USER      unprivileged user that owns the install (default sentra)
#   SENTRA_CLOUD_PREFLIGHT  strict (default here: stop when /dev/kvm is missing) | warn | skip
#   SENTRA_IMDS_GUARD    1 (default) installs scripts/cloud/imds-guard.sh as a boot-time unit: guests cannot reach the cloud metadata
#                        endpoints through this host. 0 skips it.
#   BOOTSTRAP_DRY_RUN=1  print the steps and change nothing
#
# Secrets: none are read or written by this script. sentra-userland.sh generates the runtime token, JWT secret and admin password
# on this machine (mode 600, under ~sentra/sentra-run/secrets) and never prints them. Both services listen on loopback only:
# reach the console with `ssh -L 9195:127.0.0.1:9195 <host>`.
set -euo pipefail

SENTRA_REF="${SENTRA_REF:-}"
SENTRA_REPO="${SENTRA_REPO:-https://github.com/zyvorai/sentra.git}"
FLUXVM_VERSION="${FLUXVM_VERSION:-0.4.36}"
FLUXVM_SHA256="${FLUXVM_SHA256:-}"
RUN_USER="${SENTRA_RUN_USER:-sentra}"
PREFLIGHT="${SENTRA_CLOUD_PREFLIGHT:-strict}"
DRY="${BOOTSTRAP_DRY_RUN:-0}"
IMDS_GUARD="${SENTRA_IMDS_GUARD:-1}"
SRC=/opt/sentra-src

log() { printf '[bootstrap] %s\n' "$*"; }
die() { printf '[bootstrap] ERROR: %s\n' "$*" >&2; exit 1; }
run() { if [ "$DRY" = 1 ]; then printf '  would run: %s\n' "$*"; else "$@"; fi; }
as_user() { if [ "$DRY" = 1 ]; then printf '  would run as %s: %s\n' "$RUN_USER" "$*"; else sudo -H -u "$RUN_USER" bash -lc "$*"; fi; }

[ -n "$SENTRA_REF" ] || die "SENTRA_REF is required (a release tag or commit that contains scripts/sentra-userland.sh)"
[[ "$SENTRA_REF" =~ ^[A-Za-z0-9._/-]+$ ]] || die "SENTRA_REF has unexpected characters"
[[ "$FLUXVM_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "FLUXVM_VERSION must look like 0.4.36"
[[ "$RUN_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "SENTRA_RUN_USER is not a valid user name"
if [ "$DRY" != 1 ]; then [ "$(id -u)" = 0 ] || die "run as root"; fi

case "$(uname -m)" in
    x86_64|amd64) FLUXVM_ARCH=x86_64 ;;
    aarch64|arm64) FLUXVM_ARCH=aarch64 ;;
    *) die "unsupported architecture $(uname -m)" ;;
esac

# ---- 1. packages ----------------------------------------------------------------------------------------------------
log "1/7 system packages"
if command -v apt-get >/dev/null 2>&1; then
    run env DEBIAN_FRONTEND=noninteractive apt-get update -y
    run env DEBIAN_FRONTEND=noninteractive apt-get install -y git curl ca-certificates openssl jq build-essential pkg-config \
        libssl-dev libpam0g-dev libclang-dev sudo
elif command -v dnf >/dev/null 2>&1; then
    run dnf install -y git curl ca-certificates openssl jq gcc gcc-c++ make pkgconf-pkg-config openssl-devel pam-devel clang-devel sudo
elif [ "$DRY" = 1 ]; then
    echo "  would run: install git curl openssl jq a C toolchain, pkg-config, OpenSSL/PAM/libclang headers (no apt-get or dnf here)"
else
    die "needs apt-get or dnf"
fi

# ---- 2. source at the pinned ref, then the KVM preflight ------------------------------------------------------------
log "2/7 source at $SENTRA_REF"
if [ "$DRY" = 1 ]; then
    echo "  would run: git clone $SENTRA_REPO $SRC && git -C $SRC checkout --detach $SENTRA_REF"
else
    [ -d "$SRC/.git" ] || git clone --quiet "$SENTRA_REPO" "$SRC"
    git -C "$SRC" fetch --quiet --tags origin
    git -C "$SRC" checkout --quiet --detach "$SENTRA_REF"
fi
log "    KVM preflight ($PREFLIGHT)"
if [ "$DRY" = 1 ]; then
    echo "  would run: SENTRA_CLOUD_PREFLIGHT=$PREFLIGHT $SRC/scripts/cloud/preflight.sh"
elif [ -f "$SRC/scripts/cloud/preflight.sh" ]; then
    SENTRA_CLOUD_PREFLIGHT="$PREFLIGHT" bash "$SRC/scripts/cloud/preflight.sh" || die "no usable KVM; see docs/cloud/readiness.md"
else
    [ -e /dev/kvm ] || die "/dev/kvm missing (this ref has no scripts/cloud/preflight.sh); see docs/cloud/readiness.md"
fi

# ---- 3. FluxVM from its release, checksum verified ------------------------------------------------------------------
log "3/7 FluxVM $FLUXVM_VERSION"
TAR="fluxvm-${FLUXVM_VERSION}-linux-${FLUXVM_ARCH}.tar.gz"
BASE="https://github.com/zyvorai/fluxvm/releases/download/v${FLUXVM_VERSION}"
if [ "$DRY" = 1 ]; then
    echo "  would run: curl $BASE/$TAR ; verify sha256 ${FLUXVM_SHA256:-<from $TAR.sha256>} ; share/install.sh --version $FLUXVM_VERSION --prefix /usr/local --service --yes --no-image --no-selftest"
else
    W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
    curl -fsSL --retry 3 -o "$W/$TAR" "$BASE/$TAR"
    want="$FLUXVM_SHA256"
    if [ -z "$want" ]; then
        curl -fsSL --retry 3 -o "$W/$TAR.sha256" "$BASE/$TAR.sha256"
        want="$(awk '{print $1}' "$W/$TAR.sha256")"
        log "    no FLUXVM_SHA256 pin: using the checksum published beside the tarball"
    fi
    got="$(sha256sum "$W/$TAR" | awk '{print $1}')"
    [ "$want" = "$got" ] || die "FluxVM tarball checksum mismatch (want $want, got $got)"
    tar -xzf "$W/$TAR" -C "$W"
    bash "$W/fluxvm-${FLUXVM_VERSION}-linux-${FLUXVM_ARCH}/share/install.sh" --version "$FLUXVM_VERSION" --prefix /usr/local \
        --service --yes --no-image --no-selftest
fi

# ---- 4. run user and toolchains -------------------------------------------------------------------------------------
log "4/7 user $RUN_USER, Rust and Node.js 22"
if [ "$DRY" = 1 ] || ! id "$RUN_USER" >/dev/null 2>&1; then run useradd --create-home --shell /bin/bash "$RUN_USER"; fi
run usermod -aG kvm "$RUN_USER" 2>/dev/null || true
if [ "$DRY" = 1 ]; then
    echo "  would run: rustup (stable) as $RUN_USER; NodeSource setup_22.x if node < 22"
else
    command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || {
        if command -v apt-get >/dev/null 2>&1; then
            curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs
        else
            curl -fsSL https://rpm.nodesource.com/setup_22.x | bash - && dnf install -y nodejs
        fi; }
    as_user 'command -v cargo >/dev/null 2>&1 || (curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal)'
fi
run chown -R "$RUN_USER:$RUN_USER" "$SRC"

# ---- 5. build -------------------------------------------------------------------------------------------------------
log "5/7 build (about six minutes on 12 cores; longer on a small instance)"
as_user ". \$HOME/.cargo/env && cd $SRC && (cd agent-runtime && cargo build --release --locked --bin sentra-agent-runtime) && (cd backend && cargo build --release --bin sentrad --bin sentractl) && (cd web && npm ci && npm run build)"
as_user "mkdir -p \$HOME/sentra-bins && cp $SRC/agent-runtime/target/release/sentra-agent-runtime $SRC/backend/target/release/sentrad $SRC/backend/target/release/sentractl \$HOME/sentra-bins/"

# ---- 6. install with the repo's userland script ---------------------------------------------------------------------
log "6/7 sentra-userland.sh install (secrets are generated on this machine)"
as_user "cd $SRC && SENTRA_FLUXVM_URL=http://127.0.0.1:7788 ./scripts/sentra-userland.sh install \$HOME/sentra-bins web/dist"

# ---- 7. keep it running across reboots ------------------------------------------------------------------------------
log "7/7 systemd unit sentra-userland.service"
UNIT=/etc/systemd/system/sentra-userland.service
if [ "$DRY" = 1 ]; then
    echo "  would write $UNIT (oneshot: sentra-userland.sh start/stop as $RUN_USER) and enable --now it"
else
    cat >"$UNIT" <<UNIT
[Unit]
Description=Sentra (sentrad + agent runtime), userland install
After=network-online.target fluxvm.service
Wants=network-online.target fluxvm.service

[Service]
Type=oneshot
RemainAfterExit=yes
User=$RUN_USER
WorkingDirectory=$SRC
ExecStart=$SRC/scripts/sentra-userland.sh start
ExecStop=$SRC/scripts/sentra-userland.sh stop

[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload
    systemctl enable --now fluxvm.service || true
    systemctl enable --now sentra-userland.service
fi
if [ "$IMDS_GUARD" = 1 ]; then
    log "    metadata guard for guests (imds-guard.sh)"
    if [ "$DRY" = 1 ]; then
        echo "  would write /etc/systemd/system/sentra-imds-guard.service (runs $SRC/scripts/cloud/imds-guard.sh install at boot) and enable --now it"
    else
        command -v nft >/dev/null 2>&1 || { command -v apt-get >/dev/null 2>&1 && apt-get install -y nftables || dnf install -y nftables; }
        cat >/etc/systemd/system/sentra-imds-guard.service <<GUARD
[Unit]
Description=Block forwarded traffic to cloud metadata endpoints (Sentra)
After=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$SRC/scripts/cloud/imds-guard.sh install
ExecStop=$SRC/scripts/cloud/imds-guard.sh remove

[Install]
WantedBy=multi-user.target
GUARD
        systemctl daemon-reload
        if [ -x "$SRC/scripts/cloud/imds-guard.sh" ]; then systemctl enable --now sentra-imds-guard.service || log "    imds guard did not start; see docs/cloud/hardening.md"; else log "    this ref has no scripts/cloud/imds-guard.sh; skipped"; rm -f /etc/systemd/system/sentra-imds-guard.service; fi
    fi
fi
log "done. Console: ssh -L 9195:127.0.0.1:9195 <host>, then https://127.0.0.1:9195 ; admin password: sudo cat ~$RUN_USER/sentra-run/secrets/admin_password"
log "next: build a FluxVM template with Node.js (docs/tutorials/11-agent-runtime-quickstart.md step 1), then run scripts/cloud/qualify.sh"

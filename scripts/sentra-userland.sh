#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

# Run Sentra (sentrad + agent-runtime + the web console) as an ordinary user, with no root and no
# system service. Everything lives under $SENTRA_HOME (default ~/sentra-run), so removing that
# directory removes the deployment. Both services listen on loopback only: reach the console with
#   ssh -L 9195:127.0.0.1:9195 <host>      then open https://127.0.0.1:9195 (self-signed certificate)
#
#   sentra-userland.sh install <bin-dir> <web-dist-dir>   copy binaries and console, make secrets and config
#   sentra-userland.sh start | stop | restart | status
#
# Secrets are generated on first install into $SENTRA_HOME/secrets (mode 600) and never printed.
# The admin password is read once by sentrad on its first start: `cat $SENTRA_HOME/secrets/admin_password`.
# By default both services point FluxVM at a dead address (127.0.0.1:1) so a test deployment cannot act on a FluxVM
# that runs on the same host. To attach one, give install these (all optional):
#   SENTRA_FLUXVM_URL=http://127.0.0.1:7788   sets fluxvm_url in fabricd.toml and ZYVOR_AGENT_FLUXVM_URL in secrets/runtime.env
#   SENTRA_FLUXVM_TOKEN_FILE=/path/to/token   copied to secrets/fluxvm_token (600), passed as ZYVOR_AGENT_FLUXVM_TOKEN
# Settings read by `start` (all optional, defaults keep everything on loopback):
#   SENTRA_EGRESS_HOST=127.0.0.1              address of the egress broker. A sandbox can only reach it on an address its
#                                             network can route to (for example the bridge address, 10.42.0.1); on loopback
#                                             a session starts but its model and brokered calls fail.
#   SENTRA_EGRESS_ADVERTISE_HOST=<address>    address the guest is told to use for the broker (ZYVOR_AGENT_EGRESS_ADVERTISE_HOST)
#   SENTRA_PROXY_LISTEN=127.0.0.1:18083       the runtime's forward proxy (ZYVOR_AGENT_PROXY_LISTEN, default 0.0.0.0:18083;
#                                             set it, or `off`, when another runtime on this host already holds that port)
# Hibernate needs ZYVOR_AGENT_SNAPSHOT_DIR (set it in secrets/runtime.env) to be a root-owned directory outside /home that FluxVM can
# write, e.g. /var/lib/fluxvm/agent-snapshots; the default $SENTRA_HOME/snap works only for a FluxVM that can write under /home.
set -euo pipefail
H="${SENTRA_HOME:-$HOME/sentra-run}"
SENTRAD_PORT="${SENTRA_PORT:-9195}"
RUNTIME_PORT="${SENTRA_RUNTIME_PORT:-9096}"
EGRESS_PORT="${SENTRA_EGRESS_PORT:-18082}"
EGRESS_HOST="${SENTRA_EGRESS_HOST:-127.0.0.1}"

secret() { # file, generator command...
  local f="$H/secrets/$1"; shift
  [[ -s "$f" ]] || { (umask 077; "$@" > "$f"); }
  chmod 600 "$f"
}

install_cmd() {
  local bins="${1:?bin dir}" web="${2:?web dist dir}"
  mkdir -p "$H"/{bin,backend,web,data/tls,state,snap,secrets,logs,run}
  chmod 700 "$H/secrets"
  install -m 755 "$bins/sentrad" "$bins/sentra-agent-runtime" "$H/bin/"
  rm -rf "$H/web/dist.new"; cp -R "$web" "$H/web/dist.new"
  rm -rf "$H/web/dist"; mv "$H/web/dist.new" "$H/web/dist"
  secret runtime_token openssl rand -hex 32
  secret jwt_secret openssl rand -base64 32
  secret admin_password openssl rand -base64 18
  [[ -f "$H/secrets/runtime.env" ]] || { (umask 077; : > "$H/secrets/runtime.env"); }
  # An upgrade re-runs install: keep the FluxVM address a previous install set in runtime.env unless a new one is given.
  local kept_url=""
  [[ -f "$H/secrets/runtime.env" ]] && kept_url="$(sed -n 's/^ZYVOR_AGENT_FLUXVM_URL=//p' "$H/secrets/runtime.env" | tail -1)"
  local fluxvm_url="${SENTRA_FLUXVM_URL:-${kept_url:-http://127.0.0.1:1}}"
  if [[ -n "${SENTRA_FLUXVM_URL:-}" ]]; then
    sed -i '/^ZYVOR_AGENT_FLUXVM_URL=/d' "$H/secrets/runtime.env"
    echo "ZYVOR_AGENT_FLUXVM_URL=$SENTRA_FLUXVM_URL" >> "$H/secrets/runtime.env"
  fi
  if [[ -n "${SENTRA_FLUXVM_TOKEN_FILE:-}" ]]; then
    (umask 077; cp "$SENTRA_FLUXVM_TOKEN_FILE" "$H/secrets/fluxvm_token"); chmod 600 "$H/secrets/fluxvm_token"
  fi
  cat > "$H/fabricd.toml" <<TOML
[daemon]
listen = "127.0.0.1:$SENTRAD_PORT"
public_url = "https://127.0.0.1:$SENTRAD_PORT"
cors_origins = ["https://127.0.0.1:$SENTRAD_PORT"]

[tls]
enabled = true
cert_path = "$H/data/tls/server.crt"
key_path = "$H/data/tls/server.key"

[storage]
path = "$H/data"
image_path = "$H/data/images"

[backup]
backup_dir = "$H/data/backups"

[network]
bridge = "br0"

[driver]
# Dead address unless SENTRA_FLUXVM_URL was given at install: a test deployment must not drive a FluxVM on this host.
fluxvm_url = "$fluxvm_url"

[agent_runtime]
base_url = "http://127.0.0.1:$RUNTIME_PORT"

[auth]
enabled = true
db_path = "$H/data/auth.db"
TOML
  echo "installed under $H"
}

running() { [[ -f "$H/run/$1.pid" ]] && kill -0 "$(cat "$H/run/$1.pid")" 2>/dev/null; }

start_cmd() {
  if ! running runtime; then
    ( set -a
      [[ -s "$H/secrets/runtime.env" ]] && . "$H/secrets/runtime.env"
      ZYVOR_AGENT_API_TOKEN="$(cat "$H/secrets/runtime_token")"
      ZYVOR_AGENT_LISTEN="127.0.0.1:$RUNTIME_PORT" ZYVOR_AGENT_EGRESS_LISTEN="$EGRESS_HOST:$EGRESS_PORT"
      ZYVOR_AGENT_STATE_DIR="$H/state" ZYVOR_AGENT_SNAPSHOT_DIR="${ZYVOR_AGENT_SNAPSHOT_DIR:-$H/snap}"
      ZYVOR_AGENT_FLUXVM_URL="${ZYVOR_AGENT_FLUXVM_URL:-http://127.0.0.1:1}"
      [[ -n "${SENTRA_EGRESS_ADVERTISE_HOST:-}" ]] && ZYVOR_AGENT_EGRESS_ADVERTISE_HOST="$SENTRA_EGRESS_ADVERTISE_HOST"
      [[ -n "${SENTRA_PROXY_LISTEN:-}" ]] && ZYVOR_AGENT_PROXY_LISTEN="$SENTRA_PROXY_LISTEN"
      [[ -s "$H/secrets/fluxvm_token" ]] && ZYVOR_AGENT_FLUXVM_TOKEN="$(cat "$H/secrets/fluxvm_token")"
      set +a
      cd "$H"; setsid nohup "$H/bin/sentra-agent-runtime" >> "$H/logs/runtime.log" 2>&1 &
      echo $! > "$H/run/runtime.pid" )
  fi
  if ! running fabricd; then
    ( export SENTRAD_CONFIG="$H/fabricd.toml"
      SENTRAD_JWT_SECRET="$(cat "$H/secrets/jwt_secret")"
      SENTRAD_ADMIN_PASSWORD="$(cat "$H/secrets/admin_password")"
      SENTRAD_AGENT_RUNTIME_TOKEN="$(cat "$H/secrets/runtime_token")"
      SENTRAD_LOG_LEVEL=info
      export SENTRAD_JWT_SECRET SENTRAD_ADMIN_PASSWORD SENTRAD_AGENT_RUNTIME_TOKEN
      cd "$H/backend"; setsid nohup "$H/bin/sentrad" >> "$H/logs/fabricd.log" 2>&1 &
      echo $! > "$H/run/fabricd.pid" )
  fi
  sleep 3; status_cmd
  local s bad=0
  for s in runtime fabricd; do
    running $s || { echo "$s did not stay up: see $H/logs/$( [[ $s == runtime ]] && echo runtime || echo fabricd ).log" >&2; bad=1; }
  done
  return $bad
}

stop_cmd() {
  for s in fabricd runtime; do
    if running $s; then kill "$(cat "$H/run/$s.pid")" 2>/dev/null || true; fi
    rm -f "$H/run/$s.pid"
  done
  echo stopped
}

status_cmd() {
  for s in runtime fabricd; do
    if running $s; then echo "$s: running (pid $(cat "$H/run/$s.pid"))"; else echo "$s: stopped"; fi
  done
  curl -sk -o /dev/null -w "console https://127.0.0.1:$SENTRAD_PORT -> %{http_code}\n" "https://127.0.0.1:$SENTRAD_PORT/" || true
}

case "${1:-}" in
  install) shift; install_cmd "$@" ;;
  start) start_cmd ;;
  stop) stop_cmd ;;
  restart) stop_cmd; start_cmd ;;
  status) status_cmd ;;
  *) sed -n 5,16p "$0"; exit 2 ;;
esac

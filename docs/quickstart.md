---
title: "Quick start for developers"
sidebar_position: 2
---

<!-- GENERATED FILE. Do not edit. Source: QUICKSTART.md. Run `python3 scripts/docs/sync_entry_docs.py` to regenerate. -->
# Sentra — Quick Start Guide

## Prerequisites

- Rust via `rustup`: minimum 1.95 to build by hand (no manifest pins a version; 1.95 is the highest `rust-version` of a locked dependency, `kube` 5.3.0). `setup.sh` requires 1.100 and the Dockerfiles build with 1.100; CI uses stable
- Node.js 22 or later and npm (CI builds the web UI with Node 24)
- On Linux: `make`, a C/C++ compiler, `pkg-config`, libclang, and the OpenSSL and PAM development headers (`setup.sh` installs these)
- [FluxVM](https://github.com/zyvorai/fluxvm) running (`fluxvm serve`, or the `fluxvm.service` unit) for actual VM management — optional for building/running the daemon itself, but needed to create/manage VMs

## Build Everything

```bash
# Clone the repository
git clone https://github.com/zyvorai/sentra.git
cd sentra

# Build backend (Rust)
cd backend
cargo build --release
cd ..

# Build web UI (React)
cd web
npm install
npm run build
cd ..
```

## Run in Development Mode

### Terminal 1: Backend

```bash
cd backend
cargo run --bin sentrad
```

### Terminal 2: Web UI (marketing at `/`, console at `/app`)

```bash
cd web && npm install && npm run dev
# → http://127.0.0.1:5173 (proxies /api → :9095)
# Access marketing at / and console at /app after sign-in
```

On macOS the daemon does not build; use the mock API instead:

```bash
python3 scripts/mock-api-preview.py   # :9095
cd web && npm run dev -- --host 127.0.0.1 --port 3000
# Sign in at /sign-in — admin / any password
```

## Try the CLI

```bash
# List VMs
./backend/target/release/sentractl list
./backend/target/release/sentractl list -o json      # JSON output
./backend/target/release/sentractl list -o yaml      # YAML output

# Create a VM
./backend/target/release/sentractl create myvm \
  --image=/path/to/image.qcow2 \
  --cpus=2 \
  --memory=2048

# Start a VM
./backend/target/release/sentractl start myvm

# Apply config from YAML file
./backend/target/release/sentractl apply -f vm.yaml

# Network security
./backend/target/release/sentractl policy list
./backend/target/release/sentractl firewall list
./backend/target/release/sentractl vpn tunnels

# Ceph storage
./backend/target/release/sentractl ceph create my-pool --monitors=10.0.0.1 --pool=rbd
./backend/target/release/sentractl ceph health my-pool

# Open web UI at https://localhost:9095 (console: /app; self-signed certificate)
```

## Install System-Wide

```bash
# Run install script
./scripts/install.sh

# Enable and start daemon
sudo systemctl enable --now sentrad

# Use CLI
sentractl list
```

## Remote bare-metal deploy

```bash
./scripts/deploy remote sus@HOST
./scripts/deploy remote sus@HOST --quick
# UI: https://HOST:9095/   password: sudo cat /var/lib/sentrad/.admin_password
```

## Run on Kubernetes

Privileged `hostNetwork` DaemonSets (sentrad + FluxVM). Full guide: [docs/KUBERNETES.md](KUBERNETES.md).

```bash
# Lab k3s — build + import + apply on the remote node
./scripts/deploy k8s sus@HOST
# UI: http://HOST:30095/

# Local cluster (images already loaded)
make k8s-deploy

# Helm (the JWT secret is generated on first install and kept on upgrades)
helm upgrade --install sentra ./charts/sentra \
  --namespace sentra --create-namespace \
  --set security.adminPassword='...'
```

Docker / Podman eval: [docs/DOCKER.md](DOCKER.md) (`make docker-up`).

## Access Web UI

Once Sentra is running, access (self-signed certificate by default; plain HTTP with the Docker config):

```
https://localhost:9095
```

## Authentication

When auth is enabled (default), Sentra creates an `admin` user on first startup:

```bash
# Read the auto-generated admin password
sudo cat /var/lib/sentrad/.admin_password

# Login to get a JWT token
TOKEN=$(curl -sk -X POST https://localhost:9095/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username": "admin", "password": "<password-from-file>"}' | jq -r .token)

# Use the token for API calls
curl -k -H "Authorization: Bearer $TOKEN" https://localhost:9095/api/vms
```

To set a custom admin password, use the `SENTRAD_ADMIN_PASSWORD` environment variable before first startup.

When auth is disabled (`enabled = false` in config), API calls work without a token.

## Use the CLI

`sentractl` picks its server in this order: `--server`, `SENTRA_URL`, `FABRIC_URL`, then a
default of `https://localhost:9095` (if that port speaks TLS) or `http://localhost:9095`. It sends
the token from `--token`, `SENTRA_TOKEN` or `FABRIC_TOKEN`, and accepts a self-signed
certificate for an `https://` server.

```bash
export SENTRA_TOKEN="$TOKEN"     # from the login step above
sentractl status                 # API, auth token and dataplane
sentractl list                   # VMs
sentractl -o json list           # json | yaml | table
sentractl --server https://sentra.example:9095 list
```

A default install serves **HTTPS with a self-signed certificate**, so the `curl` examples below
need `https://localhost:9095` and `-k` (the examples below use both). The Docker eval config and the Helm chart default serve plain HTTP: there, drop `-k` and use `http://`.

## Test the API

```bash
# With auth disabled:
curl -k https://localhost:9095/api/vms

# With auth enabled (see Authentication above):
curl -k -H "Authorization: Bearer $TOKEN" https://localhost:9095/api/vms

# Create a VM
curl -k -X POST https://localhost:9095/api/vms \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "test-vm",
    "image": "/path/to/image.qcow2",
    "cpus": 2,
    "memory": 2048
  }'

# Start a VM (basic)
curl -k -X POST https://localhost:9095/api/vms/test-vm/start \
  -H "Authorization: Bearer $TOKEN"

# Start a VM with options (all fields optional)
curl -k -X POST https://localhost:9095/api/vms/test-vm/start \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "kvm": true,
    "tpm": true,
    "network_tap": true,
    "console": "interactive",
    "credentials": [
      { "id": "passwd.hashed-password.root", "value": "$y$..." }
    ]
  }'
```

## Directory Structure

```
sentra/
├── backend/              # Rust backend (daemon, CLI, drivers, enterprise)
├── web/                  # React web UI (baked into sentrad image)
├── k8s/base/             # Kubernetes manifests (DaemonSets + NodePort)
├── charts/sentra/  # Platform Helm chart (sentrad + FluxVM)
├── operator/             # Kubernetes operator (CRDs → Sentra API)
├── terraform-provider/   # Terraform provider
├── docs/                 # Documentation (see docs/KUBERNETES.md)
├── systemd/              # Optional systemd unit files
├── configs/              # Configuration files
├── scripts/              # deploy, deploy-k8s, install, verify
├── monitoring/           # Monitoring configuration
├── sdk/                  # SDK
├── tests/                # Integration tests
└── debian/               # Debian packaging
```

## Next Steps

1. Read [Architecture](architecture.md)
2. Deploy on [Kubernetes](KUBERNETES.md) or [Docker](DOCKER.md)
3. Explore [API Documentation](api.md)
4. Optional: drive Sentra with the [OpenStack CLI tutorial](tutorials/08-openstack-clients.md)
5. Check out the [Web UI](web-ui.md)
6. Review [Security](security.md)
7. Explore [Advanced Features](advanced-features.md)
8. Deploy durable, FluxVM-sandboxed TypeScript agents: [Agent Runtime Quickstart](tutorials/11-agent-runtime-quickstart.md)
9. Run Kubernetes-style Pod groups on FluxVM Secure Containers: [Container Groups](container-groups.md)

## Troubleshooting

### Build fails

```bash
# Update Rust
rustup update

# Clean and rebuild
cd backend && cargo clean && cargo build
```

### Web UI not loading

```bash
# Check if daemon is running
curl -k https://localhost:9095/health
```

### Permission errors

Sentra requires root privileges to manage VMs:

```bash
sudo ./backend/target/release/sentrad
```

---
title: "Start here: install and deploy"
sidebar_position: 1
---

<!-- GENERATED FILE. Do not edit. Source: README.md (Get started). Run `python3 scripts/docs/sync_entry_docs.py` to regenerate. -->

# Start here: install and deploy
Requires a Linux server with KVM and systemd: Fedora, RHEL, Rocky, AlmaLinux, CentOS, Ubuntu or Debian. `setup.sh` installs the build packages (including `make`, a C/C++ compiler, libclang and the PAM and OpenSSL headers) and Rust. It does **not** upgrade Node.js: the web console needs **Node.js 22 or later**, and where the distribution ships an older one (Ubuntu 24.04 has 18) install it first.

```bash
# Ubuntu / Debian: Node.js 22 first, if `node -v` is older
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
#   Fedora / RHEL family: curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash - && sudo dnf install -y nodejs

git clone https://github.com/zyvorai/sentra.git && cd sentra
sudo ./setup.sh                                      # installs packages and Rust, builds, installs and starts sentrad
sudo cat /var/lib/sentrad/.admin_password      # first sign-in as admin
# the CLI needs a token (this step uses jq, which setup.sh installs); creating VMs for real also needs FluxVM on this host (port 7788)
export SENTRA_TOKEN=$(curl -sk -X POST https://localhost:9095/api/auth/login -H 'Content-Type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$(sudo cat /var/lib/sentrad/.admin_password)\"}" | jq -r .token)
sentractl create web-01 --image fedora-41 --cpus 2 --memory 4096 --tenant acme
# Web UI → https://localhost:9095   (console at /app; self-signed certificate)
```

The daemon listens on `127.0.0.1:9095` by default. To reach the console from another machine, use an SSH tunnel (`ssh -L 9095:127.0.0.1:9095 USER@HOST`) or set `SENTRAD_LISTEN=0.0.0.0:9095` in `/etc/sentrad/sentrad.env` and restart the service (`setup.sh` rewrites that file when run again).

Default ports: **9095** (API and UI) and **7788** (FluxVM on localhost). The full path table, verification commands and multi-tenant notes are in [Getting started](getting-started.md); a laptop dev setup is in [QUICKSTART.md](quickstart.md).


### Deploy your way

| | |
|---|---|
| **Bare metal** <a id="bare-metal-systemd--easiest-path"></a> | `./scripts/ship USER@HOST` ships FluxVM and Sentra in one command. [Details](deploy.md#bare-metal-systemd--easiest-path) |
| **Docker / Podman** (eval) | `BUILDER=docker ./scripts/build-container-images.sh` (needs FluxVM and GuestKit checked out as `../FluxVM` and `../guestkit`), then `make docker-up` and open `http://localhost:9095/app`. Needs a rootful engine, `/dev/kvm` and the `nbd` module. [Details](DOCKER.md) |
| **Kubernetes** <a id="run-on-kubernetes"></a> | `./scripts/deploy k8s USER@HOST` for a k3s lab, or Helm from `charts/sentra`. [Details](deploy.md#run-on-kubernetes) · [Guide](KUBERNETES.md) |
| **Operator only** | CRDs that drive an already-running sentrad, from [`operator/`](https://github.com/zyvorai/sentra/tree/main/operator) |

Real agent sessions also need FluxVM on the host, an agent template (see [Tutorial 11](tutorials/11-agent-runtime-quickstart.md)) and a model API key, set on the host and never in the browser.

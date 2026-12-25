<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/social/sentra-banner-dark.png">
  <img src="docs/social/sentra-banner-light.png" width="840" alt="Sentra: agents propose, you approve. AI agents on your own servers.">
</picture>

[![CI](https://github.com/zyvorai/sentra/actions/workflows/ci.yml/badge.svg)](https://github.com/zyvorai/sentra/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/zyvorai/sentra?label=release&color=0071e3)](https://github.com/zyvorai/sentra/releases)
[![License: Zyvor Production Licence v2.0](https://img.shields.io/badge/license-Zyvor_Production_Licence_v2.0-0071e3)](LICENSE)

<a href="#quickstart">Quickstart</a> &nbsp;·&nbsp; [Documentation](docs/index.md) &nbsp;·&nbsp; [Tour](docs/tour.md) &nbsp;·&nbsp; [Merion, the agent runtime](docs/merion/README.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sentra/approvals-dark.png">
  <img src="docs/assets/sentra/approvals-light.png" alt="The approvals inbox with a pending change and a Review button." width="100%">
</picture>

**Sentra** launches coding agents in sealed sandboxes on your own Linux servers, records every step, and applies a change only after a person approves it. Credentials stay on the host. The VMs, networks and storage the agents run on are managed by the same daemon.

<a id="quick-start"></a>

## Quickstart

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

Default ports: **9095** (API and UI) and **7788** (FluxVM on localhost). The full path table, verification commands and multi-tenant notes are in [Getting started](docs/getting-started.md); a laptop dev setup is in [QUICKSTART.md](QUICKSTART.md).

### Deploy your way

| | |
|---|---|
| **Bare metal** <a id="bare-metal-systemd--easiest-path"></a> | `./scripts/ship USER@HOST` ships FluxVM and Sentra in one command. [Details](docs/deploy.md#bare-metal-systemd--easiest-path) |
| **Docker / Podman** (eval) | `BUILDER=docker ./scripts/build-container-images.sh` (needs FluxVM and GuestKit checked out as `../FluxVM` and `../guestkit`), then `make docker-up` and open `http://localhost:9095/app`. Needs a rootful engine, `/dev/kvm` and the `nbd` module. [Details](docs/DOCKER.md) |
| **Kubernetes** <a id="run-on-kubernetes"></a> | `./scripts/deploy k8s USER@HOST` for a k3s lab, or Helm from `charts/sentra`. [Details](docs/deploy.md#run-on-kubernetes) · [Guide](docs/KUBERNETES.md) |
| **Operator only** | CRDs that drive an already-running sentrad, from [`operator/`](operator/) |

Real agent sessions also need FluxVM on the host, an agent template (see [Tutorial 11](docs/tutorials/11-agent-runtime-quickstart.md)) and a model API key, set on the host and never in the browser.

## What you get

| Feature | What it does |
|---|---|
| **Sealed sandboxes** | Each session gets its own FluxVM microVM. The host sets the network rules and injects credentials at the egress broker, so secrets never enter the sandbox. |
| **Runtimes** | Claude, Codex, Gemini or OpenCode, with a repository, branch, task, egress allowlist and budget. |
| **Approvals** | Changes wait as a changeset for a person to approve or deny. The agent cannot approve its own work. |
| **Timeline and audit** | Model calls, tool calls, egress, approvals and cost on one replayable timeline, with a signed audit trail. |
| **Evals and budgets** | Run agents against known cases, compare versions, and cap spend. |
| **Private cloud underneath** | VM lifecycle, TC/eBPF networking, pluggable storage, security policy and OpenAI-compatible inference (Beta), from one daemon, `sentrad`. |

## How it works

![Sentra decides; FluxVM runs; GuestKit prepares](docs/ux/readme-how-it-works.jpg)

A run goes launch, run, watch, decide, improve: [tour](docs/tour.md).

## Maturity

| Area | Status (from the repo's own docs) |
|---|---|
| VM lifecycle, networking, storage, security, CLI, console, operator, Terraform | Shipped; see [FEATURES.md](FEATURES.md) |
| Live migration | Disk-copy path GA; native FluxVM transport **preview**; full HA cutover **pre-GA** |
| AI Workloads | Single-cluster **Beta**; multi-site HA store stays **Preview**; **not GA** ([at a glance](docs/ai-workloads-at-a-glance.md)) |
| Merion | Evidence class `software-test`; Merion 0.2 hardware still gated; the Kubernetes chart is rendered and schema-checked but never installed in a cluster ([status](docs/merion/STATUS.md)) |
| Slack/Teams approvals, OpenTelemetry export, federation view, Android app | Merged. Tested against local fakes; not yet against a live Slack workspace, collector, second daemon or Android device |
| Sentra console (agent pages) | New. Runs, approvals, registry, evals and the launcher are tested against a mock backend and a live runtime; real coding-agent sessions need a model key. An OpenCode session with a model, an approval pause (approved and denied) and the `waiting` status ran end to end on a lab host; the Claude, Codex and Gemini runtimes have not been exercised end to end |

Every release, with the details: **[CHANGELOG.md](CHANGELOG.md)**.

## Documentation

| Topic | Doc |
|---|---|
| Every document, by area | [docs/index.md](docs/index.md) · [docs/documentation-map.md](docs/documentation-map.md) |
| Getting started and deploy | [docs/getting-started.md](docs/getting-started.md) · [docs/deploy.md](docs/deploy.md) · [QUICKSTART.md](QUICKSTART.md) |
| Agents and Merion | [docs/merion/README.md](docs/merion/README.md) · [Tutorial 11](docs/tutorials/11-agent-runtime-quickstart.md) · [agent-runtime](agent-runtime/README.md) |
| Positioning, overview and every feature | [docs/POSITIONING.md](docs/POSITIONING.md) · [docs/PRODUCT_OVERVIEW.md](docs/PRODUCT_OVERVIEW.md) · [FEATURES.md](FEATURES.md) |
| Architecture | [docs/architecture.md](docs/architecture.md) · [docs/architecture-fluxvm-guestkit.md](docs/architecture-fluxvm-guestkit.md) |
| REST API, OIDC/SSO and networking | [docs/api.md](docs/api.md) · [docs/oidc.md](docs/oidc.md) · [docs/networking.md](docs/networking.md) |
| Tutorials and user manuals | [docs/tutorials/README.md](docs/tutorials/README.md) · [docs/user/README.md](docs/user/README.md) |

> **Naming:** the product is **Sentra** (formerly Zyvor Fabric). The daemon, unit, binaries and paths keep the `sentrad` names. See [docs/NAMING.md](docs/NAMING.md).

## Support

Under the [Free Use Addendum](FREE-USE-ADDENDUM.md), evaluation is free for 60 days on any number of nodes (no production use), and use on up to 3 nodes for your own internal operations, production included, is free; beyond that a paid Order is needed. If it helps you, you can donate any amount you like: <https://rzp.io/rzp/utwdYh3>. A donation is voluntary and supports development and maintenance. It is not a purchase: it buys no support, SLA, features, priority or license, and it is not tax-deductible (Zyvor AI Labs Private Limited is a company, not a charity). Zyvor Enterprise (supported releases, SLAs, a named contact and enterprise features) is separate: [sales@zyvor.dev](mailto:sales@zyvor.dev).

## License and support

**Free, with no order** ([Sentra Free Use Addendum](FREE-USE-ADDENDUM.md)): evaluate on any number of nodes for 60 days (no production use), or run up to 3 nodes, production included. This applies where other text here says a paid order is needed.

Sentra is **source-available** under the [Zyvor Production Licence v2.0](LICENSE) (SPDX: `LicenseRef-Zyvor-Production-2.0`). Under the [Free Use Addendum](FREE-USE-ADDENDUM.md), evaluation is free for 60 days on any number of nodes (no production use), and use on up to 3 nodes for your own internal operations, production included, is free; beyond that a paid Order is needed. See [NOTICE](NOTICE).

**Price:** INR 67,999 per node per year incl. 18% GST in India; US$686 per node per year excl. tax elsewhere. Buy: [zyvor.dev/buy](https://zyvor.dev/buy). Orders of USD 5,000 or more and quotes are invoiced in USD through Skydo.

**Zyvor Enterprise** adds what production teams ask for: supported releases, deployment and upgrade guidance, priority incident triage, a named technical contact and 24x7 critical intake. Plans and terms: [docs/SUBSCRIPTION-MODEL.md](docs/SUBSCRIPTION-MODEL.md) · [Pricing](https://zyvor.dev/pricing?utm_source=github&utm_medium=fabric&utm_campaign=readme_license) · [sales@zyvor.dev](mailto:sales@zyvor.dev). Support is on the one Zyvor Support meter per worker node per year: Supported INR 59,999 in India / USD 600 elsewhere, Supported Plus INR 119,999 in India / USD 1,200 elsewhere. Prices: INR incl. 18% GST in India; US dollars excl. tax elsewhere. Buy / get a quote: [zyvor.dev/buy](https://zyvor.dev/buy).

Report vulnerabilities per [SECURITY.md](SECURITY.md).

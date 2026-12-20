# Sentra on public clouds

Sentra runs agents in FluxVM microVMs on your Linux servers, and those need KVM. Whether a cloud instance offers KVM depends on the provider, the instance type and a setting you must enable. This section is the staged work to make cloud deployment checked and repeatable.

| Page | What it covers |
|---|---|
| [readiness.md](readiness.md) | `sentractl cloud check`, the installer preflight, and what each provider documents |
| [provisioning.md](provisioning.md) | OpenTofu / Terraform modules, the bootstrap, secrets, `scripts/cloud/qualify.sh` |
| [aws.md](aws.md) · [gcp.md](gcp.md) · [azure.md](azure.md) | per-provider notes and what is unverified |
| [identity.md](identity.md) | trust configuration for AWS, Entra and GCP, key-set checks, secret stores |
| [hardening.md](hardening.md) | keeping guests off the metadata service, TLS, backup and restore |
| [kubernetes.md](kubernetes.md) | Helm overlays for KVM node pools on EKS, GKE and AKS (unverified) |

## Support matrix

"Ran" says what has actually been executed, and where. **Nothing here has run on a real cloud account.**

| Capability | AWS | GCP | Azure | DigitalOcean | OCI |
|---|---|---|---|---|---|
| Provider detection from DMI | unit + fixture | unit + fixture | unit + fixture | unit + fixture | unit + fixture |
| Metadata query (IMDSv2 / `Metadata-Flavor` / `Metadata: true`) | unit + mock server | unit + mock server | unit + mock server | not queried | not queried |
| KVM remediation text from provider docs | yes (2026-12-20) | yes (2026-12-20) | yes (2026-12-20) | says "not documented" | says "confirm in Oracle docs" |
| OpenTofu module | `tofu validate` only | `tofu validate` only | `tofu validate` only | none | none |
| `allowed_cidrs` rules (no `/0`, required) | tested offline | tested offline | tested offline | n/a | n/a |
| Cloud-init / bootstrap | dry run + shellcheck | dry run + shellcheck | dry run + shellcheck | n/a | n/a |
| Managed Kubernetes overlay | `helm template` + lint | `helm template` + lint | `helm template` + lint | n/a | n/a |
| `qualify.sh` | mock runtime only | mock runtime only | mock runtime only | n/a | n/a |
| Identity trust config generator and checks | unit-tested offline | unit-tested offline | unit-tested offline | n/a | n/a |
| Metadata guard for guests (`imds-guard.sh`) | ruleset text only | ruleset text only | ruleset text only | n/a | n/a |
| **Real instance, real build, microVM session** | **not run** | **not run** | **not run** | **not run** | **not run** |



# Compatibility matrix

Issue #17 — Sentra × FluxVM × GuestKit × Kubernetes versions.

Status values:

- **CI** — exercised on GitHub Actions (`ci.yml`, `fabric-e2e.yml`, `operator.yml`, `agent-runtime.yml`). `lab-deploy.yml` rebuilds the lab host on push to `main`.
- **Lab** — documented lab path (`docs/DOCKER.md`, `docs/KUBERNETES.md`)
- **Unverified** — combination exists in the wild but is not gated here

## Control plane

| Sentra | Workspace | Notes |
|--------|-----------|-------|
| 0.2.1 / `main` | 48+1 (`backup` now a workspace member) | JWT tenant scoping, `/readyz`, OpenStack façade experimental |

## VM engine

| FluxVM | Sentra driver | Status |
|--------|---------------|--------|
| FluxVM `main` / `/readyz` present | `crates/fluxvm-driver` + `driver.fluxvm_url` | **Lab** + e2e when `FLUXVM_URL` is set |
| FluxVM with auth token | `driver.fluxvm_token` | **Lab** |
| No FluxVM | daemon serves API/UI only | **CI** (API audit, unit tests) |

Sentra does not execute VMs itself. Combinations without a reachable FluxVM cannot create/start/stop guests.

## Disk tooling

| GuestKit | Used for | Status |
|----------|----------|--------|
| GuestKit `main` | Offline image customize (NBD) | **Lab** — host `nbd` module required |
| Absent | qcow2/raw as-is | **CI** |

## Kubernetes

| Kubernetes | Sentra deploy | Operator | Status |
|------------|---------------|----------|--------|
| kind (CI) | not required | `operator/` reconcile e2e (mocked API) | **CI** |
| k3s / kubeadm 1.29–1.33 | Helm `charts/sentra` hostNetwork DaemonSets, NodePort 30095 | Helm `operator/charts/sentra-operator` | **Lab** |
| OpenShift / managed EKS/GKE/AKS | not packaged | Unverified | **Unverified** |

## Public cloud

| Provider | Detection and readiness check | Real instance |
|----------|-------------------------------|---------------|
| AWS / GCP / Azure | `sentractl cloud check`, `sentrad-ctl cloud check`, installer preflight: **CI** (unit + fixture; fixtures derived from provider docs, not recorded) | **Unverified** — not run on a real cloud |
| DigitalOcean / OCI | DMI detection only: **CI** (fixture) | **Unverified** — not run on a real cloud |

| AWS / GCP / Azure OpenTofu modules (`deploy/terraform/cloud`) | `tofu validate` + offline rule tests: **CI** | **Unverified** — no `plan`/`apply` |
| EKS / GKE / AKS (`charts/sentra/values-{eks,gke,aks}.yaml`) | `helm lint` + `helm template`: **CI** | **Unverified** — no real node pool |
| `scripts/cloud/qualify.sh` | mock runtime: **CI** | **Unverified** — the script is how to change that |

Details and the provider documentation relied on: [`../cloud/readiness.md`](../cloud/readiness.md).

## Auth / identity

| Provider | Status |
|----------|--------|
| Local JWT + bcrypt users | **CI** |
| OIDC PKCE + JWKS | **CI** unit + documented Keycloak/Entra/Okta |
| SCIM 2.0 | **CI** crate tests |
| OpenStack Keystone façade | **Experimental** — password not bound to Sentra identity |

## Storage backends (control-plane API)

| Backend | Create/attach in unit tests | Live I/O |
|---------|-----------------------------|----------|
| Local filesystem | yes (`backup` crate) | **CI** |
| NFS / LVM / ZFS / Ceph | API + docs | **Lab** |

## How to extend this matrix

Add a row only after a recorded run:

```bash
./scripts/chaos-qualify.sh --report docs/proven-infra/runs/
./benchmarks/harness.py --base-url "$SENTRA_URL" --out benchmarks/baselines/$(date +%F).json
```

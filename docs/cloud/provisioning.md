# Provisioning on a cloud

OpenTofu / Terraform modules create one network, one firewall and one KVM-capable instance, and install Sentra on it through the repo's own install route. Pick your provider: [AWS](aws.md), [Google Cloud](gcp.md), [Azure](azure.md). For managed Kubernetes see [kubernetes.md](kubernetes.md).

**Status: none of this has run on a real cloud account.** What ran, and where, is in the [support matrix](README.md#support-matrix).

## What the modules build

| Piece | Behaviour |
|---|---|
| Network | A new VPC / VNet with one subnet. |
| Firewall | Inbound **SSH only**, from `allowed_cidrs`. That variable is required, has no default, and the module refuses an empty list or any `/0` (`0.0.0.0/0`, `::/0`). The console and runtime listen on loopback only, so there is nothing else to open. |
| Instance | Ubuntu 24.04 on an instance family whose provider documentation lists nested virtualization (or a bare-metal type). Provider metadata hardening: IMDSv2 only with hop limit 1 on AWS, no service account on GCP, no managed identity on Azure. Encrypted root disk on AWS. |
| Install | cloud-init writes `scripts/cloud/bootstrap-node.sh` and runs it. It follows [the install guide](../agents/operator/install.md): KVM preflight (stops when `/dev/kvm` is missing), FluxVM from its release with its checksum verified, Rust and Node.js, a build of `SENTRA_REF`, then `scripts/sentra-userland.sh install` and `start`, kept alive by a systemd unit. |

## Secrets

No secret is a Terraform variable, an output, or in user-data. The admin password, JWT secret and runtime token are generated **on the instance** by `sentra-userland.sh` (mode 600, never printed). User-data holds the pinned ref and versions, and the SSH **public** key is the only key material you give the module. Retrieve the admin password over SSH (`terraform output admin_password_command`).

Not covered: `fluxvm_sha256` is optional; without it the bootstrap trusts the checksum published beside the FluxVM release, which catches a corrupt download but not a replaced release. Set it for production. The build clones a git ref over HTTPS; pin a tag or commit (`sentra_ref` is required and nothing installs from a moving branch).

## Use

```bash
cd deploy/terraform/cloud/aws        # or gcp, azure
tofu init
tofu plan  -var region=us-east-1 -var 'allowed_cidrs=["203.0.113.7/32"]' \
           -var sentra_ref=<tag-or-commit> -var "ssh_public_key=$(cat ~/.ssh/id_ed25519.pub)"
tofu apply  # same variables
```

`sentra_ref` must contain `scripts/sentra-userland.sh` and this change (`scripts/cloud/`); before a release that includes it, use a commit. The first boot builds from source: allow 15 to 30 minutes on an 8 vCPU instance. Follow it with the `bootstrap_log` output (AWS) or `tail -f /var/log/sentra-bootstrap.log`.

Then, on the instance (SSH in), build a FluxVM template with Node.js ([tutorial 11](../tutorials/11-agent-runtime-quickstart.md), step 1: Sentra does not ship one) and qualify it:

```bash
cd /opt/sentra-src && sudo -u sentra SENTRA_HOME=/home/sentra/sentra-run scripts/cloud/qualify.sh --template node22-agent
```

The modules are root modules and read `scripts/cloud/bootstrap-node.sh` by relative path, so use them from this repository rather than copying a single directory out.

## Tear down

`tofu destroy`. The instance, disk, network and firewall are all in the state.

## What was checked

| Check | Where |
|---|---|
| `tofu fmt`, `tofu init -backend=false`, `tofu validate` for each module | local and CI, no credentials |
| `allowed_cidrs` rejects `[]`, `0.0.0.0/0`, `::/0`; accepts a `/32`; has no default; no secret-named variables | `tests/cloud/test-provisioning.sh` |
| bootstrap dry run and argument checks | `tests/cloud/test-provisioning.sh` |
| `qualify.sh` against a mock runtime and stub `node` | `tests/cloud/test-qualify.sh` |
| `tofu plan` / `apply`, the AMI SSM parameter, image names, cloud-init on each OS image, the build, a session in a microVM | **not run** |

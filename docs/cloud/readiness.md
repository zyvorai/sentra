# Cloud readiness

Can this machine, running on AWS, Google Cloud, Azure or another cloud, run Sentra agents in FluxVM microVMs? FluxVM needs KVM (`/dev/kvm`), and most cloud instances do not offer it by default. Check before you install.

## Check a machine

```bash
sentractl cloud check              # human readable; exit 1 when a check fails
sentractl -o json cloud check      # same facts for scripts
./sentrad-ctl cloud check [--json] # pure shell, no built binary needed (what the installers use)
```

Both commands implement the same rules and are tested against the same fixtures: `backend/crates/cloud-check/src/lib.rs` (Rust, unit tests) and `scripts/lib/cloud-check.sh` (shell, `tests/cloud/test-cloud-check.sh`). The shell version exists because the installers run before any Sentra binary does.

The installers run it for you. `scripts/install.sh` and `setup.sh` call `scripts/cloud/preflight.sh` before building anything:

| `SENTRA_CLOUD_PREFLIGHT` | Effect |
|---|---|
| `warn` (default) | print the report and carry on, even when KVM is missing |
| `strict` | stop the install (exit 1) when a check fails |
| `skip` | do nothing |

## In the console

**Infrastructure → Cloud** (`/app/cloud`) shows the same facts and verdicts for the host sentrad runs on, from `GET /api/cloud` (and `GET /api/cloud/hosts`, which adds each federation peer's own answer). It calls the same code as `sentractl cloud check` (`backend/crates/cloud-check`), adds the MTU of the default route and whether the `sentra_imds` nftables table holds the metadata drop rule (`Unknown` when sentrad lacks `CAP_NET_ADMIN`), and is read-only: no request beyond the instance metadata one, no credentials. Answers are cached for 30 seconds. Not a cloud host, metadata unreachable and KVM missing each have their own state with the remediation text. See `docs/user/pages/infrastructure/cloud.md`.

## What it does

1. **Provider from DMI, no network.** `sys_vendor`, `product_name`, `board_asset_tag`, `chassis_asset_tag` under `/sys/class/dmi/id`:

   | Provider | Rule |
   |---|---|
   | AWS | `sys_vendor` contains "Amazon EC2", or (older Xen types) vendor `Xen` with a `board_asset_tag` starting `i-` |
   | GCP | `product_name` is "Google Compute Engine" or vendor is "Google" |
   | Azure | `chassis_asset_tag` is `7783-7084-3265-9085-8269-3286-77` |
   | DigitalOcean | `sys_vendor` contains "DigitalOcean" |
   | OCI | an asset tag contains `OracleCloud.com` |
   | other | anything else: no metadata request is ever made |

2. **Metadata, only for AWS, GCP and Azure**, with a 1.5 to 3 second timeout and no proxy:

   | Provider | Request | Header |
   |---|---|---|
   | AWS | `PUT /latest/api/token`, then `GET /latest/meta-data/{instance-id,instance-type,placement/region,placement/availability-zone,public-ipv4,local-ipv4,instance-life-cycle}` | IMDSv2 session token. **IMDSv1 is never used**: if the token request is refused the check says so and falls back to what DMI reports (instance type and id) |
   | GCP | `GET /computeMetadata/v1/instance/{id,machine-type,zone,network-interfaces/0/...,scheduling/preemptible,scheduling/provisioning-model}` | `Metadata-Flavor: Google` |
   | Azure | `GET /metadata/instance?api-version=2021-02-01` | `Metadata: true` |

   A closed or firewalled metadata service is a **warning**: the provider is still reported, region and zone stay empty. DigitalOcean and OCI are detected but their metadata is not queried.

3. **KVM readiness:** the CPU `vmx` / `svm` flag, `/dev/kvm`, the `kvm` and `kvm_intel` / `kvm_amd` modules, spot or preemptible capacity (warning), a running time-sync daemon (warning, with the provider's documented time source), and free space under `/var/lib/sentrad/images` (warning below 20 GiB, failure below 5). A bare-metal instance is recognised by the missing CPU `hypervisor` flag, or an AWS type name containing `.metal`.

A virtual instance with no `vmx` / `svm` fails with the provider's remediation text.

## What the providers document

Retrieved **2026-12-20**. Sentra states only what these pages say, and lists no instance sizes in code or docs: look them up with the provider's own query.

- **AWS** ([nested virtualization](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/amazon-ec2-nested-virtualization.html)): supported on virtual instances of the families the page lists (at retrieval: M7i, M7i-flex, M8i, M8id, M8i-flex, C7i, C7i-flex, C8i, C8id, C8i-flex, R7i, R7iz, R8i, R8id, R8i-flex, X8i, I7i, I7ie). KVM and Hyper-V are the supported L1 hypervisors. Enable with `--cpu-options NestedVirtualization=enabled` at launch, or on a stopped instance `aws ec2 modify-instance-cpu-options --nested-virtualization enabled`. List supporting types with `aws ec2 describe-instance-types --filters Name=processor-info.supported-features,Values=nested-virtualization`. AWS recommends bare-metal instances for performance-sensitive or latency-strict workloads.
- **GCP** ([overview](https://docs.cloud.google.com/compute/docs/instances/nested-virtualization/overview)): create the VM with nested virtualization turned on (`--enable-nested-virtualization`). Not available on E2, memory-optimized series other than M4 and M4N, Arm, or AMD other than N4D. Only Linux KVM is supported as the L1 hypervisor. Google states a slowdown of about 10% or more for CPU-bound work, more for I/O-bound. The page also says to check that the nested-virtualization organization policy constraint is disabled.
- **Azure** ([Dsv5 series page](https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/general-purpose/dsv5-series), updated 2026-07-27): each size series page has a Feature support table with a "Nested Virtualization" row; Dsv5 says Supported. Check the page of the series you intend to use. No claim is made here about any series whose page was not read.
- **DigitalOcean:** no DigitalOcean documentation page on nested virtualization was found; community answers conflict. Nothing is claimed.
- **OCI:** Oracle's pages and blog posts on nested virtualization conflict by shape and age, and the Oracle Linux KVM image page is marked end-of-life. Nothing is claimed beyond "confirm the shape in Oracle's current documentation". A bare-metal shape needs no nesting.
- **Time:** [AWS](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configure-ec2-ntp.html), [GCP](https://docs.cloud.google.com/compute/docs/instances/configure-ntp), [Azure](https://learn.microsoft.com/en-us/azure/virtual-machines/linux/time-sync).

## Status

Unit and fixture tested only. The fixtures under `tests/fixtures/cloud` are **derived from the providers' documentation, not recorded from real instances**. `sentractl cloud check` has been run on a non-cloud lab host (it correctly reports "not a recognised public cloud"). Nothing here has run on a real cloud account. See [README.md](README.md) for the support matrix.

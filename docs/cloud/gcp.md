# Google Cloud

Retrieved 2026-12-20 from [nested virtualization overview](https://docs.cloud.google.com/compute/docs/instances/nested-virtualization/overview) and [GKE nested virtualization](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/nested-virtualization). **Not run on a real project.**

- **KVM on Compute Engine:** create the VM with nested virtualization on (`--enable-nested-virtualization`). Not available on E2, memory-optimized series other than M4 and M4N, Arm, or AMD other than N4D. Only Linux KVM is supported as the L1 hypervisor. Google states about 10% or more slowdown for CPU-bound work, more for I/O. The "Disable VM nested virtualization" organization policy constraint must not be enforced.
- **Module:** `deploy/terraform/cloud/gcp` ([provisioning.md](provisioning.md)). Default `machine_type = n2-standard-8`, `min_cpu_platform = "Intel Haswell"`, `advanced_machine_features { enable_nested_virtualization = true }`, shielded VM, **no service account**, project SSH keys blocked, a firewall allowing tcp/22 from `allowed_cidrs` only. With `external_ip = false` a Cloud NAT is created for outbound access instead.
- **Unverified in the module:** that cloud-init reads the `user-data` metadata key on the Ubuntu 24.04 family image, and the family name `ubuntu-2404-lts-amd64`.
- **MTU:** the default VPC MTU is 1460; nothing in Sentra's userland install depends on it.

Run: `tofu apply -var project=<id> -var region=europe-west1 -var zone=europe-west1-b -var 'allowed_cidrs=["<your-ip>/32"]' -var sentra_ref=<tag> -var "ssh_public_key=$(cat ~/.ssh/id_ed25519.pub)"`, then [qualify](provisioning.md#use). SSH user is `sentra-admin`.

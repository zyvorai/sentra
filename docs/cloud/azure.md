# Azure

Retrieved 2026-12-20 from the [Dsv5 size series page](https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/general-purpose/dsv5-series) (updated 2026-07-27). **Not run on a real subscription.**

- **KVM on Azure VMs:** each size series page has a Feature support table with a "Nested Virtualization" row. Dsv5 says Supported. Read the page of the series you intend to use; this repo makes no claim about any series whose page was not read, and does not list bare-metal Azure sizes.
- **Module:** `deploy/terraform/cloud/azure` ([provisioning.md](provisioning.md)). Default `vm_size = Standard_D8s_v5`, Ubuntu 24.04 (`Canonical:ubuntu-24_04-lts:server`), password login off, **no managed identity**, secure boot and vTPM on, an NSG rule for tcp/22 from `allowed_cidrs` only.
- **Unverified in the module:** the image reference, `custom_data` handling by cloud-init on that image, and that the subscription has quota for the size in your region (`az vm list-skus`). `encryption_at_host` is off by default because it needs a registered subscription feature.

Run: `tofu apply -var location=westeurope -var 'allowed_cidrs=["<your-ip>/32"]' -var sentra_ref=<tag> -var "ssh_public_key=$(cat ~/.ssh/id_ed25519.pub)"`, then [qualify](provisioning.md#use). SSH user is `azureuser`.

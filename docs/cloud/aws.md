# AWS

Retrieved 2026-12-20 from [AWS nested virtualization](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/amazon-ec2-nested-virtualization.html). **Not run on a real AWS account.**

- **KVM on EC2:** either a bare-metal (`.metal`) type, or a virtual type from a family the AWS page lists, with nested virtualization enabled at launch (`--cpu-options NestedVirtualization=enabled`) or on a stopped instance (`aws ec2 modify-instance-cpu-options --nested-virtualization enabled`). KVM and Hyper-V are the supported L1 hypervisors. AWS recommends bare metal for performance-sensitive or latency-strict work. List supporting types: `aws ec2 describe-instance-types --filters Name=processor-info.supported-features,Values=nested-virtualization`.
- **Check first:** `sentractl cloud check` on the instance ([readiness.md](readiness.md)).
- **Module:** `deploy/terraform/cloud/aws` ([provisioning.md](provisioning.md)). Default `instance_type = m8i.2xlarge` (a family on that page at retrieval; confirm it in your region), `cpu_options { nested_virtualization = "enabled" }`, or set a `.metal` type and the option is omitted. IMDSv2 required with hop limit 1, encrypted gp3 root, a security group with SSH from `allowed_cidrs` and egress limited to 443, 80, 53 and 123.
- **Unverified in the module:** the AMI comes from Canonical's public SSM parameter `/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id` (not looked up); pass `ami_id` to avoid it. The `cpu_options.nested_virtualization` argument passes `tofu validate` with the AWS provider `>= 6.0`, nothing more.
- **Spot:** `sentractl cloud check` warns on spot capacity (AWS can reclaim it).

Run: `tofu apply -var region=us-east-1 -var 'allowed_cidrs=["<your-ip>/32"]' -var sentra_ref=<tag> -var "ssh_public_key=$(cat ~/.ssh/id_ed25519.pub)"`, then [qualify](provisioning.md#use).

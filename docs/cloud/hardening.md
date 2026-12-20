# Cloud hardening, backup and TLS

Notes for running Sentra on a cloud instance. Provider facts were read on 2026-12-20; the Sentra side is tested offline unless it says otherwise. **Nothing here has run on a real cloud instance.**

## Keep guests off the metadata service

A cloud's metadata endpoint can hand out the instance's credentials and any secret stored in instance metadata. Google's page says "any process that can query the metadata URL" can read all values and that "you must sandbox any process that shouldn't be able to access the metadata server" ([overview](https://docs.cloud.google.com/compute/docs/metadata/overview)). FluxVM guests run untrusted agent code, so layers:

1. **No identity on the host.** The OpenTofu modules attach no instance role (AWS), no service account (GCP) and no managed identity (Azure), so the endpoint has no credentials to give.
2. **AWS: IMDSv2 only, hop limit 1** (the module sets `http_tokens = required`, `http_put_response_hop_limit = 1`). AWS documents IMDSv2 requiring a session token and the hop limit as "the number of network hops that the PUT response is allowed to make" ([options](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-options.html)); AWS also notes that in a container environment a hop limit of 1 can cause issues for workloads that need metadata (not the case for Sentra's guests).
3. **A forward-path block on the host.** `scripts/cloud/imds-guard.sh` loads an nftables table `inet sentra_imds` that drops **forwarded** packets (guest traffic) to `169.254.169.254`, the AWS and GCP IPv6 endpoints (`fd00:ec2::254`, `fd20:ce::254`) and Azure WireServer ports 80 and 32526 on `168.63.129.16`. It leaves the host's own access alone (no INPUT/OUTPUT rules) and leaves 53 to `168.63.129.16` alone. Azure's page recommends allowing `168.63.129.16` in the VM's own outbound firewall and says blocking it "can" cause unexpected behaviour; only forwarded guest traffic is dropped here. The bootstrap installs it as `sentra-imds-guard.service` (`imds_guard = true`, the default).
4. **In the runtime:** the egress broker blocks private and link-local addresses by default (agent-runtime README), and a confined cell's policy denies `169.254.169.254/32` and `169.254.0.0/16` (`agent-runtime/src/confine.rs`, unit-tested).

Tested: `tests/cloud/test-imds-guard.sh` checks the ruleset text (documented addresses, forward hook only, DNS untouched) and, as root with `nft`, that the kernel accepts it. **Not tested:** that it actually drops a packet from a running microVM, that FluxVM guest traffic traverses the `forward` hook on every network mode (bridged taps, the eBPF direct-uplink mode, and `netns` taps may bypass it), or that the unit starts at boot on a real instance. Prove it from inside a guest: `curl -m 3 http://169.254.169.254/` must time out.

## TLS

- The userland install serves the console and API with a **self-signed certificate on loopback only** and expects an SSH tunnel (`ssh -L 9195:127.0.0.1:9195`). That is the supported cloud posture: the modules open nothing but SSH.
- To expose the console, put a reverse proxy or the provider's load balancer in front with a certificate from the provider's certificate service (AWS Certificate Manager, Google-managed certificates, Azure Key Vault certificates) or an ACME client, restrict it to your networks, and set `SENTRA_PUBLIC_URL` / `public_url` and `cors_origins` to the public name (`docs/agents/operator/environment.md`). Not provided here; not tested.
- Identity federation needs a **publicly trusted** certificate on the issuer URL for `/.well-known/*` only ([identity.md](identity.md)).

## Backup and restore

The agent platform's state is a directory of files, not the VM backup API ([install guide, step 9](../agents/operator/install.md)):

```bash
sudo -u sentra /opt/sentra-src/scripts/sentra-userland.sh stop
sudo tar -C /home/sentra/sentra-run -czf backup.tgz state secrets/runtime.env data/auth.db
sudo -u sentra /opt/sentra-src/scripts/sentra-userland.sh start
```

On a cloud instance add two things: copy the archive **off the instance** to storage in another failure domain (the instance, its disk and its network are all in one `tofu destroy`), and take a provider disk snapshot as a second copy (the modules do not schedule one). `runtime.env` holds the evidence signing key and API keys: encrypt the archive and keep it out of buckets that are world-readable. After a restore, check `GET /v1/audit` reports `chain_ok: true`. Spot or preemptible capacity can be reclaimed at any time; `sentractl cloud check` warns about it.

Restore on a new instance: provision it (modules), stop the services, extract over `sentra-run`, start. Restoring across a different build is covered by the install guide's upgrade notes. **Not run on a cloud instance**; the archive-and-restore steps were exercised on a lab host in the install guide.

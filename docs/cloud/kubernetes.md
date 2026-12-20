# Managed Kubernetes (EKS, GKE, AKS)

**Unverified.** Nothing here has run on a real cluster; the overlays are rendered and linted offline only. `docs/proven-infra/COMPATIBILITY.md` keeps "managed EKS/GKE/AKS" at **Unverified** until someone records a run.

`charts/sentra` runs `sentrad` and FluxVM as privileged `hostNetwork` DaemonSets that need `/dev/kvm` ([KUBERNETES.md](../KUBERNETES.md)). On a managed cluster only some nodes have KVM, so the chart now takes `nodeSelector` and `tolerations` (defaults unchanged: every node, every taint). Three overlays set them:

| Overlay | Selects | How the nodes get KVM, per the provider |
|---|---|---|
| `charts/sentra/values-gke.yaml` | `nested-virtualization: enabled` | GKE Standard node pool created with `--enable-nested-virtualization --node-labels=nested-virtualization=enabled`. Immutable, cannot be added to an existing pool, not for Windows pools; Autopilot needs a ComputeClass (GKE 1.37.0-gke.4713000 or later) and restricts privileged pods ([page](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/nested-virtualization), 2026-12-20). |
| `charts/sentra/values-eks.yaml` | `sentra.zyvor.dev/kvm: "true"` (you label the node group) | Bare-metal instance types. An AWS roadmap issue ([aws/containers-roadmap#2784](https://github.com/aws/containers-roadmap/issues/2784), 2026-12-20) says nested virtualization is not exposed through EKS managed node groups; no EKS documentation page read confirmed `.metal` in managed node groups. Verify both. |
| `charts/sentra/values-aks.yaml` | `sentra.zyvor.dev/kvm: "true"` (you label the pool) | A VM size whose series page lists Nested Virtualization as Supported. No Microsoft AKS page listing such sizes was found; an AKS blog post on KubeVirt tells you to check each size page and says KubeVirt on AKS is not supported by Microsoft. |

```bash
helm upgrade --install sentra charts/sentra -n sentra --create-namespace -f charts/sentra/values-gke.yaml
```

The namespace needs the `privileged` Pod Security level (the chart's `podSecurity` note). The pods use `hostNetwork`, `hostPID` and mount `/dev/kvm`, `/sys/fs/bpf` and `/run/netns`: a cluster that forbids this (Autopilot, EKS Auto Mode, or a Pod Security admission set to baseline) will refuse them, and that was not tested either. A cloud-managed node image may also lack `/sys/fs/bpf` or eBPF support; FluxVM runs with `required = false` for the dataplane in this chart, so it continues without it.

## What was checked

`tests/cloud/test-helm-overlays.sh`: `helm lint` and `helm template` with each overlay (both DaemonSets get the selector; the defaults still tolerate every node and render the same objects). Not checked: scheduling on a real node pool, `/dev/kvm` inside the pod, a FluxVM sandbox.

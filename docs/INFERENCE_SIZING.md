# Sizing additional inference replicas

Open **AI Workloads → Capacity planner** at `/app/ai`. Refresh the page inventory and choose a registered NVIDIA inference profile. The planner reads the same snapshot as the other tabs. The snapshot expires after five minutes. Planning and exporting make no deployment changes.

## Run a scenario

1. Select a model artifact for reference or enter your own sizing assumptions. Stored artifact size can differ from resident memory. Enter measured weight size for the entire replica and per-GPU overhead, including KV cache and runtime workspace. Round both up to whole GiB.
2. Enter the number of **additional** baseline and peak replicas. Enter the extra replicas required during a rolling update separately. Existing allocations are excluded from the candidate pool.
3. Set the number of qualifying GPUs that should stay idle. This reserve may include unmatched devices. It does not guarantee a spare group for an entire replica.
4. Enter an optional USD rate per GPU-hour and a duration. Each row represents an independent scenario running at the requested size for the full interval. Do not sum rows. The estimate excludes CPU, storage, networking and other fees.
5. Inspect the shortfalls, per-device exclusions and proposed groups. Export the summary for review. The JSON includes rates and sizing assumptions but excludes workload names, PCI addresses and host identifiers.

## Interpreting the estimate

The planner divides resident weights evenly across the profile's GPUs, rounds up to whole GiB and adds per-device overhead. It uses the larger of that result and the profile minimum. For example, 65 GiB split across two GPUs with 8 GiB overhead requires at least 41 GiB per GPU. Actual sharding can be uneven.

Each candidate must have a unique PCI address, a distinct reported IOMMU group, confirmed VFIO binding, sufficient VRAM and no known allocation or hold. Groups use the same PCI device ID. Multi-GPU groups default to one NUMA node. Disabling locality can increase the count without improving throughput.

The loss case removes one qualifying GPU from the pool where it reduces replica capacity most, then reapplies the reserve. It assumes regrouping is possible. It does not simulate losing an entire host or live workload recovery.

The estimate covers the local host inventory only. Deployment records may expose only the first GPU of each replica. Pending reservations and profile host restrictions require independent verification. A hold marks estimates as provisional. Before deploying, check the host allowlist, health, interconnect, CPU, RAM, quota and actual device availability.

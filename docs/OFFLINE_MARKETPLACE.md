# Try marketplace agents before deployment

Open **Agents → Marketplace**. Expand **Try locally** on any built-in
starter, edit its sample and select **Run locally**. This calls the
packaged module in the tab, without a model or a runtime session.
Input is limited to 32 KiB. Reset restores the original example.
Use redacted snapshots. Output can repeat input. Switching cards,
filters or pages may discard local edits.

The console itself still needs normal access to load. Local preview is
not a disconnected installer. **Configure** remains a separate deployment
review. It uses the packaged source with no provider credentials and
denied egress. Edited preview data is never part of deployment.

## Planning examples

Use the sample JSON on each card for field names. Positions refer to
one-based input order. These starters process supplied snapshots and
do not contact providers or authorize production changes.

| Starter | Interpretation |
| --- | --- |
| Migration window planner | First fit by descending GiB size under shared throughput and per-window guest count. Excludes dirty-page churn and overhead. |
| GPU queue placement | Best fit in queue order on one host per job. Assumes interchangeable whole devices. |
| Kubernetes disruption budget review | Reads items from a PodDisruptionBudget list. A stale generation is unknown. Headroom does not guarantee eviction for a specific pod. |
| Recovery point selector | Prefers the youngest tested snapshot satisfying all time limits in minutes. |
| Access recertification | Supply booleans for active, assigned owner and reviewed, plus expiry or null. Use the same time units throughout. |
| Network denial trends | Uses aggregate counts, percentage points and a minimum count per window. Insufficient data never produces a stable verdict. |
| Subscription usage estimate | One base charge per tenant plus overage above the included quantity. One currency and period, no taxes, invoicing or payments. |
| VM fleet headroom | Reserve a fraction of total resources before subtracting used capacity. Lost-host headroom excludes relocation of existing workloads. |

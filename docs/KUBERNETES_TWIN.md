# Rehearse recovery with Kubernetes inventory

The adapter replaces the original free host capacities in an
[incident twin](INCIDENT_TWIN.md) with a point-in-time estimate. It then
runs the same four local agents and timeline. It never changes a workload.

Use Node 22 or later with the agent SDK dependencies installed. For current
inventory, use a trusted kubectl binary and kubeconfig with permission to
list nodes and list pods across namespaces. Use a dedicated read-only
identity. No Secret access is needed. The two lists are concurrent reads,
not an atomic cluster snapshot. Repeat after significant scheduling changes.

## Map the sites

Copy [the mapping](../scripts/kubernetes-twin.map.json) and replace the
example names with exact Kubernetes node names. Map every site and every
original host in order. A host event for primary index 1 still affects
the second listed node if the first disappears. Assign a node only once.
Both sites must be in the selected cluster. Unmapped nodes are ignored.

Review the template's replica requests, recovery timing, access review,
network assumptions, evidence ages, events and proposed additions.
Inventory replaces only the original host capacities. Additions are
hypothetical. The CLI does not provision them or validate their existence.

## Run from the repository root

For a live read, substitute a real context and edited map.

```sh
node scripts/kubernetes-twin.mjs scripts/incident-twin.example.json \
  scripts/kubernetes-twin.map.json --context my-lab
```

For offline work use complete exports from the same cluster and time window.
Treat exported Pod JSON as sensitive because it may include environment
values and application configuration. Keep exports private and out of Git.
Use the actual inventory age when preparing the template. The tool cannot
infer when an exported file was captured.

```sh
node scripts/kubernetes-twin.mjs scripts/incident-twin.example.json \
  scripts/kubernetes-twin.map.json --files nodes.json pods.json --minimize
```

The files correspond to `kubectl get nodes -o json` and
`kubectl get pods --all-namespaces -o json`. Each list is limited to
64 MiB. A continuation token is rejected. A namespace-filtered export
can overstate available resources. The file reader cannot detect that.

## Interpret the estimate

- The audit shows mapped indices, active pod counts and modeled capacities.
  Missing, draining, unready and hard-tainted nodes contribute zero. A map
  with no matching node is rejected. Missing nodes can also indicate typos.
- The adapter subtracts assigned nonterminal pod requests from allocatable
  CPU, memory and NVIDIA GPU counts. It includes initialization peaks,
  restartable sidecars, pod overhead, pod-level requests and reported
  resource allocations. It rounds remaining CPU and MiB down. The CPU
  passed to the council is also capped by remaining pod slots times the
  replica's CPU request. Each new replica is assumed to consume one pod.
- Unassigned pods appear in the pending count and compete for future
  resources outside the model. Existing usage above requests, affinity,
  topology spread, volumes, GPU sharing, MIG profiles, dynamic resource
  allocation and actual network reachability require separate checks.
  Only whole nvidia.com/gpu devices are modeled. Unsupported resource
  quantity formats stop the run.
- The report follows the incident twin format. Append `--minimize` to
  search the proposed additions. Exit 0 means the proposed timeline has
  coverage, 1 means a gap remains and 2 means collection or simulation
  failed. A successful simulation does not guarantee scheduler placement.

Run `node --test scripts/kubernetes-twin.test.mjs` to exercise offline
fixtures and a stand-in kubectl executable without a live cluster.

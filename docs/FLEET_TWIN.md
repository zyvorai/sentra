# Rehearse recovery across Kubernetes clusters

Use the fleet twin when recovery sites operate in separate clusters.
It runs the same four local incident agents for the scheduled timeline,
then repeats that timeline with each cluster and each failure zone
unavailable for the entire exercise. Each case is independent. No
workloads move and the tool does not change cluster state.

## Current inventory

Use Node 22 or later and install the agent SDK dependencies. Copy the
[example fleet](../scripts/fleet-twin.example.json) and replace the context
and host names. Follow the [Kubernetes inventory guide](KUBERNETES_TWIN.md)
for permissions and capacity assumptions. Each context needs read access to
nodes and all namespaces' pods. Use a trusted kubectl and kubeconfig.

```sh
node scripts/fleet-twin.mjs scripts/incident-twin.example.json fleet.json --live
```

Live collection requires the explicit flag. Sites are read sequentially,
and each site's node and pod lists are requested concurrently. The
collection interval must fit maxSkewSec. The oldest collection start must
fit maxAgeSec at the end of collection. These checks limit timing drift
but do not produce an atomic view of the fleet.

## Offline inventory

Omit the flag for exported data. Supply both files for every site and use
the actual UTC capture time of the older list with millisecond precision.
The following is a shape example. Historical timestamps will be rejected
when outside the configured freshness window.

```json
{
  "maxAgeSec": 300,
  "maxSkewSec": 90,
  "sites": [
    {
      "target": "primary",
      "hosts": ["worker-0", "worker-1"],
      "nodes": "east/nodes.json",
      "pods": "east/pods.json",
      "capturedAt": "2026-12-21T10:00:00.000Z"
    },
    {
      "target": "reserve",
      "hosts": ["worker-0", "worker-1", "worker-2"],
      "nodes": "west/nodes.json",
      "pods": "west/pods.json",
      "capturedAt": "2026-12-21T10:00:04.000Z"
    }
  ],
  "additionZones": ["zone-b"]
}
```

Paths are relative to the fleet file. Keep exports private. Pod objects may
include sensitive environment values. Neither capture time nor export
completeness can be authenticated by the reader. Max age is capped at one
day. Set recovery evidence ages in the scenario independently of inventory
freshness. The report includes aggregate capacities and zone names.

## Topology and constraints

- Map two to five sites, one per cluster. Names such as worker-0 can
  repeat across clusters. Host order within a site fixes event indices.
- Every listed node needs a UID. Repeated UIDs across all node lists
  stop the run, which catches overlapping inventories even with different
  context aliases. This cannot detect disjoint partial exports or shared
  physical hardware behind distinct Kubernetes nodes.
- Each mapped node present in inventory needs a topology.kubernetes.io/zone
  label. Equal zone strings across contexts represent one shared failure
  domain. Verify label conventions before comparing providers. A missing
  host retains its position with zero capacity.
- Supply one zone per hypothetical host, in the order of additions.
  Include an empty array when there are none. Up to sixteen zones are
  supported. A zone failure removes proposed capacity there as well as
  original nodes. A cluster loss makes its entire site unreachable.
- The original [readiness rules](INCIDENT_TWIN.md) still apply, including
  spare capacity for a further host failure after the modeled outage.

## Interpret the report

The scheduled section contains the ordinary timeline. Cases are ordered
by proposed minutes without a supported site, then by longest such gap.
Compare baseline and proposed results within a case. Single-choice minutes
indicate dependence on just one acceptable site. Segments use half-open
minute ranges and a null target marks a gap.

The planner selects the acceptable site that remains usable longest,
breaking ties in scenario order. This minimizes site switches within
each continuous block of supported intervals. After a gap the next
selection starts a new block. Recommendations assume full knowledge of
the exercise and do not simulate restore progress, switching cost, or
application downtime.

Exit 0 requires proposed coverage for the scheduled scenario and every
single failure case. Exit 1 means at least one gap remains. Exit 2 means
input, collection or simulation failed. No partial pass is issued if a
cluster cannot be read.

Run the fleet tests with `node --test scripts/fleet-twin.test.mjs`.

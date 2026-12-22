# Place GPU jobs across Merion hosts

`sentra-place` consumes a JSON snapshot in the shape of
[Gryvia Pool records](https://github.com/zyvorai/zyvor-gryvia/blob/bb4728b/services/capacity/placement.py).
It runs the selection locally. See [live inventory](#live-inventory) to collect the snapshot from APIs. Each selected Merion runtime admits its own
verified requests through the [GPU queue](GPU_QUEUE.md). FluxVM makes the
final allocation. This does not call a Gryvia scheduling service, acquire a
Kubernetes lease or guarantee simultaneous startup.

## Configure the three inputs

Use a trusted operator account. Never take the routes file, inventory or
token environment from a tenant. Each route must refer to one distinct
Merion runtime backed by one FluxVM host with a homogeneous pool of
dedicated devices. The runtime selects by count, so it cannot enforce
a GPU model or memory class on a mixed host. Never advertise a device
that Kubernetes or another allocator can independently assign.

**routes.json** maps operator-selected aliases to origins. Use HTTPS.
IPv4 loopback HTTP is supported for local testing. Set the corresponding
SENTRA_SITE_EAST_TOKEN and SENTRA_SITE_WEST_TOKEN in the environment.
Use credentials that can read deployments and sessions and submit
verified jobs. The global agent token is not used.

```json
{
  "EAST": {"cluster":"east","node":"gpu-01","url":"https://east.example.org"},
  "WEST": {"cluster":"west","node":"gpu-02","url":"https://west.example.org"}
}
```

**pools.json** contains one record per host, with available devices after
existing claims. Replace the sample values with fresh observations.
The zero timestamps below intentionally prevent dispatch. Use Unix epoch
seconds, per-device memory in MiB, estimated watts and integer rates in
the same currency and time unit across all hosts. A missing ready flag
defaults to true as in Gryvia. Supply it explicitly when collecting data.

```json
[
  {"cluster":"east","node":"gpu-01","resource":"nvidia.com/gpu","available":2,
   "memory_mib":40960,"isolation":"dedicated","rate":10,"watts":300,"observed":0,"ready":true},
  {"cluster":"west","node":"gpu-02","resource":"nvidia.com/gpu","available":4,
   "memory_mib":81920,"isolation":"dedicated","rate":15,"watts":350,"observed":0,"ready":true}
]
```

**jobs.json** contains 1–256 jobs. Each job specifies permitted clusters,
a whole-device resource, exact deployed count, minimum per-device memory
and maximum combined rate. Replace the example digest with the trusted
deployment digest and use a fresh request ID for each job. The same agent
must have the same deployment digest across the batch.

```json
[
  {
    "clusters":["east","west"],"resource":"nvidia.com/gpu",
    "count":2,"memory_mib":32000,"max_rate":30,
    "request":{"agent":"inference","request_id":"evaluation-37",
      "user_id":"alice","ttl_seconds":900,"input":{"part":1},
      "expected_digest_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
  }
]
```

## Review before dispatch

```sh
sentra-place jobs.json pools.json routes.json --max-age 30
```

The preview makes no network calls. Jobs alternate between owners. Each
job consumes simulated capacity on a single eligible host. Candidates sort
by combined rate, estimated power, remaining devices, then cluster and node.
Shared and MIG pools are excluded. The greedy order can block a batch even
when another ordering would fit. Blocked jobs include counts by first
exclusion reason. Only a complete plan yields a pin.

The pin covers job content, route configuration, freshness policy and
assignments including estimates. It is a review checksum, not a signature.
Keep job files, receipts, state directory and pins private. Each input
file is limited to 1 MiB. Use the reviewed pin for one admission pass.

```sh
sentra-place jobs.json pools.json routes.json --max-age 30 \
  --confirm "$REVIEWED_PIN" --state ./evaluation-37
```

The first confirmed run recomputes the plan before contacting any runtime.
All selected hosts are checked before creating sessions. The client checks
freshness again before each submission. The age limit is 1–300 seconds.
A changed deployment, stale inventory, increased estimated rate or watts,
or missing capacity can stop admission. Multiple hosts do not commit as one
transaction. Already accepted jobs keep running.

Resume with fresh inventory, the same pin, state directory, jobs, routes
and principals. Existing assignments are fixed even if another host is
cheaper. Only pending jobs need available capacity. The original placement
and per-site journals must stay together. Request IDs are local to each
runtime. Never switch state directories or reroute uncertain submissions.
Inspect runtime history before retrying any ambiguous failure.

Exit 0 means a complete plan or admission, 1 means blocked or incomplete,
and 2 means invalid input, changed plan, access or storage failure.
The Python equivalents are `sentra_placement.plan` and
`sentra_placement.dispatch`. The latter requires pin and directory keywords.

## Live inventory

Use `--live` to replace the manually prepared pools.json with a mapping of
trusted inventory services. The CLI reads Gryvia's `GET /api/pools` and
each host's sentrad `GET /api/ai/gpus`. It makes no inventory writes.
Without this flag the preview remains fully offline.

Use the same jobs.json and routes.json as above. In sources.json each
gateway represents a cluster and each host key matches a Merion route.
Use Gryvia GPU node **object names** for the node fields in routes.json.
Configure one sentrad origin per physical host, paired with the Merion
runtime that uses that host. The responses do not prove host identity.
The operator is responsible for correct pairing and exclusive device ownership.

```json
{
  "gateways": {
    "EAST": {"cluster":"east","url":"https://gryvia-east.example.org"},
    "WEST": {"cluster":"west","url":"https://gryvia-west.example.org"}
  },
  "hosts": {
    "EAST": {"gateway":"EAST","pool":"east-dedicated","url":"https://sentrad-east.example.org","rate":10,"watts":300},
    "WEST": {"gateway":"WEST","pool":"west-dedicated","url":"https://sentrad-west.example.org","rate":15,"watts":350}
  }
}
```

Configure distinct bearer credentials in the environment. For this example
use SENTRA_GRYVIA_EAST_TOKEN and SENTRA_GRYVIA_WEST_TOKEN for complete
pool visibility, SENTRA_SENTRAD_EAST_TOKEN and SENTRA_SENTRAD_WEST_TOKEN
for host inventory, and the existing SENTRA_SITE_EAST_TOKEN and
SENTRA_SITE_WEST_TOKEN for Merion admission. Inventory credentials are
required even for preview. Use trusted operator-controlled files only.
Changing the source URLs can direct those credentials to another server.
Use HTTPS except for local testing on 127.0.0.1. Redirects are rejected.

```sh
sentra-place jobs.json sources.json routes.json --live
sentra-place jobs.json sources.json routes.json --live \
  --confirm "$REVIEWED_PIN" --state ./live-evaluation-37
```

The preview reads both inventory APIs but does not contact Merion. The
pin includes the source configuration. Confirming collects inventory
again and rechecks the selected pool and all its hosts before each new
session request. The queue stops if the check fails. Reuse the original
pin and directory for recovery. Large batches can exceed the freshness
window or the gateway's request rate. Use smaller batches with distinct
request IDs. The Python entry point is sentra_placement.place_live.

### Supported inventory

- Use dedicated, unrestricted pools with explicit sharingRatio 1 and
  overcommit none, no sharing policy, and at most one virtual GPU per
  card. Include all nodes of each selected pool. Overlapping visible pools,
  inconsistent physical counts and reported vGPU claims block collection.
- Only homogeneous NVIDIA hosts with reported VRAM and one PCI function
  per IOMMU group are accepted. A device contributes capacity only if
  its driver is vfio-pci, its group is VFIO-bound and unheld, and sentrad
  reports no deployment allocation. Missing host inventory fails closed.
  The adapter does not bind devices or infer capacity from utilization.
- Rate and watts remain operator estimates. The observation time starts
  at collection, not at the last Kubernetes reconciliation. Neither API
  supplies an atomic cross-service snapshot. Do not expose these GPUs
  to a competing allocator. FluxVM still decides whether a request can run.

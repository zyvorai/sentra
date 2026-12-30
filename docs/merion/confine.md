# Host confinement (FluxVM eBPF)

Merion treats the guest as untrusted the moment it reads a page (or a PDF).
**Enforcement is on the host** — FluxVM TC/eBPF on the sandbox veth — never
inside guest Chromium. PacketWolf / netevd are optional observers, not required.

## Use-case cells: deny everything

A one-click use case needs no IP networking (the host reaches the cell over vsock), so its cell gets
`confine::deny_all_policy`: `default_allow: false` and nothing allowed, applied by the host before any guest work. It
needs no gateway, so it does not depend on the guest having booted or having a route. If the policy cannot be applied
the run fails closed (502) and the cell is deleted. Before this, the policy was skipped silently whenever the gateway
could not be found, and the cell ran under FluxVM's default-allow policy.

The `egress_connects: 0` a run reports counts connections that went **through the egress broker**. It shows the cell
did not use the broker; the host policy above is what stops it using anything else.

## Policy Merion posts (agent sessions)

Agent-runtime `confine::strict_policy` → `POST /v1/vms/{id}/network/policy`:

| Field | Merion use |
|---|---|
| `default_allow: false` | Deny by default |
| `allow_cidrs` | Gateway only (`/32` or `/128`) |
| `allow_ports` | Broker + optional CONNECT proxy (`tcp/…`) |
| `deny_udp: true` | Kill WebRTC / QUIC / STUN (DHCP still allowed) |
| `deny_cidrs` | Metadata + public recursive DNS (8.8.8.8, 1.1.1.1, …) |
| `allow_fqdns` | Resolved into allow CIDRs from signed policy hosts |
| `labels` | `merion.zyvor.dev/session=…`, `role=browser`, … |

## Proof surfaces

| Proof | Source |
|---|---|
| Journal | agent-runtime audit — `egress.connect`; with `ZYVOR_AGENT_NET_WATCH_SECS`, `net.drop` and `net.coverage` |
| Cockpit | `egress_connects`, optional `drop_reasons` |
| Freeze | On deny trip / demo CONNECT > 0 → `POST …/freeze`, `agent_paused_reason: ebpf_deny` |
| Drop label | FluxVM reason `udp-deny` (code 12) when dataplane attached |

## Network drops in the journal

Off by default. With `ZYVOR_AGENT_NET_WATCH_SECS=<seconds>` (at least 5) the runtime reads
`GET /v1/vms/{id}/network/drop-reasons` for running confined sessions on that interval, and once more before a sandbox
is hibernated or deleted. It only records: nothing is alerted, frozen or stopped.

| Row | Meaning |
|---|---|
| `net.drop` | Packets gained since the last read for one destination, port, protocol and reason. `verdict: audit` means the packet was let through. At most 20 destination rows per read and 200 per session; the rest are summed in `overflow` rows |
| `net.coverage` | `started`, `failed` (the counters could not be read) or `stopped`. A quiet run has `started` and `stopped` and no `net.drop`. No `net.coverage` row means the session was not monitored |

Every row has `observed: "host"`. The session page shows them on its timeline, and OCSF export carries them like any
journal row. Recordings mask the destination, and OTLP does not send it.

Limits:

- Counters are read periodically. A sandbox that dies, or is removed by something other than the runtime, loses what
  came after the last read.
- The counters are held in bounded maps in FluxVM, so a flood can push entries out. A total that goes backwards is
  counted as new, so the figures are approximate.
- A runtime restart forgets the last totals, so the next read reports the cell's running totals again.
- Only the sandbox's IP interface is covered. There are addresses, not DNS names, and nothing about processes or files
  inside the guest.
- **Not verified on a real host.** It has been tested against a stub FluxVM. How often a normal boot is dropped, what a
  policy reapply does to the counters, and the cost of a read are not measured.

## Soft / not this cut

- Full `cgroup/connect` proxy-or-die LSM (gateway+ports already pin L4)  
- Guest DNS pin BPF beyond deny-list + FQDN→CIDR resolve  
- PacketWolf process attribution UX  

FluxVM: `VmNetworkPolicy.deny_udp` · [FEATURES.md](https://github.com/zyvorai/fluxvm/blob/main/FEATURES.md)  
Sentra client mirror: `backend/crates/fluxvm-client` `deny_udp` field.

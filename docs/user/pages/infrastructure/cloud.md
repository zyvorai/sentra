# Cloud

## Purpose

Cloud — read-only facts about where this host runs and whether it can start FluxVM microVMs there. It shows the same preflight as `sentractl cloud check` (one detection code path), plus the MTU of the default route and whether the metadata guard rule is loaded.

## When to use it

- Before putting agents on a new cloud instance: is `/dev/kvm` there, and if not, what the provider documents to fix it
- To see at a glance whether a host is spot or preemptible capacity
- To check that the metadata guard (`scripts/cloud/imds-guard.sh`) is active on a host that runs FluxVM guests
- To compare hosts when peers are registered under Federation

## How to get there

- Route / id: `/app/cloud`
- Nav: **Infrastructure → Cloud**

## Operate from the console (UX)

1. A headline says **Ready for FluxVM**, **Ready, with warnings**, **Metadata unreachable**, **Not a cloud host** or **KVM missing** (KVM missing outranks the rest).
2. Condition boxes explain each problem in words and carry the remediation text from the failed check (provider documentation, with the date it was read).
3. **Host facts**: provider, region, zone, instance type, instance id, capacity (spot or not), KVM, time sync, MTU, metadata guard. A field that was not reported says so (for example "Not a cloud host" or "Not reported (metadata unreachable)"); nothing is guessed.
4. **Preflight**: a strip of one cell per check (glyph and word, never colour alone) with a text summary above it. The strip is one tab stop: arrow keys, Home and End move between cells and the readout below speaks the selected check with its fix. The full list follows.
5. **Federated hosts** appear only when peers are registered: each answers for itself; a peer that is down, refuses the token or runs a version without this page shows why instead of a card of facts.

Read-only. The only network request is the instance metadata request the check already makes (none on a host that is not a recognised cloud); no cloud API is called and no credential is read. **Refresh** re-reads, at most once every 5 seconds; answers are cached for 30 seconds. The guard shows **Unknown** when sentrad cannot read nftables (it needs `CAP_NET_ADMIN`), and **Active** means the table holds the drop rule, not that traffic was tested.

API: `GET /api/cloud` and `GET /api/cloud/hosts` (read role).

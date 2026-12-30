# Design: behaviour monitoring of sandboxes (eBPF)

Status: **proposal.** Slice 1 is built and tested against a stub FluxVM only, off by default: see
[Network drops in the journal](../confine.md#network-drops-in-the-journal). The rest is not built. The sections below
describe the code as it was before slice 1. Part of [#799](https://github.com/zyvorai/sentra/issues/799).

This note comes from reading the code in `zyvorai/sentra`, `zyvorai/zyvor-fluxvm` and `zyvorai/zyvor-kavach`. Nothing was
built or run, so statements about runtime behaviour are readings of the source, not test results.

## The limit that shapes everything

The shipped agent templates (`browser-agent`, `node22-agent`) use `backend: qemu`: each sandbox is a VM with **its own
kernel**. An eBPF program on the host runs in the host kernel. It does not see a guest `execve`, `open`, `connect` to
loopback, process tree, path, command line or uid. Those are handled entirely inside the guest and never become host
events. From the host the whole guest is one VMM process with some threads.

So "eBPF process and file monitoring inside FluxVM sandboxes" and "no agent in the guest" cannot both hold for microVM
sandboxes. Reading guest memory from the host (VM introspection) is the other theoretical route. It needs per-kernel
knowledge, does not work on confidential VMs by design, and is not proposed.

FluxVM also has sandboxes that share the host kernel (native containers, `procbox`). Host probes **can** see processes
and files there. Sentra's templates do not use them, so this note does not plan around them.

## What is observable, and what it is worth

| Signal | Where it is collected | What it shows | Who can falsify or hide it |
|---|---|---|---|
| Packets on the sandbox TAP | Host (FluxVM TC/eBPF) | Addresses, ports, protocol, verdict, drop reason, packet and byte counts | The guest cannot bypass the hook for traffic on that interface. It chooses what to send, so it can add noise and, in LRU maps, push older entries out |
| Brokered and proxied requests | Host (agent-runtime) | Method and host, decision | Not the guest. Already journaled as `egress.connect` |
| VMM process activity | Host | What QEMU and its helpers execute, open and connect to | Not the guest. This detects a **VM escape or VMM compromise**, not agent behaviour |
| Shared volumes (virtiofs) | Host | Host-side file operations made for the guest, on shared paths only | Not the guest, but it says nothing about which guest process did it |
| Guest disk I/O, KVM exits, CPU | Host | Block offsets and volume, resource use | Coarse. No file names |
| Exec, open, connect inside the guest | **Guest** | Processes, paths, arguments | Anyone who gets guest root, or a guest kernel bug. Absence of events proves nothing |

Two labels should follow every event into the journal and console: **host-observed** and **guest-reported**. A
guest-reported event is useful for detection and triage. It must never be the only thing that lets something through, and
a quiet guest sensor must never be shown as "clean".

vsock (the host's channel to the guest agent) is not IP traffic, so the TC hook does not see it.

## What exists today

**FluxVM**
- Per-VM network policy on the host, with `deny_udp`, plus `GET /v1/vms/{id}/network/flows`, `.../network/drop-reasons`
  and `.../network/drops`. Flows and drop reasons are LRU maps of counters (16384 and 32768 entries per loaded
  program). These need the `ebpf` or `cilium` dataplane mode.
- `freeze`/`thaw` of a VM through its host cgroup.
- `VM Flight Recorder` (`fluxvm_intelligence.bpf.c`): KVM, scheduler and block I/O telemetry keyed by VMM process. It
  does not inspect guest memory.
- A QEMU cgroup egress and device guard.
- File change sets (`/v1/sandboxes/{id}/baseline`, `/changes`) and per-exec Landlock and seccomp policy. Both run
  **through or inside the guest**.
- eBPF cgroup and LSM programs for containers *inside* a Pod VM. They enforce inside a guest; they are not host
  monitoring of an agent sandbox.
- An audit log and merged event feed of control-plane changes, not of guest behaviour.
- A userspace network observer (`fluxvm-netobs`). Whether it can be fed by the Linux TAP path was not established.

**Sentra**
- The hash-chained journal (`agent-runtime/src/audit.rs`), with OCSF, OTLP, recording and evidence exports. This is the
  timeline that new events should join.
- `strict` confinement and the deny-all policy for use-case cells.
- `GET` of drop reasons in the session cockpit view, read live and not stored. A failed read is shown as an empty list.
- `attribute.sh`: names the guest program behind a brokered connection. It trusts the guest kernel and says so.
- `inner_container: strict`: the worker runs unprivileged with a seccomp filter (x86_64 only, off by default).
- `sentra_behavior.py`: a client-side `bpftrace` sampler that counts exec, open and connect for one cgroup in the
  workload's kernel, with reviewed cancellation. It is not part of the runtime or the journal.

**A gap found while checking.** `session_egress_connects` counts journal actions beginning `ebpf.`, and
[confine.md](../confine.md) lists `ebpf.*` as journal proof. No non-test code writes such a row. The host policy still
drops the packets, but a drop is not recorded in the journal and does not trigger the freeze in the use-case path. Drop
counters also disappear with the VM.

## Can the Kavach sensors be reused?

`zyvor-kavach/bpf` has small observe-only CO-RE programs: exec with arguments, fork and exit, `openat`, IPv4 `connect`,
and privilege signals, each with a lost-event counter. Events carry a cgroup id.

| Use | Fit |
|---|---|
| On the FluxVM host, watching VMM cgroups | **Good.** Run Kavach on the host and consume its events. No code moves. An unexpected `execve` under a VM's cgroup is a strong signal |
| On the host, to see guest behaviour | **No.** Wrong kernel |
| Inside the guest | **Possible, with work.** Needs a guest kernel with BTF, a root loader, ring-buffer transport over the guest agent, and filtering in the kernel (the `openat` program reports every open). `openat2` and IPv6 connects are not covered. Guest image kernels were not checked |

FluxVM's host network programs are the better source for network events. Kavach's `connect` hook would see nothing of
guest traffic from the host.

### Licences

| Material | Declared licence |
|---|---|
| Sentra, FluxVM, Kavach repositories | `LicenseRef-Zyvor-Production-2.0`, same licence text, each with its own per-repository Free Use Addendum |
| Kavach `bpf/*.bpf.c` and header | SPDX header: Zyvor Production. Kernel `license` section: `"Dual BSD/GPL"` |
| FluxVM `bpf/*` | `GPL-2.0-only` |

- Calling another product's API moves no code and is what this note proposes first.
- Copying Kavach source into Sentra needs the copyright owner's decision: the Addenda are per repository, and the header
  and the kernel `license` string say different things.
- FluxVM's BPF files are GPL-2.0-only. Do not paste them into Sentra files under the Zyvor licence. If Sentra ever needs
  its own host program, write it fresh or keep it in FluxVM.
- Netra and PacketWolf were not assessed.

## Recommended first slice: journal the host's network evidence

Make the host-observed signal that already exists durable and visible. No new eBPF program, nothing in the guest, no new
way to reach a sandbox, and no expected FluxVM change.

1. For confined sessions, agent-runtime reads drop reasons on an interval, and once more **before** the sandbox is deleted
   on every teardown path.
2. It appends `net.drop` rows: destination, port, protocol, reason, packet count since the last read. Rows are aggregated
   and capped per read, with one overflow row, because the guest controls how much there is to report.
3. It appends `net.coverage` when monitoring starts, stops or fails. "Could not read" and "no drops" must differ.
4. The console shows these rows on the session timeline, marked host-observed.
5. It only records. No alert, freeze or stop yet.

Not named `ebpf.*` on purpose: the use-case path freezes a session on any `ebpf.` row. A guest that boots under deny-all
may well emit ordinary traffic that is dropped (DNS, NTP, service discovery), so that name could freeze healthy runs.
Measure the normal drop baseline on a real host first, then decide what is a violation.

Acceptance for the slice: a connection attempt from inside a confined sandbox to a non-allowed address appears in the
journal, including after the sandbox is gone; a host where drops cannot be read says so.

Known limits to document with it: counters are read periodically, so a VM that dies between reads loses the last interval; LRU
eviction can drop entries under a flood; only the sandbox's IP interface is covered; there are no DNS names, only
addresses. To verify during the build: whether re-applying a policy resets the counters, and what the drop-reason route
returns when the dataplane is not attached.

### Later slices

| Slice | Content | Depends on |
|---|---|---|
| 2 | Behaviour rules over host events, in the manifest and signed policy like `sequence`: `off`, `alert`, `freeze`. For example dropped-packet threshold, any attempt to a metadata address | Baseline from slice 1 |
| 3 | VMM watch on FluxVM hosts using Kavach events mapped from cgroup to sandbox | Kavach on the host |
| 4 | Optional guest sensor for process and file events, always marked guest-reported, loss and silence shown, unprivileged worker required | Guest kernel and image work; owner decision |

A policy language for process and file rules waits for slice 4. Rules over events that nothing collects would read as
protection.

## Must not weaken the sealed sandbox

- Collection is host pull. No new listener reachable from the guest and no new egress allowance.
- Telemetry is untrusted input: bounded, never executed, never interpreted as instructions by a model.
- A monitoring failure never loosens network policy. Whether it should stop a run is question 3.
- A guest sensor adds a privileged process inside the cell and more traffic on the guest-agent channel. It is opt-in.
- Addresses and, later, paths and arguments can be personal or secret data. Exports keep only allowlisted fields
  (`otlp.rs`), so each new field is a deliberate addition. Arguments are not exported.

## Performance

Nothing has been measured. Slice 1 adds no per-packet work beyond what confinement already does. FluxVM reads the maps
with `bpftool`, so the cost per read and per sandbox needs measuring at realistic density before picking the interval.

## Decisions for you

1. **Is host-only network evidence an acceptable first delivery**, given that the issue asks for process and file events
   too? *Recommendation: yes.*
2. **Is an opt-in guest sensor acceptable at all**, knowing its events are only as trustworthy as the guest kernel?
   *Recommendation: yes, later, labelled, never a gate for allowing anything.*
3. **If monitoring cannot be established, should the run fail?** *Recommendation: record it and continue for now; offer
   `required` with the rules in slice 2.*
4. **May destination addresses leave the host** in OCSF, OTLP, recordings and evidence packs? *Recommendation: OCSF and
   recordings yes, others not until asked.*
5. **Kavach: integrate as a service, or copy the sensors?** *Recommendation: integrate; also decide which licence the
   Kavach BPF files are meant to carry.*
6. **Do confidential sandboxes need more than host network evidence?** A guest sensor would report over the host channel, which
   some guest checks already cannot use on a confidential cell (`binary_id.rs`).
7. **Must the macOS (`vz`) backend be covered?** It has no host eBPF. *Recommendation: no, and say so in the console.*

# Local machines and reviewed branch selection

Install with `python -m pip install ./sdk/agent-runtime-python` from the repo
root. There are two independent workflows. The local machine driver is a
Linux x86-64 developer preview for trusted operators. Agent branch review
uses the existing Merion API and its authorization and audit controls.
A local QEMU machine does not inherit those controls.

## Run a local agent environment

Install QEMU system x86 with user networking, qemu-img and SeaBIOS.
Use a trusted, bootable raw Linux disk with BIOS boot, virtio storage,
DHCP, qemu-guest-agent and iproute2. The guest agent must allow guest-exec.
Use a private directory on a local filesystem with short Unix socket paths.
QEMU uses KVM when available and otherwise falls back to software emulation.

Copy the example [Sentrafile](Sentrafile) to the current directory and edit
its JSON. Version 1 accepts 1–64 CPUs, 256–262144 MiB RAM, network off or
restricted, up to 32 distinct TCP ports, and GPU off or virgl. Use an empty
port list with networking off. The raw image is an explicit argument to
keep host paths out of portable configuration.

```sh
sentra-machine create lab linux.raw --spec Sentrafile
sentra-machine start lab
sentra-machine status lab
sentra-machine exec lab /usr/bin/uname -a
sentra-machine ports lab
sentra-machine ports lab --watch
```

Wait for the guest agent before exec or port discovery. Guest commands
typically run as root. A timeout does not cancel a guest command.
Restricted mode uses QEMU user networking with restrict=on. Watch polls
IPv4 TCP sockets every two seconds and forwards allowlisted listeners
on the default guest address or all interfaces to the same port on
127.0.0.1. Ctrl-C removes forwards owned by the watcher. Use a single
watcher. A collision is an error. Use --publish for a one-shot mapping
that lasts until VM exit. Other local users can reach loopback ports.
Treat guest services as untrusted and require application authentication.

The SDK embeds the controller in Python and launches a separate QEMU process.

```python
from sentra_machine import Machine

vm = Machine("lab")
print(vm.exec(["/usr/bin/id"]))
vm.checkpoint("ready")
print(vm.history())
vm.rewind("ready")
```

## Rewind and transfer

```sh
sentra-machine checkpoint lab before
sentra-machine history lab
sentra-machine rewind lab '~0'
sentra-machine stop lab
# Wait for the guest to shut down and its monitor socket to disappear.
digest=$(sentra-machine export lab lab.sentra)
sentra-machine transfer lab.sentra "$digest" otherhost recovered
# On otherhost
sentra-machine start recovered --checkpoint before
```

History is chronological. ~0 selects the newest checkpoint, ~1 its
predecessor. Rewind replaces current memory and disk state. Stop watchers
first. Rewind cannot undo external actions. Stop requests ACPI shutdown.
Poweroff immediately terminates QEMU and may lose guest writes.

Transfer streams the offline bundle through SSH to an installed
sentra-machine on a trusted, known host. Configure SSH aliases and
noninteractive authentication first. The destination is a new directory
under the remote login directory. No source data is deleted. For manual
transport use `sentra-machine import recovered lab.sentra DIGEST`.

The format is a single bounded JSON line followed by a standalone qcow2
disk including internal RAM snapshots. The default import limit is 128 GiB.
Supply a SHA-256 from a trusted channel. Integrity checking cannot make an
untrusted image safe. Bundles can contain credentials and memory. Encrypt
them at rest. Match QEMU version, machine type, CPU features, acceleration
and device configuration across hosts. Verify the destination before
retiring the source. This is offline transfer with explicit restore.

## Desktop and graphics

Install noVNC assets at /usr/share/novnc and websockify on PATH. Run
`sentra-machine desktop lab --port 6080`. Use the temporary VNC password
printed in that terminal. Ctrl-C stops the loopback browser proxy.
Keep the terminal private. A guest graphical environment is required.

Set gpu to virgl before creation for virtio-vga-gl with headless EGL.
Install the QEMU OpenGL modules and guest Mesa drivers and grant the
operator access to a render node. This is graphics acceleration only.
CUDA, device passthrough and VirGL RAM checkpoints are unsupported.

## Compare and approve a branch

Use a fork-enabled Merion host and the Python Client from the README.
The parent must be running and eligible for a live fork. Supply real UUIDs.
Forks consume the owner's budget. Each fork has its own sequence number.
Review the sequence and the proposed paths and side effects before choosing.

```python
from sentra_experiments import fork_trials, review_branches, promote_branch

trials = fork_trials(client, parent, ["Try a smaller patch", "Try a refactor"], confirm=True)
if any(t["state"] != "submitted" for t in trials):
    raise RuntimeError(trials)
children = [t["session_id"] for t in trials]
# After agents have submitted speculative changes
review = review_branches(client, parent, children)
print(review)
```

Choose the child and pending changeset approval UUID explicitly after
reviewing the report. Keep review data private. By default the call
only plans. For an authorized decision use the following call.

```python
receipt = promote_branch(client, parent, review, winner, approval_id,
                         confirm=True, discard_others=True)
print(receipt)
```

This approves one changeset in its original session. It does not copy
guest state into the parent or deploy code. Egress and other approvals
are excluded. Changed reports require a new review. Omit discard_others
to retain all siblings. Cancellation is best effort after approval.
Inspect unconfirmed IDs or uncertain approval responses before retrying.

Run `python -m unittest discover` in this directory. The optional QEMU
test exercises a synthetic disk and the monitor over standard I/O.

## Recover into a separate local branch

Use this when you want to try an earlier state without rewinding the parent.
Stop the source first and wait for its monitor socket to disappear. The
offline commands require qemu-img, Linux renameat2 and GNU cp. Provide
enough space for an independent disk copy if filesystem reflinks are unavailable.

```sh
sentra-machine inspect lab --verify
sentra-machine branch lab trial '~1' --keep 2 --dry-run
sentra-machine branch lab trial '~1' --keep 2
sentra-machine compare lab trial
sentra-machine start trial --checkpoint before
```

Replace `before` with the checkpoint name returned by branch. For a
disk-only checkpoint (`resumable=false`), use `sentra-machine start trial`
to cold boot from the restored disk. For a RAM checkpoint, use
`--checkpoint NAME` on the first start to resume the saved processes.
Starting again with that option will rewind subsequent changes.

Inspect lists snapshots oldest first. Verify runs a read-only qcow2
consistency check. Branch accepts a name or generation, where ~0 selects
the newest entry. The branch keeps only the selected checkpoint by default.
With --keep 2 it also keeps the immediately preceding entry if available.
Retention follows timestamp order, which may differ from causal ancestry
after rewinds. Check the selected name before creating a branch. An index
can change if another operator updates the source between calls.

The command checks the source, stages a standalone copy, restores its
active disk, removes omitted snapshots from that copy, verifies the
result and publishes a new directory without replacing an existing path.
The parent retains its full history. Omission does not securely erase
sensitive data. Guest IDs, credentials and in-memory secrets are copied.
Isolate the child and rotate identities before connecting external services.

Compare checks active guest-visible disk bytes and virtual size. It also
reports changed Sentrafile keys, checkpoint names unique to either side
and the right-minus-left allocated byte count. Equal names do not establish
equal RAM state. Shared filesystem extents can affect space accounting.
Both machines must be offline. Errors from qemu-img abort the comparison.

```python
source = Machine("lab")
print(source.inspect(verify=True))
preview = source.branch("trial2", "before", keep=2, dry_run=True)
print(preview)
child = source.branch("trial2", preview["checkpoint"], keep=2)
print(source.compare(Machine(child["destination"])))
```

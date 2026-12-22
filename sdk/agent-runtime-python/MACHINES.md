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

### Fork a checkpoint for parallel agents

Use a stopped, trusted source and a new group path under an existing
private directory. The first command only previews. Review the chosen
checkpoint, children, resource totals and budget. Set PLAN to the
plan_sha256 from that reviewed output before issuing the second command.

```sh
sentra-machine fanout lab trials before --count 4 --keep 2 --max-virtual-bytes 137438953472
sentra-machine fanout lab trials before --count 4 --keep 2 --max-virtual-bytes 137438953472 --expect "$PLAN"
sentra-machine inspect trials/worker-01 --verify
```

```python
source = Machine("lab")
proposal = source.fanout("experiments", "~0", 4, keep=2)
# After review, pass the previously saved plan digest.
group = source.fanout("experiments", "~0", 4, keep=2, expect=proposal["plan_sha256"])
```

- Select 2–32 workers. Each gets a standalone disk and the source
  Sentrafile. The operator must start workers separately. The vCPU and
  memory totals assume simultaneous use and exclude hypervisor overhead.
- The optional byte budget limits the sum of virtual disk capacities.
  An over-budget preview exits 1 and publication is refused. Physical
  space can differ due to snapshots, RAM, sparse files and shared extents.
  Check available storage separately.
- The plan binds the disk SHA-256, validated configuration, resolved
  paths, retention selection, budget and worker list. Hashing reads the
  complete disk file. Any change to those inputs requires another review.
- Sentra restores one staged copy, checks it, then copies that disk with
  reflinks when available. Each additional disk must pass qemu-img check
  and match the restored bytes. A single no-replace rename publishes
  the group. A failed copy leaves the destination unpublished. A host
  crash can leave a private .sentra-fanout- staging directory.
- Workers inherit guest identities, state and credentials. Use sanitized
  checkpoints and isolate workers until credentials and identities have
  been rotated. Do not resume a RAM checkpoint containing live external
  sessions in multiple workers.

## Interactive local machines

These commands use the local Linux driver. Preview and sync need Python 3
and QEMU Guest Agent with guest-exec enabled inside a trusted Linux guest.
Neither command needs host port forwarding. Use a private host terminal.

### Computer input and manual takeover

```sh
sentra-machine start lab --tablet
sentra-machine screenshot lab before.ppm
sentra-machine click lab 16384 16384
sentra-machine keys lab ctrl a
sentra-machine scroll lab -3
sentra-machine desktop lab
```

Use --tablet for absolute input and repeat the same flag when restoring
a RAM checkpoint taken with this device. The flag is a launch option and
is not stored in the template. Wait for the guest OS to detect the USB
tablet. Both axes range from 0 through 32767. Keys accepts QEMU qcodes
as a chord. Positive scroll moves up. Screenshots use binary PPM and
the CLI refuses to replace existing files.

Desktop takes an exclusive local lock for the duration of the noVNC
session. SDK input and screenshots fail while a person has the lock.
Stop the proxy with Ctrl-C to disconnect and return control. Agents should
wait for handback and inspect a fresh screenshot before continuing.
This is cooperative. It cannot suspend guest processes, direct QMP clients
or independent automation. Close sensitive windows before handback.

```python
from sentra_machine import Machine

machine = Machine("lab")
machine.computer.click(16384, 16384)
machine.computer.keys("ctrl", "a")
pixels = machine.computer.screenshot()
```

### Time-limited application preview

```sh
sentra-machine preview lab 3000 --ttl 300
```

Choose a guest port in the Sentrafile allowlist. Open the printed
loopback URL and use the temporary username and password. Ctrl-C stops
the gateway. The lifetime is 1–3600 seconds. Do not also publish the same
port with --watch or --publish as that creates a separate unauthenticated
path. No public URL or TLS termination is provided.

This is a basic static preview. Only GET requests are fetched from guest
loopback, without browser headers or automatic redirects. Use relative
links. HTML, text, JSON, CSS and selected raster images up to 256 KiB
are supported. The browser sandbox blocks scripts and forms. Login flows,
WebSockets, interactive SPAs and arbitrary upstream headers are unsupported.
The guest sees the request path and query. Keep secrets out of both.

### Review a workspace delta

```sh
sentra-machine sync lab push ./project src/main.py tests/test_main.py
sentra-machine sync lab push ./project src/main.py tests/test_main.py --apply
sentra-machine sync lab pull ./review results/report.txt --apply
```

Select 1–64 explicit paths under an existing local directory. The guest
root is /var/lib/sentra-workspace. File bytes travel via guest-exec input
or captured output. The guest helper runs with the guest agent's privileges.
The default is a hash comparison. Identical files are skipped. Missing
sources and conflicting destinations block the batch and return exit 1.
Review conflicts before adding --replace to allow changed destinations.
No deletions, permissions or executable bits are synchronized. New and
replaced files are private. Hidden paths, symlinks, hard links and files
over 64 KiB are rejected. Keep both roots quiescent. Writes are per file,
so after interruption review the delta again. Pull into a separate review
directory and inspect guest files before executing them.

### Review agent edits and export a Git patch

Use a running machine with QGA and Python 3, a local Git executable and an
existing host directory. Select the same relative paths for preview and export.
The host directory can be an ordinary folder outside a Git checkout.

```sh
sentra-machine review lab ./project src/main.py tests/test_main.py
sentra-machine review lab ./project src/main.py tests/test_main.py --preview
# Copy the review field from the JSON you inspected.
sentra-machine review lab ./project src/main.py tests/test_main.py \
  --expect "$REVIEW" --output agent.patch
git -C ./project apply --check ../agent.patch
```

The default JSON shows names, create/modify/unchanged states, both content
digests, the change count, patch SHA-256 and a review digest. Use --check
in CI for exit 3 on changes or 0 when unchanged. Errors are separate.
Only --preview includes the UTF-8 diff in JSON. It can contain secrets.
Keep previews and patches private and inspect untrusted text in a safe viewer.

The review digest covers all selected paths, both versions of every file
and the exact patch bytes. Changing even a matching file on both sides
invalidates export. The digest identifies a review and does not authenticate
its author. Use the value from your trusted review step. The command never
applies a patch. Choose a new output path outside the project. Existing
outputs and empty patches are refused. Verify patch_sha256 after transfer.

Select 1–64 visible regular UTF-8 files up to 64 KiB each. The same link
and path restrictions as sync apply. Missing guest files fail the whole
review. Deletion, binary data, permissions and executable changes are
excluded. Private temporary copies are used for Git diff. Avoid concurrent
writers because reads across files are sequential. Review again if the
checkout changes after export. Git apply --check tests applicability only.

In Python use machine.review(directory, files, preview=True) and pass the
returned review digest as expect together with output for a second call.

### Collect parallel workers into one Git patch

Use running local workers with QGA, Python 3 and a common starting tree.
Keep the host project at that starting revision. Sentra compares worker
bytes to this directory and cannot infer whether a difference came from
a host edit or a guest edit. Pause writers during review and export.

```sh
sentra-machine collect ./project main.py tests.py \
  --worker trials/worker-01 --worker trials/worker-02 --preview
```

An unchanged copy contributes no edit. Matching edits count once and
edits to separate files combine automatically. Distinct edits to the same
file produce a conflict, even if they touch different lines. Exit 3 means
there are unresolved files. No patch or review digest is issued. The
default report includes file digests and worker names. With --preview
the report also contains the competing full texts for unresolved files.
Keep this output private.

If workers disagree on main.py, choose a whole-file proposal by its
worker directory basename. Repeat --take once per disputed file.

```sh
sentra-machine collect ./project main.py tests.py \
  --worker trials/worker-01 --worker trials/worker-02 \
  --take main.py worker-02 --preview
# Set REVIEW to the review field from the resolved preview.
sentra-machine collect ./project main.py tests.py \
  --worker trials/worker-01 --worker trials/worker-02 \
  --take main.py worker-02 --expect "$REVIEW" --output team.patch
git -C ./project apply --check ../team.patch
```

The resolved preview shows the combined diff. Export repeats all reads
and checks the full selection, worker paths, host bytes, competing
proposals, choices and patch bytes. It creates a new private patch file
and never applies it. Empty patches cannot be exported.

Select 2–32 distinct machine directories with unique basenames. The
single-machine review limits apply, with at most 256 worker/file pairs.
Every worker must have each existing host file. For new files only,
workers without a copy abstain. Files absent everywhere are rejected.

```python
from sentra_machine import Machine
from sentra_review import collect

workers = [Machine("trials/worker-01"), Machine("trials/worker-02")]
report = collect(workers, "./project", ["main.py", "tests.py"], preview=True)
```

### Merge edits within a file using a verified baseline

Before agents start, synchronize the selected inputs. Stop concurrent
writers while capturing the starting tree. Include expected new paths
that are still absent everywhere. Run from outside the host project.

```sh
sentra-machine baseline ./project main.py tests.py \
  --worker trials/worker-01 --worker trials/worker-02 --output start.json
```

Capture compares every selected file against every worker. A mismatch
blocks creation. Store the returned sha256 separately as BASE_SHA. The
private snapshot includes complete file contents encoded in base64, so
keep it outside the project and worker directories and protect it like
the original source. Capture never replaces an existing file.

After the agents finish, pause writers again and use the same project,
workers and paths. The host can have changed since capture.

```sh
sentra-machine collect ./project main.py tests.py \
  --worker trials/worker-01 --worker trials/worker-02 \
  --base start.json "$BASE_SHA" --preview
# Set REVIEW to the review field from the inspected preview.
sentra-machine collect ./project main.py tests.py \
  --worker trials/worker-01 --worker trials/worker-02 \
  --base start.json "$BASE_SHA" --expect "$REVIEW" --output combined.patch
```

The collector skips workers matching the baseline. It starts with the
current host bytes and folds distinct proposals in worker name order
using Git's three-way text merge against the common original. The patch
is relative to the current host. A clean textual merge can still change
program behavior, so review and test it before applying.

Overlapping changes, divergent additions and worker edits to a file
deleted on the host can block export. No conflict markers are published.
With multiple proposals, --take FILE WORKER selects one worker's entire
proposal and discards all other worker edits for that file. It still
has to merge with the host. Resolve remaining conflicts separately
and review again. Guest deletion of a baseline file is unsupported.
Omit --base to retain whole-file comparison against the current host.

```python
from sentra_review import baseline, collect

receipt = baseline(workers, "./project", ["main.py"], "initial.json")
# Run the agents, then collect against the saved starting bytes.
report = collect(workers, "./project", ["main.py"],
                 base=("initial.json", receipt["sha256"]), preview=True)
```

### Publish and instantiate a local template

```sh
digest=$(sentra-machine template-publish ./catalog python@3.13 lab)
sentra-machine template-list ./catalog
sentra-machine template-create ./catalog python@3.13 lab-copy "$digest"
```

Publish only stopped, sanitized machines. Each version is an independent
.sentra bundle and can include guest memory, identity and secrets.
Use a private directory and retain the returned digest independently.
Publishing refuses to overwrite a version. Creating a machine verifies
the supplied digest and the bundle. The local catalog assumes
a trusted filesystem. See below for OCI transfer. Signatures are not included.

## Distribute a template through an OCI registry

The catalog stays on disk. ORAS handles remote authentication and transport.
Install the ORAS CLI for push and pull, then configure registry credentials
with `oras login`. The offline layout commands use only Python. Tested with
ORAS 1.2.0 and a local Distribution registry.

Use only a trusted, private registry and sanitized source images. A template
can include live credentials, saved RAM and recoverable disk data. Digest
verification detects content changes but cannot authenticate a publisher.
Obtain the expected pins through an independent trusted channel. Check
registry retention policies before relying on a digest for recovery.

### Publish and verify

```sh
bundle=$(sentra-machine template-publish ./catalog python@3.13 lab)
sentra-machine template-verify ./catalog python@3.13 "$bundle"
repo=registry.example.org/engineering/python
sentra-machine template-push ./catalog python@3.13 "$bundle" "$repo" v3.13
```

Verify streams the bundle, checks its header and standalone disk format,
and computes the deterministic OCI manifest digest. Push stages a private
layout in temporary storage, uploads it, then reads back the manifest by
digest. Allow room for one extra bundle. An existing remote tag may move.
A readback failure leaves publication uncertain. Inspect the registry before
retrying. A receipt contains the following fields.

| Field | Meaning |
| --- | --- |
| manifest | SHA-256 with the sha256 prefix, required by import and pull |
| bundle | Bare SHA-256 of the .sentra file used by template-create |
| bytes | Exact size of the bundle including its header |
| reference | Immutable repository reference returned by push |

### Pull and create

Set `manifest` to the verified manifest field and `bundle` to the corresponding
bare digest. Pull requires an explicit repository and a digest. A tag alone
cannot select what is installed.

```sh
sentra-machine template-pull ./cache python@3.13 "$repo" "$manifest"
sentra-machine template-create ./cache python@3.13 lab-copy "$bundle"
```

The importer accepts a single Sentra v1 layer in an OCI image manifest.
It reads the manifest before opening the layer and streams at most the
declared bundle plus one byte. Images are limited to 128 GiB of qcow2
file data. Only a verified version is published into the local catalog.
An existing local version is never replaced. Use a new version for changes.

### Offline handoff

```sh
sentra-machine template-export ./catalog python@3.13 "$bundle" ./portable
sentra-machine template-import ./cache python@offline ./portable "$manifest"
```

Copy the layout directory as a unit. The layout tag is template. Import
addresses the manifest and layer directly by digest and ignores tag names.
The same template yields the same manifest regardless of catalog name.
Match QEMU hardware settings and launch options such as --tablet when
restoring a RAM checkpoint on another host.

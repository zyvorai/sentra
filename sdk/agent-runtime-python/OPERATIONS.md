# Operator workflows

Install this SDK with Python 3.10 or newer. Use private, operator-owned
storage outside project checkouts, one directory per runtime and tenant.
Treat profiles, history, release evidence and project configuration as
trusted operator inputs. Review digests detect drift. They do not provide
user authentication. Preserve runtime authorization and isolation.

## Supervise one escalation

Use the original arguments and approved preview from [routing](ROUTING.md).

```python
from sentra_supervisor import Recovery

worker = Recovery("/var/lib/sentra/operator/recovery")
job = worker.run(client, *args, **policy, expect=preview["review"],
                 max_polls=20, interval=1)
print(job["state"], job["reason"])
```

Run again with the same approved arguments after restart. Only a reviewed
single escalation is possible. The journal stores identifiers, retry
receipt, policy digest, transition reasons and poll counts. It omits the
task, output and credentials. Polling backs off to 60 seconds. Passing a
threading event as stop pauses supervision without cancelling a session.

Inspect `worker.history(receipt["session_id"])` before intervention. For
poll-limit or read-error, call `worker.decide(job["source"],
revision=job["revision"], action="resume")` and run again. Use action
`stop` to close review. A reserved state after a crash or unconfirmed
delivery needs investigation. After the writer exits, call
`worker.reconcile(client, *args, revision=job["revision"], **policy)`.
It can adopt a matching existing retry and cannot create one. A new task
or a manual replay requires separate operator review.

## Project and team operations

```python
from sentra_project_control import Project

project = Project("/var/lib/sentra/operator/projects", "billing")
team = dict(leader="planner", user_id="alex",
            deployments={"planner": "a"*64, "tester": "b"*64},
            routes={"planner": ["tester"], "tester": ["planner"]},
            max_sessions=6)
revision = project.configure(revision=0, team=team, rules="Require tests",
    memory="Currency amounts are integer cents",
    files={"src/main.py": {"class": "internal", "allow": ["push"]},
           "customers.csv": {"class": "restricted", "allow": []}})
plan = project.run(client, "run1", "Verify rounding")
# Inspect the team, shared context and task before committing
result = project.run(client, "run1", "Verify rounding", expect=plan["review"])
```

Use real pinned deployments and an existing private parent directory.
Only the leader receives the context automatically. The team can use
existing council and dispatch policies. The host stores revisions and
reserves each run ID before submission. Review interrupted runs using
the existing [swarm inspection workflow](SWARMS.md). Save curated memory
by configuring the next revision. Concurrent stale revisions fail.

Call `project.sync(machine, root, ["src/main.py"], revision=revision)`
to preview. Add `apply=True` to copy. Unclassified and restricted paths
are denied for the entire batch before file reads. Internal and public
paths require explicit push or pull permission. Review decisions and
transfer states with `project.evidence(after=0)` and paginate by sequence.
The path digest allows matching a known path. Project.sync checks the
current project rules. To extend enforcement to the shared machine file
operations, bind a reviewed policy snapshot as described below.

### Bind file policy to a machine

Stop the machine and use its private host directory. Bind before sharing
the machine with any workspace tools. Every tool must use this SDK version
or later. Unbound machines retain their original behavior.

```python
from sentra_file_policy import binding, evidence

pin = project.bind(machine, revision=revision)
print(binding(machine.root))
# After configuring and reviewing a newer revision, while stopped
new_pin = project.bind(machine, revision=next_revision, previous=pin)
events = evidence(machine.root, after=0)
```

The snapshot includes only exact paths, classification, permissions,
project name and revision. Project edits do not automatically change an
installed snapshot. Rotate every affected machine independently. Review
the project name, revision and pin before rotation. The local host owner
controls the database, so keep it private and back it up with the disk.

| Permission | Managed operations |
| --- | --- |
| push | Write guest files through sync |
| pull | Browse visible files and parent folders, read, compare, pull and collect |
| push and pull | Read and save through the editor |
| publish and pull | Use the reviewed GitHub draft publisher |

A digest lookup is available for managed files with a transfer grant.
Restricted files cannot have grants. The machine checks the complete
selection before sync or review reads. The guest directory listing is
filtered on the host before returning it to the editor. An explicit
publish grant applies to all reviewed destinations for that path.
The publication preview binds the actual repository, branch and base.

The local SQLite decisions record contains path digests, classifications,
actions, policy identifiers and allow or deny decisions. It records
authorization, not proof of successful I/O. Read up to 500 records at
a time and use the last sequence as the next cursor. A restored branch
or fan-out worker inherits the snapshot with its own decision log.
Portable machine export is blocked because the bundle format cannot
preserve policy. Missing, unsafe or damaged database content after the
file is opened can require operator repair.

This is a managed file protocol control. A trusted host operator can
remove the database. Raw guest execution, direct QGA calls, independent
Git clients and processes inside the VM remain outside its scope.

## Publish a reviewed draft

Call `sentra_git.publish(machine, directory, files, repo="org/repo",
base="main", branch="sentra/example", title="Review", description="...")`.
Inspect the patch and destination, then repeat with `expect` set to the
review value. Use an authenticated host GitHub CLI. The publisher rechecks
selected guest files and remote blobs, preserves regular file modes and
creates a new branch and draft PR. GitHub operations are separate writes.
If publication is interrupted, inspect the branch before retrying.
No merge, rebase, deletion or comment posting is performed.

## Evaluate and release skills

Feed a JSON array of completed evaluation runs for one agent and suite
to `sentra-eval-gate --pin "$PIN" --baseline-id "$GOLDEN" --max-cost 1.50
--max-cost-growth 0.10`. The first run is the golden baseline, the last
is the candidate. Intermediate rows provide trends. A changed case set,
lost case, error, missing cost, overrun or inadequate pass rate holds
the candidate. Exit codes are 0 for pass, 1 for hold and 2 for invalid
input. Use the CLI as a required CI step. It never changes the registry.

For scoped libraries, obtain the remote preview digest first. An evaluator
who has verified the tested agent actually uses these exact skill versions
can sign the bytes of `sentra_library.release_bytes(source, digest, runs,
gate)`. Source contains repo, full commit and scope, with optional path
and prefix. Gate contains the keyword arguments for release_gate. Write
the bytes unchanged to a private file and use OpenSSH.

```sh
ssh-keygen -Y sign -f "$SIGNING_KEY" -n sentra-skill-release-v1 release.json
```

Call `sentra_library.import_release(client, source, digest, runs, gate,
signer="ops", allowed_signers=trusted_file, signature="release.json.sig")`.
Review the skill list and executables, then repeat with the review value
as expect. Use an operator-managed allowed signers file. Direct runtime
imports do not enforce this optional SDK check.

## Behavior alerts

An operator can call `sentra_behavior.capture(session_id, cgroup_id,
seconds=10)` on a trusted Linux collector with bpftrace and tracepoint
access. This counts execve/execveat, openat/openat2 and connect attempts
for one exact cgroup in the collector's kernel. A host VMM cgroup cannot
see individual guest syscalls. Do not grant tracing privileges to agents.

Supply a trusted sample and a policy with matching cgroup_id and seconds,
plus limits for exec, open and connect. Call `sentra_behavior.assess(client,
session_id, signer, sample, policy)` for a preview tied to the verified
recording. Only a reviewed violation on a running session can trigger
cancellation via expect_stop. The runtime signature authenticates the
recording, not the external sample. Simulated tests cover parsing and
stale decisions. Actual probe coverage still needs kernel testing.

## Editors and terminal

Set SENTRA_URL and a scoped SENTRA_TOKEN. Use `sentra-operator launch
request.json` with a verified request, then `sentra-operator status UUID`
and `sentra-operator pending UUID`. Review the action before using
`sentra-operator decide UUID --decision approved --review DIGEST` or the
denied decision. Keep the pending preview private. Device authentication
requirements stay in force.

### Monitor successive windows

Use a trusted collector in the workload kernel. Verify the cgroup belongs
exclusively to this workload and stays assigned throughout the watch.
The runtime signer authenticates the recording only. The operator owns
the mapping between cgroup, sandbox and session. Never use an untrusted
agent as the collector. Do not enable cancellation on shared cgroups.

```python
from uuid import uuid4
from sentra_behavior import baseline, watch, history

# Supply 10–1,000 trusted, equal-duration samples from healthy runs.
policy = dict(baseline(healthy_samples, factor=2, margin=1), cgroup_id=cgroup_id)
policy["limits"]["connect"] = 0
directory = "/var/lib/sentra/operator/incidents"
settings = dict(run_id=str(uuid4()), windows=12, consecutive=3, action="alert")
args = client, session_id, signer, policy, directory
preview = watch(*args, **settings)
print(preview)
# After reviewing the exact settings and session
result = watch(*args, **settings, expect=preview["review"])
print(result["state"])
print(history(directory, session_id, after=0))
```

Baseline limits are the nearest-rank 90th percentile times the factor
plus the margin for each counter. Review them against the workload.
Preview reads the active session without starting a probe. Each watch
takes 2–360 sequential samples. The same counter must exceed its limit
in consecutive windows. Equality resets that counter. Collection and
recording checks have gaps between samples. This is a bounded foreground
operation. Pass a threading event as stop to interrupt between probes.

The first confirmed incident ends the watch. Alert mode leaves the
session running. To preauthorize cancellation set action to cancel
and review a fresh preview. The monitor checks the session scope and
verified recording and reserves one cancellation per session in the
private SQLite directory before sending it. All workers supervising a
runtime must share that directory. Separate directories cannot deduplicate
each other. Never reuse it across runtimes.

An interruption raises an exception. Inspect history for the last event.
A reserved or unconfirmed stop may already have reached the host. Reconcile
against the runtime before any manual intervention. A new watch requires
a fresh run UUID and starts all streaks at zero. History returns up to
500 records per page. Pass the last sequence as after for the next page.

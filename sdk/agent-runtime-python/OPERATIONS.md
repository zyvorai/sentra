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
The path digest allows matching a known path. This boundary applies only
to Project.sync. Direct Machine methods, guest processes and the editor
have separate access paths. This is not guest-wide DLP or server RBAC.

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

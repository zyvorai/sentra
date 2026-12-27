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

This controller is a local file on the operator's machine, and only its team run uses it. For context that the runtime keeps and gives
to every session of a project, with proposals that a person approves, use [project rules and memory](../../docs/agents/developer/project-context.md).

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

## Incident queue and Teams approvals

Use one private behavior journal directory per runtime and tenant. The
operator queue consolidates monitor events across sessions on that host.
A single watch produces one case. Later evidence for the same watch
reopens the case and invalidates earlier cards. Resolution changes the
triage record only. It never restarts a workload or confirms a stop.

```python
from sentra_desk import TeamsDesk, queue, audit, decision_status

desk = TeamsDesk(directory, tenant_uuid, {entra_user_uuid: "amy"},
                 responders=[entra_user_uuid])
for case in queue(directory, status="open", after=0, limit=50):
    attachment = desk.incident(tenant_uuid, entra_user_uuid, case["review"])
    # Deliver only to the mapped responder's personal conversation.
```

Queue filters are open, claimed and resolved. Use the last sequence for
pagination and start at zero to refresh after status changes. The first
responder to claim a current card becomes the owner. Refresh the card for
release or resolution. Inspect changes via `audit(directory, review)`.
Use unique runtime accounts for responders. Queue access is a trusted
operator function. Never expose a raw queue endpoint to a chat user.

### Bot integration

The SDK produces Adaptive Card attachments for an existing Teams bot.
It does not provision a bot, publish messages, authenticate incoming HTTP
requests or replace the runtime webhook. Follow the [Teams card actions
guide](https://learn.microsoft.com/en-us/microsoftteams/platform/task-modules-and-cards/cards/cards-actions).
Run this blocking adapter outside the bot event loop.

1. Authenticate the incoming activity with the bot framework configured
   for your application and tenant. Never pass a raw HTTP body directly to
   the adapter. Take the tenant and Entra object ID from the authenticated
   personal conversation. Keep the roster and credential mappings on the server.
2. Use a runtime client scoped to that mapped user with inbox and approval
   permissions. Never use a shared operator token. Obtain the review digest
   from the user's trusted Sentra review flow after they have inspected the
   exact approval. Never accept a digest supplied in chat as proof of review.
3. Send the returned attachment only to that same user. Without a review
   digest or with a signing challenge, the card directs them to the console
   or phone. Prompts, request bodies, previews and credentials stay off cards.
4. Pass an authenticated submit activity in Teams wire format to the handler.
   Select the runtime client from the verified sender on each turn.

```python
attachment = desk.approval(tenant_uuid, entra_user_uuid, user_client,
                           approval_uuid, reviewed=review_digest)
# In a later, individually authenticated bot turn
result = desk.handle_verified(activity, client=user_client)
```

Actions expire after five minutes. Submitting either choice consumes
both buttons. The handler rechecks the pending record and reserves the
approval ID before sending one decision with scope once. All bot workers
must use the same journal. If delivery fails, check
`decision_status(directory, approval_uuid)` and inspect runtime history.
Reserved means delivery is uncertain. Apply-error means the decision
was recorded but the action failed. Handle either in the console.
Automatic replay is disabled. A local journal does not coordinate
independent hosts or prevent a decision through another channel.

## Local security dashboard

Run `sentra-security /path/to/private-watch-directory --actor alice` with the
same private directory used by behavior watches and the Teams desk. Open the
printed loopback URL in a trusted local browser. Treat the entire URL as a
credential. Its fragment becomes a tab-scoped token for this process.
Stop with Ctrl-C. Keep the terminal private and do not forward the port.
The actor is an audit label chosen by the local operator. Use one trusted
operator and one runtime per directory.

The dashboard polls every five seconds. Search by agent, counter, owner,
session or review ID. Select an incident to inspect samples from the last
30 journal entries for that review and its triage history. Claim, release and
resolve update the shared queue. New incident evidence reopens a case.

Risk is a queue priority heuristic, never an automatic decision. Each unresolved
alert contributes 55 points, reserved 80, already-reserved 70, unconfirmed 90,
interrupted 30 and cancelled 15. Add 10 per triggered counter. Sum across
sessions by agent name, capped at 100. Resolved cases contribute zero.
Older incidents without an agent are grouped by session.

Cancellation is disabled by default. To enable it, configure SENTRA_URL and
SENTRA_TOKEN for the watched runtime and add `--allow-cancel`. Claim a new
alert and confirm the session ID in the dialog. Older alerts without signer
and sandbox scope cannot be cancelled. The server checks the signed timeline,
running session and scope, rechecks ownership and revision, and reserves the
session in the watch journal before issuing one request. The runtime may
change between verification and cancellation. If the result is unconfirmed
or remains reserved after a crash, reconcile directly with the runtime.
The dashboard will not retry a reserved session.

### Check uncertain cancellations

After a timeout or process interruption, configure SENTRA_URL and SENTRA_TOKEN
for the watched runtime with access to session metadata, recording export
and verification. Use a credential without cancellation privileges when
possible. Start the dashboard with `--allow-check`. This flag enables checks
independently of `--allow-cancel`.

Select **Uncertain stops**, claim a reserved or unconfirmed incident, and
choose **Check runtime**. This requires a stop reservation and the original
signer and sandbox scope. The check compares the verified recording with a
fresh session lookup. A mismatch or change of ownership prevents the write.
On success the dashboard shows the latest observed status, timestamp,
operator and recording digest. The journal retains previous observations.
Each observation advances the case revision, so refresh older Teams cards.

A cancelled status confirms the session state at observation time. It cannot
establish which request caused it. A running status can still change.
Review and resolve manually. Checks never retry cancellation, release a stop
reservation, close a case or lower the risk score.

For a single JSON report of checks on incidents already claimed by alice, run
`sentra-security /path/to/private-watch-directory --actor alice --check-once`.
Each page checks up to 50 cases in journal sequence order. Pass a non-null
next_after as `--after NUMBER` to continue. A failed check yields a generic
error for that case and exit code 1 for the page. Other cases still run.
Restart without a cursor to revisit failed checks or newly claimed older cases.

### Shift handoffs

Claim an incident and choose **Offer**. Enter the next responder's exact
operator ID. The recipient can filter by **Offered to me** and accept or
decline. The sender keeps responsibility until acceptance and may withdraw
the offer. Offers expire after 15 minutes. Declining or expiry leaves the
current owner in place. A new case revision, including a runtime observation,
invalidates an outstanding offer. Refresh the case before acting again.

Local actor names are trusted labels. Keep dashboard access limited to the
trusted journal operator. Use unique, stable responder names across channels
and never recycle them while offers are pending. Dashboard entries are
free-form IDs without a roster lookup. Teams requires distinct responder
names and validates both participants against its configured roster.

For a Teams integration, authenticate personal chats as described above.
After a roster selection, show the confirmation card only to the sender.
Use the authenticated recipient's incoming list to show pending cards in
their personal chat. The adapter does not send notifications.

```python
confirmation = desk.offer_card(tenant, sender_id, review, recipient_id)
# Process the authenticated sender's confirmation with desk.handle_verified.
# On the recipient's next authenticated inbox request
cards = [desk.incident(tenant, recipient_id, review)
         for review in desk.incoming(tenant, recipient_id)]
```

Card buttons expire after five minutes. Request a fresh card if the offer
is still pending. Both channels share the journal and review history.
Accepting changes case ownership only. Runtime credentials stay with each
operator and no session action runs during transfer.

### Incident deadlines and monitoring

The dashboard marks open cases for claim within 15 minutes and claimed
cases for resolution within 60 minutes. Both targets start at the latest
incident event that opened or reopened the case. Claiming, handing off,
checking the runtime or releasing a case never resets that timestamp.
Releasing restores the original claim target. Resolved cases leave the
active counts. These are current queue indicators, not historical SLA rates.

Use **Due soon** and **Overdue** to see the earliest deadlines first.
The default warning window is five minutes. Exactly at the target, the
case becomes overdue. Configure targets on each dashboard and reporting
process with the same options. For example, to track a shorter response
window, run the following command.

```sh
sentra-security /path/to/private-watch-directory --actor alice \
  --claim-minutes 10 --resolve-minutes 45 --warning-minutes 3
```

The claim target must be at least one minute. Resolution must be at least
as long as the claim target and at most 30 days. Set the warning window
between zero and the claim target. Zero disables advance warnings.

Run either report against an existing private journal without credentials.

```sh
sentra-security /path/to/private-watch-directory --report json
sentra-security /path/to/private-watch-directory --report prometheus
```

JSON includes counts and an attention list with review IDs, sequence numbers,
owners and due times in Unix milliseconds. Keep it private. Exit code 1
with a valid JSON report means at least one overdue incident. Check for
execution failures before interpreting the output.

Prometheus output contains six gauge series labelled only by stage
(claim or resolve) and phase (on-track, due-soon or overdue). Successful
collection exits zero even with overdue cases. For alerting, use
`sum(sentra_incident_deadlines{phase="overdue"}) > 0` and monitor collector
availability separately. Reports never call the runtime, send notifications,
or transfer ownership.

### Replay deadline changes across monitoring runs

Poll the event report periodically with the same deadline settings. For
example, the first command starts from the beginning and the second resumes
after a previously processed cursor of 42.

```sh
sentra-security /path/to/private-watch-directory --report events
sentra-security /path/to/private-watch-directory --report events --after 42
```

Each poll samples the queue and records changes in the private journal in
one transaction. The first poll records current warnings and breaches.
Subsequent polls emit due-soon, overdue, reassigned and cleared events.
A cleared event ends one deadline condition. Check its reason before
treating the incident as resolved. A claim, release or new evidence can
clear one deadline and immediately start another. Offers alone leave
ownership unchanged.

Each page contains up to 100 events. Process them in cursor order, save
next_after only after successful processing, and continue while has_more
is true. An empty page preserves the cursor. Save a separate cursor per
journal and policy (claim/resolve/warning minutes). On retry, deduplicate
by journal, policy and event cursor. The Python deadline_events function
also accepts a limit from 1 through 500.

After the first event poll for a policy, the desk records each change in
ownership, status or incident evidence in the same transaction as the case.
The next poll replays those intervals before evaluating the current queue.
For example, a case claimed after 20 minutes and resolved after 70 minutes
between two polls produces both claim and resolution breaches with default
settings. A recovered warning can already be cleared later in the same page.
Use observed_ms for collection time and due_ms for the original deadline.
Read all available pages before paging someone about a historical breach.

On upgrade, existing cursors remain valid. The first poll establishes a new
baseline and cannot reconstruct earlier gaps. Upgrade every desk writer
sharing the journal. Keep the system clock synchronized. A poll with a clock
earlier than the last successful sample for that policy fails.

Ordinary dashboards and aggregate reports do not advance the feed. Temporary
intervals are reclaimed as all sampled policies advance, retaining one cursor
row. An abandoned policy can delay cleanup. Event history accumulates in
behavior.sqlite without automatic pruning. Monitor disk usage and protect
review IDs and operator labels. No external alerts are sent.

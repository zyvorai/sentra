# Manage reviewed guidance over time

Use a local registry to publish [reviewed instruction catalogs](HARNESS.md#select-reviewed-guidance-for-a-task),
withdraw guidance and restore older catalogs. This manages text for
future sibling trials. It cannot recall instructions already sent to an
agent or change deployed permissions.

## Publish and inspect

Use a dedicated local directory per runtime, owner and deployment.
The registry creates a private directory if needed. Its parent must
already exist. The SQLite database contains complete instructions and
all prior snapshots. Keep the directory private and at a stable path.
Use a fresh directory when changing deployment versions.

```sh
sentra-registry ./guidance ops aaaaaaaaaaaa publish ops-v1.json "$CATALOG_PIN"
# Inspect the diff and set REVIEW to the returned review digest.
sentra-registry ./guidance ops aaaaaaaaaaaa publish ops-v1.json "$CATALOG_PIN" --expect "$REVIEW"
sentra-registry ./guidance ops aaaaaaaaaaaa history
sentra-registry ./guidance ops aaaaaaaaaaaa choose --minimum 2 < task.txt
```

Use the digest from catalog build as CATALOG_PIN. Publish validates that
digest and embeds a copy. The source file can move afterward. Each catalog change
first returns a preview with added, removed, changed and blocked names.
Inspect the original trusted instruction files before publication. The
preview omits their text. A matching --expect commits the change and
appends a revision in one transaction. A competing change invalidates
the preview, even when it restores the same catalog. The history command
shows the most recent 20 revisions first.

## Withdraw or restore

```sh
sentra-registry ./guidance ops aaaaaaaaaaaa retire schema-check
# Review the preview, then repeat with its fresh digest.
sentra-registry ./guidance ops aaaaaaaaaaaa retire schema-check --expect "$REVIEW"
sentra-registry ./guidance ops aaaaaaaaaaaa rollback 1
sentra-registry ./guidance ops aaaaaaaaaaaa reinstate schema-check
```

The last two commands only preview changes. Rollback selects the catalog
from the requested revision and keeps the current retirement list. It creates
a new revision when applied. Retiring an instruction blocks identical text
after trimming surrounding whitespace, even if renamed or assigned another
component. Edited wording counts as a different instruction. To lift a block,
use reinstate with the current catalog name of the blocked entry. When all
entries are retired, selection abstains.

Retirement applies only to callers using this registry. Switch consumers
away from standalone catalog files and independent copies. A digest checks
consistency with reviewed input. It does not protect against someone who
can rewrite the database or restore an old backup. Protect backups like the
original and reconcile retirement decisions before using a restored database.

## Run an approved comparison

```python
from sentra_registry import Registry

registry = Registry("./guidance", agent="ops", version="aaaaaaaaaaaa")
print(registry.history(limit=5))
print(registry.select(task))
plan = registry.trial(client, parent_id, task)
print(plan["edits"], plan["forks"])  # Sensitive instructions
# Only after reviewing the guidance and authorizing sibling runs
receipt = registry.trial(client, parent_id, task, expect=plan["review"])
```

Trial review includes the active revision, parent identity, task and selected
text. Use a finite runtime client timeout. Submission holds a local database
write lock until fork and steering requests return. Another operator may
need to retry a busy registry read or change. After an uncertain submission,
inspect the runtime before retrying. See the [harness guide](HARNESS.md)
for comparing completed siblings and testing improvements on held-out tasks.

The CLI returns 0 for successful operations and previews, 1 for an empty
selection and 2 for errors. The choose command reads a UTF-8 task up to
4096 bytes and omits instruction text. History and matched terms can still
reveal operational details.

## Monitor skill performance

Registry trials submitted with this version automatically record a local
observation per candidate and its control. Older trials and standalone
catalog calls have no observations. No background service is installed.
Run the refresh command periodically with a trusted runtime and a principal
that can read the original sessions and reports.

```sh
# Set SENTRA_AGENT_URL and SENTRA_AGENT_TOKEN for this registry's runtime.
sentra-registry ./guidance ops aaaaaaaaaaaa health --refresh --limit 32
# Review cached observations without contacting the runtime.
sentra-registry ./guidance ops aaaaaaaaaaaa health --window 10 --minimum 3 --drop 25
```

```python
updates = registry.refresh(client, limit=32)
report = registry.health(window=10, minimum=3, drop=25)
for name in report["alerts"]:
    print(name, report["skills"][name]["reasons"])
```

Refresh reads at most 128 pending pairs per invocation, starting with
those attempted least often. It validates parent scope, sibling identity
and host reports. Unavailable evidence stays pending for a later refresh.
Terminal outcomes are cached once. Failed or cancelled control runs,
missing measurements and incomplete submissions are separate from losses.
A failed, expired or cancelled candidate raises a candidate-failed alert
when its control completed. Session identifiers and receipt metadata are
private. The observation table omits prompts and raw checks.

### Interpret a report

- Each active skill has two consecutive windows in submission order.
  A window covers 1–500 pairs, including pending and incomplete trials.
  History follows the pinned lesson across renames and rollback. Replacing
  the lesson with a different digest starts a separate history.
- Win percentage counts improvements divided by comparable pairs.
  The same host check comparison as harness assessment determines
  improvements, regressions and unchanged results. Any recent regression
  alerts immediately. If both windows meet the minimum comparable count,
  a decline of at least the configured percentage points also alerts.
- Clear means the recent window meets the minimum, has no unscored pairs
  and has no alerts. A trend may still lack prior data. Partial means the
  minimum was met with unscored pairs. Insufficient means the minimum was
  missed. Alerts take precedence over both. An alert requests investigation.
  The command never retires guidance or starts a trial.
- For health, exit 0 means all active skills are clear. Exit 1 indicates
  alerts or quarantined skills, 2 indicates a command error or unavailable refresh evidence,
  and 3 indicates an empty registry or incomplete coverage without alerts.

Outcomes reflect the workloads chosen for trials. A changed task mix can
affect rates. Inspect the source runs and repeat on held-out tasks before
deciding whether to retire guidance. A runtime submission and the local
database commit are separate operations. After a crash or database error,
inspect runtime history before retrying a trial.

## Quarantine and recover a skill

Use reconciliation to stop routing new tasks to a skill after a performance
alert. This policy is opt-in. Refresh and health alone never change routing.
Use the same updated SDK for all registry clients. Older versions and
standalone catalogs do not enforce quarantine.

```sh
sentra-registry ./guidance ops aaaaaaaaaaaa health --refresh
sentra-registry ./guidance ops aaaaaaaaaaaa reconcile
sentra-registry ./guidance ops aaaaaaaaaaaa reconcile --apply
```

A health exit of 1 can indicate that reconciliation is needed. Inspect
refresh errors before proceeding. Reconcile evaluates the cached observations
at invocation time. Without --apply it previews only. With --apply it
recomputes and commits all applicable actions in one transaction. It does
not use an earlier preview digest, start trials or install a scheduler.

The policy uses two windows of ten observations, at least three comparable
pairs per window for a 25 percentage point decline, and immediate alerts
for any regression or candidate failure in the recent window. These are
the default health thresholds. Custom health display settings do not
alter the policy. A changed decision creates a revision and invalidates
outstanding selection approvals. Repeating reconciliation without a
new decision creates no revision.

### Test a quarantined instruction

A quarantine follows the trimmed instruction text across renaming and
rollback. Normal selection excludes it. To test recovery, explicitly
request just that skill on an isolated, representative task matching its
routing terms. A manually retired skill is never eligible. Lifting manual
retirement does not lift quarantine.

```python
name = "schema-check"
plan = registry.trial(client, parent_id, task, canary=name)
print(plan["edits"], plan["forks"])
# Only after approving the control and candidate for this test
receipt = registry.trial(client, parent_id, task, canary=name, expect=plan["review"])
# After trial completion, repeat with other representative tasks.
registry.refresh(client)
print(registry.reconcile())
# Opt into applying the current policy to the entire registry
registry.reconcile(apply=True)
```

Recovery requires the latest three observations for the current lesson
digest to be post-quarantine canaries on distinct task strings. Each must
improve over its control and pass every measured check. A pending pair,
partial gain, duplicate task, tie or failure interrupts the streak.
Use --wins or wins= to require 2–10 consecutive wins for that invocation.
Keep the same threshold across automated runs. Task digests are stored
instead of task text. Different strings do not establish independent
workloads. Inspect the actual results before trusting the guidance.

Recovery keeps the qualifying wins as the start of the new health window
and excludes earlier observations for that digest. Previous records remain
in SQLite. The next regression can quarantine the skill again.

## Replace a quarantined skill

Use the Python SDK when the original wording should stay blocked.
The repair workflow proposes fresh text using local templates for
the skill component and quarantine reasons. It never steers a worker
with the quarantined instruction. Supply replacement= to prepare if
the template is inappropriate for the task.

Select 2–16 idle, fork-capable parent sessions on the same trusted runtime,
owner and deployment. Use distinct tasks and sandboxes. Each task must
match at least one routing keyword and no exclusions. Use isolated fixtures
and finite client timeouts. Trial children inherit permissions and can
consume budget or cause external side effects.

```python
from sentra_repair import prepare, submit, status, publish

tasks = {
    parent_a: "Review the migration fixture for missing columns.",
    parent_b: "Review the migration fixture for duplicate indexes.",
    parent_c: "Review the migration fixture for invalid references.",
}
draft = prepare(registry, client, "schema-check", tasks, budget=6, minimum=2)
print(draft["instruction"], draft["benchmark"], draft["reasons"])
```

Keep the task mapping and sensitive draft private. The fork budget counts
two requests per task, one for the unmodified task and one for the
replacement. The optional limits argument uses the same [post-run cost
and latency checks](HARNESS.md#optional-cost-and-latency-checks) as
cross-task evaluation. Inspect the proposed text, deployment and budget
before authorizing submission.

```python
run = submit(registry, client, tasks, draft, expect=draft["review"])
print(run["state"])
# Retrieve recorded session receipts later without resubmitting.
saved = status(registry, draft["review"])
```

A reservation prevents duplicate submission of the exact reviewed plan
in this registry. Changed inputs can produce another plan. If interrupted
between reservation and receipt storage, status returns uncertain. Inspect
runtime history before any further action. Incomplete or interrupted
groups cannot publish. Submission does not wait for children. Registry
changes do not cancel work already authorized.

Once all siblings complete, preview the replacement. Every candidate
must pass its observed host checks with comparable evidence, no measured
regression and at least the requested number of improved tasks. A rejected
result leaves routing unchanged. This compares the replacement with plain
tasks. It cannot establish superiority to the blocked text or prove actual
task correctness. Inspect the actual runs before approving publication.

```python
change = publish(registry, client, tasks, draft)
print(change)
# Only for an approved change with a fresh review digest
committed = publish(registry, client, tasks, draft, expect=change["review"])
```

Publication repeats scoring and checks the source revision inside the
write transaction. It creates a new lesson digest under the same name,
keeps the routing terms and preserves all other entries. The new lesson
starts with a fresh monitoring history. Rolling back to the prior catalog
restores its quarantine. A registry change invalidates the draft.

## Stage a repair for paired canary trials

To evaluate a validated draft before broad publication, pass a rollout
policy during both preview and approval. Normal selection continues using
the original catalog with the old guidance quarantined.

```python
policy = dict(percent=10, samples=5)
change = publish(registry, client, tasks, draft, rollout=policy)
# After reviewing the candidate and policy, for a qualifying change
stage = publish(registry, client, tasks, draft, rollout=policy,
                expect=change["review"])["review"]
```

Offer new running parents to the SDK explicitly. The percentage (1–100)
assigns each parent to a stable bucket for this stage. Holdouts start no
forks. Each approved sample uses two additional forks outside the initial
benchmark budget. Choose 2–32 samples with distinct parents and distinct
task text. The registry checks uniqueness within this stage only.

```python
plan = registry.rollout_trial(client, parent_id, task, stage=stage)
if plan["state"] == "selected":
    # Review the task and proposed guidance before authorizing this pair.
    receipt = registry.rollout_trial(client, parent_id, task, stage=stage,
                                     expect=plan["review"])
```

Call refresh periodically to collect results. A completed comparison
without a strict gain on fully passing host checks automatically closes
the stage, as does either sibling failing or an incomplete submission.
The registry records an auto-abort revision and keeps the prior catalog.
Already submitted forks may finish. Unavailable evidence stays pending.
An interrupted reservation stops sampling with uncertain status. Inspect
the runtime before aborting. Any other registry revision also ends the
stage. Only one stage can be active per registry.

```python
registry.refresh(client)
progress = registry.rollout_status()
if progress["state"] == "ready" and progress["stage"] == stage:
    promotion = registry.promote(stage)
    # Review the evidence and catalog diff before approval.
    registry.promote(stage, expect=promotion["review"])
```

To stop early, preview with `registry.abort(stage)` and repeat with the
returned review digest as `expect`. Promotion requires every sample to
improve. After promotion, use ordinary registry monitoring and reconciliation.

### Expand the canary cohort in phases

For automatic expansion, use the following policy in place of the fixed
percentage above. Review the entire schedule before approving the stage.

```python
policy = {"phases": [
    {"percent": 5, "samples": 2},
    {"percent": 25, "samples": 3},
    {"percent": 50, "samples": 4},
    {"percent": 100, "samples": 6},
]}
```

This schedule allows 15 pairs, or up to 30 additional forks. Each phase
specifies new pairs. Percentages apply to eligible parent buckets, so the
observed fraction can vary in a small population. A parent in bucket 20
is held out at 5% and can be offered again at 25%. Earlier buckets stay
eligible, but a parent or task already sampled cannot be reused.

Use 2–16 strictly increasing integer percentages from 1 through 100,
ending at 100. Require at least two pairs per phase and at most 32
pairs across the whole schedule. The stage digest stays constant.
A trial preview expires when the phase changes.

After each refresh, inspect progress using the same registry, even after
a process restart.

```python
progress = registry.rollout_status()
if progress.get("stage") == stage:
    print(progress["phase"], progress["phases"], progress["percent"])
    print(progress["phase_improved"], progress["phase_required"])
    print(progress["state"], progress["remaining_forks"])
```

Each phase opens automatically once every pair in the preceding phase
has improved. Pending pairs occupy slots. An uncertain reservation stops
sampling. A failed comparison closes the whole rollout and records the
phase in the auto-abort revision. The remaining fork count excludes all
reserved pairs. Expansion starts no remote work on its own. Even at
100%, normal selection stays unchanged until reviewed promotion.

### Limit rollout spending and latency

Add a resources block to either rollout policy before previewing the
stage. The same budget covers all phases. The original benchmark uses
its own budget and limits.

```python
policy = dict(percent=25, samples=8, resources=dict(
    budget_usd=2.00, reserve_usd=0.25, max_latency_ms=3000, max_pending=2,
))
```

Each new pair reserves $0.25 for its two siblings in this example.
At most two pairs can be outstanding. Set a positive reservation based
on expected combined cost. Use a positive budget at least as large as
one reservation, a positive latency limit and an integer pending limit
from 1 through 32. All four fields are required when enabling metering.

Call refresh to reconcile reservations. For a winning pair, Sentra checks
both siblings' event histories against the submitted instructions using
request digests. It sums both reported costs and checks each elapsed time
from steering request to result. Missing cost, incomplete history or a
mismatched request leaves the pair pending for another refresh.

Inspect `registry.rollout_status()["resources"]` while the stage is active.
It reports measured spend, reservations, available dollars, peak latency
and slots for additional pairs in this phase. A throttled rollout resumes
when refresh frees capacity. The rollout closes if either limit is
exceeded or if no pending work can free enough budget for another
required pair. Check the auto-abort revision's target for the reason.

These are admission and post-run checks. Runtime charges can exceed the
reservation. Already started work continues, and failed comparisons can
close the stage before usage is available. Use runtime billing records
for total charges. Run the same SDK version on all registry writers.

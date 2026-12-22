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
digest and embeds a copy. The source file can move afterward. Every change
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
  alerts, 2 indicates a command error or unavailable refresh evidence,
  and 3 indicates an empty registry or incomplete coverage without alerts.

Outcomes reflect the workloads chosen for trials. A changed task mix can
affect rates. Inspect the source runs and repeat on held-out tasks before
deciding whether to retire guidance. A runtime submission and the local
database commit are separate operations. After a crash or database error,
inspect runtime history before retrying a trial.

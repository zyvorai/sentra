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

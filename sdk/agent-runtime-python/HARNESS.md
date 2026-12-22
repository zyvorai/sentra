# Compare and reuse instruction changes

Use this experimental Python module to test operator-reviewed steering
instructions on copies of one idle session. A control gets the task alone.
Each alternative gets the same task with one appended instruction. The
module can combine promising instructions and test the combination again.

This is an instruction experiment. It does not edit deployed prompts,
permissions, guardrails, tools or models. It uses the existing
[session fork workflow](EXPERIMENTS.md). Use a trusted operator client
with a finite timeout and a fork-capable, idle parent waiting for steering.
Keep the parent idle across both rounds. Fork points can have different
sequence numbers. Forks inherit permissions, secrets and counters.
Use isolated read-only fixtures. Calls may incur costs and actions against
shared external systems may have lasting effects.

## Generate proposals from prior runs

Start with a running, idle parent and 2–32 distinct completed non-shadow
sessions for the same agent, version and owner. Choose representative
history. The generator counts each signal once per session. Repeated
failures in a single run cannot establish recurrence.

```sh
sentra-propose "$PARENT" "$RUN_A" "$RUN_B" "$RUN_C" --minimum 2 --limit 2 < task.txt
```

Set SENTRA_AGENT_URL to the trusted runtime root and SENTRA_AGENT_TOKEN
to the operator credential. The CLI reads a UTF-8 task up to 4096 bytes
from standard input. It only previews. Exit 0 means proposals are available,
1 means insufficient evidence and 2 means an error. The default limit is
three alternatives plus a control. Inputs to every trial must still fit
the combined task and instruction size limit.

| Observed signal | Proposed guidance |
| --- | --- |
| Failed command or rejected service request | Check prerequisites and results before further tool use |
| Unstaged files or remaining work | Plan file scope and identify outstanding decisions |
| Approval mismatch or failed verification | Check authorization and verify the result |

Signals require at least two supporting sessions by default. More frequent
signals have priority, with alphabetical signal names breaking ties.
Selected signals in the same category share an instruction. Unknown
sources are ignored. Outstanding work includes possible approval waits.
These are hypotheses for review, not diagnoses. Sessions from related
tasks may have correlated failures.

```python
from sentra_proposals import propose, probe_proposals
from sentra_harness import assess, compose

draft = propose(client, parent_id, history_ids, task, minimum=2)
print(draft["signals"], draft["edits"], draft["forks"])
# Inspect the guidance and cost. Save the trusted review digest separately.
pin = draft["review"]
# Only after approving this exact draft and authorizing real forks
receipt = probe_proposals(client, parent_id, history_ids, task, draft, expect=pin)
# Confirm all submissions and wait for completion before assessing.
summary = assess(client, receipt, task, draft["edits"])
```

Submission rereads the source sessions and binds the task, parent sandbox,
identity, history IDs, per-session signal sets, policy and proposed text.
Repeated instances of the same signal within one session and arbitrary
report text are outside the digest. Repeating a confirmed call can create
duplicate forks. Follow the comparison and separate validation steps below
before saving any lesson. A proposal alone never becomes active guidance.

### Optional custom generator

Pass a trusted callable as generate to propose. It is called once when
signals qualify and receives only a sample count and grouped support
counts. For example, a callable using a model can accept the following
input and return a dictionary of instructions keyed by exactly the same
component names.

```json
{"samples":3,"signals":{"tool_guidance":{"command":3,"service":2}}}
```

The default uses local templates. A custom function runs in your Python
process with its privileges and may make external calls at your expense.
Validate its data handling and inspect its proposed text before use.
The SDK checks labels and sizes. It cannot establish whether instructions
are appropriate. Trial submission reuses the reviewed text without calling
the generator again.

## Preview and run

```python
from sentra_harness import probe, assess, compose, remember, recall

task = "Inspect the fixture and explain the cause of the failed test."
edits = {
    "planning": "List competing explanations before running diagnostics.",
    "verification": "Verify the explanation against a second observation.",
}
print(probe(client, parent_id, task, edits))
receipt = probe(client, parent_id, task, edits, confirm=True)
```

Preview reads the parent only. A confirmed round creates one control and
one to four alternatives. Available labels are planning, verification,
delegation and tool_guidance. They describe natural-language guidance.
Each complete instruction must fit in 4096 UTF-8 bytes. All forks precede
concurrent steering. Inspect every receipt. If a request is unconfirmed,
check runtime history before proceeding. Do not retry blindly.

Retain the returned receipt, original task and edits in trusted storage.
The receipt binds instruction text by digest and identifies the sessions.
It is not signed. Never accept a receipt or instruction supplied by a
worker as trusted operator input.

## Compare completed siblings

```python
summary = assess(client, receipt, task, edits)
print(summary)
# After reviewing the evidence, pass the digest from that summary.
proposal = compose(client, receipt, task, edits, expect=summary["review"])
```

Assess requires all trials to be submitted and completed, with distinct
sandboxes and matching lineage, owner and deployment. It reads host run
reports. The ordered gaps are counts of unobserved checks, remaining
work and rollback entries. Counts do not describe severity.

The control and candidate must have the same nonempty multiset of check
sources and labels. Repeated checks are counted per label. Improvement
requires more passes for at least one label, no losses on other labels
and no increase in any gap count. Different check inventories are
incomparable. A perfect control leaves no measurable improvement.
Similar labels can describe different operations. Inspect the actual
runs separately. Host checks measure observable behavior and cannot
establish task correctness or causal improvement.

Compose rechecks the evidence and concatenates improving instructions
in component order. It makes no changes to the parent. A combined
instruction can behave differently from its parts.

## Validate again and save a lesson

```python
combined = {"combined": proposal["instruction"]}
validation = probe(client, parent_id, task, combined, confirm=True)
# Wait for both children to complete before assessing.
verified = assess(client, validation, task, combined)
print(verified)
# Only after reviewing both runs and approving the text for reuse
pin = remember(client, validation, task, combined["combined"],
               "lesson.json", expect=verified["review"])
```

Remember accepts only a combined round with a strict improvement and
all measured candidate checks passing. It rereads the reports and
creates a private file exclusively. The operator is responsible for
reviewing the proposed text, its provenance and its suitability for
future tasks. Avoid secrets in instructions. Keep the digest separately.

```python
deployment = client.get_session(next_parent_id)
lesson = recall("lesson.json", pin, agent=deployment["agent"],
                version=deployment["agent_version"])
preview = probe(client, next_parent_id, next_task, {"planning": lesson})
```

Recall checks the digest and declared agent/version. Use separate
storage for each principal and environment. The digest detects changes
relative to the trusted pin and does not authenticate the author.
There is no automatic injection, promotion or deployment.

## Test whether lessons transfer across tasks

Use two to sixteen idle parent sessions on the same deployment, runtime
and owner, each with a distinct sandbox and task. Choose representative
held-out tasks before comparing lessons. Different IDs and text cannot
establish experimental independence. Use the same private client and
environment throughout.

```python
from sentra_transfer_trials import benchmark, score, retain

tasks = {
    first_parent_id: "Diagnose the failed migration in fixture A.",
    second_parent_id: "Find the source of the latency spike in fixture B.",
    third_parent_id: "Explain the unexpected restart in fixture C.",
}
lessons = {
    "planning": ("plan.json", plan_pin),
    "verification": ("verify.json", verify_pin),
}
preview = benchmark(client, tasks, lessons, budget=9)
print(preview)
```

Each entry names one private lesson file and its trusted digest from
remember or retain. Use up to four distinct lessons labeled planning,
verification, delegation or tool_guidance. Each task receives one control
and one sibling per lesson. This example requires nine forks. The budget
caps fork requests per invocation, including controls. It does not cap
tokens, charges or concurrent running sessions. The maximum is 80 forks.
Inspect the lesson contents separately before approving the plan.

```python
run = benchmark(client, tasks, lessons, budget=9, expect=preview["plan_sha256"])
print(run["state"])
```

Keep the run receipt private and intact. A submitted run acknowledges
steering only. Wait for all siblings to complete before scoring. Groups
are submitted in parent ID order and can overlap. An incomplete or
interrupted group stops later submissions. Inspect known receipts and
runtime history for uncertain calls. Previously submitted work may still
be running. Repeating a confirmed call can create duplicate children.

```python
result = score(client, run, tasks, lessons, minimum=2)
print(result["state"], result["scores"])
```

A lesson must improve at least the requested number of tasks (minimum
two), pass every observed check on every task and have no regressions or
incomparable observations. The all_checks_passed field counts tasks.
A tie produces no winner. If every candidate is ineligible the result
is abstained. These rules deliberately leave a perfect control without a
winner. Review actual task outcomes and inspect outstanding gaps before
retaining anything. The host measurements alone cannot establish that
a lesson is useful on unseen work.

```python
# After approving a selected result and inspecting the winning instruction
winner_pin = retain(client, run, tasks, lessons, "selected.json",
                    expect=result["review"], minimum=2)
```

Retain rereads every lesson and report, including losing candidates,
and checks the evidence digest. It creates a new private lesson containing
the selected guidance, source digest, deployment, review digest and task
and win counts. Pass this file and pin to recall or use them as a candidate
in a later benchmark. No deployment is modified.

### Optional cost and latency checks

Use the same limits when scoring and retaining a cross-task winner.
These checks happen after execution. They cannot limit incurred charges.
Omitting limits preserves the original report-only evaluation.

```python
limits = dict(max_cost_usd=0.25, cost_factor=1.10,
              max_latency_ms=30000, latency_factor=1.25)
result = score(client, run, tasks, lessons, minimum=2, limits=limits)
print(result["scores"]["planning"]["resources"])
# Only after approving the selected result
if result["winner"]:
    pin = retain(client, run, tasks, lessons, "bounded.json",
                 expect=result["review"], minimum=2, limits=limits)
```

Supply any nonempty subset. Each candidate must satisfy every limit on
every task in addition to the existing quality requirements. Absolute
caps apply to the candidate. Factors compare it to that task's control.
For a zero control value, only a zero candidate passes a factor check.
Equality passes. The report lists peak paired values and violation counts.
Missing required measurements disqualify a candidate.

- Cost comes from the numeric cost field in session.result. This is a
  reported value, not a billing record. Only use cost checks for workers
  that report comparable USD costs. Missing cost is never treated as zero.
- Latency runs from the host's session.steer.requested event to the result,
  rounded up to whole milliseconds. It excludes initial sandbox provisioning
  and includes time spent waiting after steering. It is not CPU time.
- The SDK reads completed sibling event streams, which may contain sensitive
  prompts and results. Raw text is omitted from scores. Use a finite timeout.
  Truncated or noncontiguous histories, mismatched instructions, repeated
  steering or result events and histories over 10,000 events abort scoring.
  The review digest covers limits and measurements for all trials.
  Retention rechecks those measurements before writing a lesson.

## Refine guidance over multiple rounds

Use a dedicated private directory to keep one experiment's review digests
and fork receipts. Start with a running idle parent, a short task, and
2–32 completed history sessions in the same scope as the parent. Keep
the parent idle and all sessions accessible throughout the experiment.
This flow uses the built-in proposal templates only.

```python
from pathlib import Path
from sentra_refinement import refine

journal = Path("trial-001")
journal.mkdir(mode=0o700)  # Once, before the first preview
args = (client, parent_id, history_ids, task, journal)
limits = dict(budget=10, rounds=3)
step = refine(*args, **limits)
print(step)
```

A planned step shows the proposed edits, number of forks, phase, prior
scores and review digest. Review each planned step separately. A call
with the digest authorizes at most one group of forks.

```python
# Only for a planned step whose text and resource use you approve
step = refine(*args, **limits, expect=step["review"])
# Later, inspect progress or resume after restarting the client
step = refine(*args, **limits)
```

Use the original task, history, parent, absolute journal location and limits
when resuming. The journal stores session IDs and hashes, so keep it
private. It does not store the task or full instructions. Retain your
inputs separately. Use one operator at a time. The files are trusted
local state. Do not remove, edit or copy them to restart a pending wave.

### Selection and stopping rules

- Choose 1–6 discovery rounds and a total budget of 4–26 fork requests.
  Two forks stay reserved for final validation. Each discovery group
  includes a control and up to three proposals. The budget limits forks
  per journal. Charges, tokens and elapsed time are separate.
- Each new discovery group uses the previous winning instructions as
  part of its control. The next proposals come from signals observed in
  at least two of the latest completed siblings, including the control.
  Previously attempted signal categories are excluded. Proposals that
  would exceed the instruction size limit are omitted.
- Only a strictly improving alternative can advance. Among those, the
  unique highest passed-check count wins. A tie, no improvement, lack
  of new guidance or a limit stops discovery. With no prior winner the
  experiment abstains. Otherwise a separate validation plan compares
  all accumulated guidance with the original task alone.
- Waiting means children are still active. Resume with a read-only call.
  Failed, incomplete and uncertain states require operator inspection.
  The SDK records intent before forking. A crash or timeout can leave an
  intent without a receipt even when the runtime has created children.
  Check runtime history. The SDK does not replay that submission.
- Rejected means the final combination failed the improvement or full
  check coverage requirement. Validated means it passed those host checks.
  Inspect task correctness independently before retaining the instruction.

```python
# After reviewing a validated result, save it for held-out testing
from sentra_harness import remember

if step["state"] == "validated":
    lesson_pin = remember(client, step["receipt"], task, step["instruction"],
                          "candidate.json", expect=step["validation"]["review"])
```

Use a lesson destination outside the journal. Test on held-out tasks
before drawing conclusions about transfer. The optimizer never deploys
guidance or changes runtime permissions.

## Select reviewed guidance for a task

For version history, retirement and rollback, see the [local registry](REGISTRY.md).

Create an immutable local catalog from cross-task winners saved by
`sentra_transfer_trials.retain`. Use a trusted source for each digest and
inspect the instructions before adding them. Choose routing terms yourself.
Use separate catalogs per owner, runtime and deployment.

```python
from sentra_catalog import build, select, trial
from sentra_harness import assess

scope = dict(agent="ops", version="aaaaaaaaaaaa")
entries = {
    "schema-check": dict(path="schema.json", pin=schema_pin,
                         component="verification",
                         keywords=["database", "migration"], exclude=["unrelated"]),
    "restore-plan": dict(path="restore.json", pin=restore_pin,
                         component="planning", keywords=["restore", "backup"]),
}
catalog = "ops-v1.json"
pin = build(catalog, entries, **scope)
task = "Check the database migration and backup plan"
print(select(catalog, pin, task, **scope))
```

Build checks the pinned contents and deployment fields, embeds the lessons
in a private new file and returns its digest. Keep that digest separately.
A pin identifies contents and does not establish who authored them. The
catalog includes the full instructions. Changes to source files do not
update it. To retire or replace lessons, build a fresh catalog and switch
to its new digest. Stop using older copies explicitly.

### Local preview

```sh
sentra-choose ops-v1.json "$CATALOG_PIN" ops aaaaaaaaaaaa --minimum 2 < task.txt
```

This command runs offline. It reads a UTF-8 task up to 4096 bytes and
returns selected names, matched terms, win counts, sample sizes, ties and
the potential fork count. It omits raw guidance and task text. Matched
terms can reveal task details. Exit 0 means at least one selection, 1
means abstention and 2 means an error.

- Use 1–128 unique lessons. Each entry has 1–24 distinct lowercase
  keywords and up to 24 exclusions. Terms are whole words, with punctuation
  and underscores acting as separators. Repeating a word adds no weight.
  Any matching exclusion vetoes that entry. The default minimum is one
  matching keyword. Oversized task and instruction pairs are skipped.
- Rank within each component by distinct matches, then exact historical
  win fraction, then number of evaluated tasks. A top tie leaves that
  component empty. Other components remain eligible. This is lexical
  matching. Historical wins on different tasks need not transfer.
- The four supported labels are planning, verification, delegation and
  tool_guidance. These are text alternatives for separate trials. The
  catalog cannot install plugins or grant tool access.

### Review and run a comparison

```python
plan = trial(client, parent_id, catalog, pin, task)
print(plan["edits"], plan["forks"])  # Sensitive instructions
# Only after reviewing the proposed text and authorizing the forks
receipt = trial(client, parent_id, catalog, pin, task, expect=plan["review"])
# Once all siblings have completed
summary = assess(client, receipt, task, plan["edits"])
```

Use the review digest from trial, which includes the parent, sandbox and
owner. The offline preview has no parent binding. Submission rechecks the
selection and creates one control plus one sibling per selected component.
The existing comparison and validation rules apply. Never retry uncertain
submissions without inspecting runtime history.

## Discover candidate skills from signed activity

Use this experimental workflow to turn repeated action sequences into
short text instructions for controlled trials. It never copies commands,
URLs, prompts or tool arguments into a proposal. It cannot install tools
or grant permissions.

Choose 4–32 distinct completed sessions with matching agent, version,
owner and host check sources (including counts). Exclude shadow sessions.
Use a separate running parent on that same deployment. Enable recording
and obtain the trusted signer key as described in [Timelines](TIMELINES.md).
Set SENTRA_AGENT_URL and SENTRA_AGENT_TOKEN for the trusted runtime.
Each preview and submission exports recordings, which creates audit
entries. Verification uses the runtime and your pinned signer key.

```sh
sentra-discover "$PARENT" "$A" "$B" "$C" "$D" --signer "$KEY" \
  --minimum 2 --gap 25 < task.txt
```

The CLI only previews. It reads up to 4096 UTF-8 bytes from stdin.
Exit 0 indicates proposals, 1 indicates abstention and 2 indicates an error.

### How the comparison works

- Sessions with every observed host check passing form the passing group.
  The other group must include at least two sessions with a failed check.
  Missing checks or discontinuous timelines stop discovery. The runtime
  provides check results separately from signed recordings.
- Project each timeline onto supported action labels, including checkpoint,
  delegation, change snapshot, apply, verify, model, HTTP and tool activity.
  Adjacent identical labels collapse. Ignored activity may occur between
  projected steps. Both performed and failed journal attempts count.
- Count each two- or three-step pattern once per session. With the defaults,
  it must appear in at least two passing sessions and be at least 25
  percentage points more frequent among passing sessions. For example,
  three of four passing runs versus one of four failing runs gives 50 points.
- Select one pattern per final-step category, favoring a larger gap, then
  more passing sessions, shorter patterns and lexical order. Omit oversized
  alternatives. The generated instructions use fixed wording. Similar
  check sources can still measure different work. These associations do
  not establish that an action caused success.

### Review and compare

```python
from sentra_discovery import discover, trial
from sentra_harness import assess

draft = discover(client, parent_id, history_ids, task, signer=key)
print(draft["patterns"], draft["edits"], draft["forks"])
# After reviewing and authorizing a nonempty proposal
receipt = trial(client, parent_id, history_ids, task, signer=key,
                expect=draft["review"])
# After confirming submission and waiting for all siblings to complete
summary = assess(client, receipt, task, draft["edits"])
```

The trial repeats discovery before forking. The digest covers the task,
parent scope, signer, source IDs, projected sequences, check labels and
outcomes, thresholds and proposal. Timing and unrelated activity such
as export audit entries are excluded so that exporting again is possible.
Use the separate composition, validation and held-out testing workflows
before retaining guidance. Discovery alone does not add catalog entries.

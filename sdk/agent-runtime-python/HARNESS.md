# Compare and reuse instruction changes

Use this experimental Python module to test operator-proposed steering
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

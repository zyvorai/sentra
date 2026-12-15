# Review mission decisions across runs

The optional review journal records the outcome of each operator callback.
It supports plan and delivery reviews, plus handoff callbacks when the
installed workflow supports them. Budget increases have their own history
in the [mission dashboard](MISSIONS.md). Existing runMission callers keep
their current checkpoint behavior.

## Run a reviewed mission

Use the deployed agents, runtime URL and credentials described in
[the mission guide](MISSIONS.md). Pick a private directory and an operator
label of 1–64 letters, digits, underscores or hyphens.

```sh
node examples/mission-review.mjs run examples/mission-fixed.json "$HOME/first.json" ops-1
node examples/mission-review.mjs history "$HOME/first.json"
```

The CLI asks for decisions interactively. The terminal contains sensitive
task content. The sibling file first.json.decisions contains only metadata
and hashes. Store it with the checkpoint. Record the latest head hash in a
separate trusted location if you need to detect later truncation or rewriting.

To resume, keep the original configuration and checkpoint. Set REVIEW_HEAD
to the previously saved hash. The CLI checks that the journal still includes
that hash before calling the mission runner.

```sh
node examples/mission-review.mjs resume examples/mission-fixed.json "$HOME/first.json" ops-2 "$REVIEW_HEAD"
node examples/mission-review.mjs history "$HOME/first.json" "$REVIEW_HEAD"
node examples/mission-review.mjs summary "$HOME/first.json" "$HOME/second.json"
```

History and summary work offline. Each history entry gives its sequence,
invocation ID, operator label, phase, optional task ID, request and decision
times, outcome, request digest and chain hashes. The summary counts decisions
by operator and mission. Passing the same mission twice fails. An invocation
appears only if it recorded a decision.

## Embed the journal

```js
import { readMissionDecisions, runReviewedMission } from "@zyvor/sentra-agent/review";

export async function coordinate(client, config, checkpoint, operator, ask) {
  const result = await runReviewedMission(client, config, {
    checkpoint, operator, approve: ask,
  });
  const { head, counts } = readMissionDecisions(checkpoint);
  return { result, head, counts };
}
```

Use a trusted callback that returns literal true only after confirmation.
Supply resume and expectedHead for a verified continuation. Keep using the
reviewed runner for each invocation. Ordinary runMission calls do not append
records and a missing journal without a trusted hash starts a new history.

## Interpret the evidence

- Each decision is recorded before its callback returns to the workflow.
  An approval means the callback consented. It does not prove dispatch,
  delivery or successful completion. A crash during a prompt may leave no
  entry. The runner requests fresh decisions on resume.
- The operator label is supplied by the caller. Authenticate people in
  your application before assigning labels. The local hash chain checks
  consistency. Anyone able to replace the file can rebuild it. A trusted
  prior hash protects the prefix through that entry. Store newer hashes
  separately as the journal grows.
- Request hashes cover the original JSON before the callback can mutate
  its copy. They can reveal repeated requests and permit guessing simple
  content. Protect the files and reports, even though they omit prompts,
  answers, feedback, credentials and callback error text.
- Verification or persistence failure stops the reviewed workflow. A process
  crash may leave a .decisions.lock file. Confirm the writer is gone before
  removing that lock. Each decision rewrites the local journal atomically,
  so use this for bounded mission histories.

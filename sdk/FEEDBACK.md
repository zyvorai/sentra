# Turn feedback into regression tests

Use a finished session to capture a behavior the agent should preserve.
For example, a billing agent might return a number without its currency.
Rate the run down and supply the exact text a corrected response should contain.

## Review feedback

Use the complete snapshot for an agent to find sessions where reviewers
disagree. The summary counts votes and distinct sessions separately. It
includes session IDs, agent names and versions, but omits reviewer identities,
notes and correction text. A rating filter such as `rating="down"` is useful
for a work queue, but hides opposing votes.

```python
from sentra_agent import Client, preview_regression, review_feedback

client = Client()
report = review_feedback(client.list_feedback(agent="billing"))
print(report["versions"])
print([row["session_id"] for row in report["sessions"] if row["disputed"]])
```

```js
import { Sentra, previewRegression, reviewFeedback } from "@zyvor/sentra-agent";

const client = new Sentra();
const report = reviewFeedback(await client.feedback.list({ agent: "billing" }));
console.log(report.versions);
console.log(report.sessions.filter(row => row.disputed).map(row => row.session_id));
```

A new vote replaces the same person's previous rating, note and correction
on that run. Use one snapshot per report. User tokens identify the reviewer
automatically. Operators may supply a user_id on behalf of a reviewer.

## Rate and preview

Set SESSION_ID to a finished session you intend to rate. Choose one SDK.
The rating writes to the runtime. Previewing the regression is local.

```python
import os

sid = os.environ["SESSION_ID"]
run = client.get_session(sid)
client.rate_session(sid, "down", note="Missing currency", correction="INR")
votes = client.session_feedback(sid)
preview = preview_regression(run, votes, case_name="invoice currency")
print([check["kind"] for check in preview["checks"]])
```

```js
const sid = process.env.SESSION_ID;
const run = await client.sessions.get(sid);
await client.feedback.rate(sid, "down", { note: "Missing currency", correction: "INR" });
const votes = await client.feedback.forSession(sid);
const preview = previewRegression(run, votes, { case_name: "invoice currency" });
console.log(preview.checks.map(check => check.kind));
```

Pass the session feedback response in its original order, oldest first.
The general feedback list is newest first. Sentra uses the last session
rating across all reviewers when saving. A new vote between preview and
save can change the resulting checks. Inspect the returned evaluation set.

- Every case requires completion. A completed run rated down requires a correction.
- A correction produces a contains check. Keep it within 2,000 UTF-8 bytes even
  though feedback itself allows 2,000 Unicode characters.
- Without a correction or a negative rating, a positive run cost produces
  a maximum cost check at twice that cost, rounded up to four decimal places
  with a minimum of USD 0.01. Supply the final USD cost as the optional
  `cost` argument to preview it. If `cost_unknown` is true, the runtime may
  add a cost check when saving.

## Save after review

Saving copies the original input into an evaluation set. Check that it is
appropriate to retain and replay. The preview omits input but may include
the correction text. Keep it out of shared logs.

```python
suite = client.save_as_eval(sid, name="Billing regressions", case_name=preview["case_name"])
```

```js
const suite = await client.feedback.saveAsEval(sid, {
  name: "Billing regressions", case_name: preview.case_name,
});
```

To append instead, pass an existing evaluation set as `target` to the preview
to check agent compatibility, duplicate case names and the 50-case limit.
Replace `name` with `eval_id` when saving. The runtime checks the current
set again. After a timeout, inspect the set before retrying. Each save
without an eval ID creates a new set. Saving alone does not run the cases.

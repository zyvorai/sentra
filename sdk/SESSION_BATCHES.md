# Recover a partially submitted agent batch

Use a stable request ID for each task. Keep the original request list in your application and reuse the same runtime and user scope. Both SDKs return results in request order, so a Python producer and a JavaScript worker can inspect the same batch.

## Before submitting

1. Choose a unique `(agent, request_id)` pair per task. The runtime scopes the key to the agent. Include a workload identifier to avoid reusing keys across users or imports. IDs allow 1–128 ASCII letters, digits, dots, underscores, colons and hyphens.
2. Supply optional `input`, `user_id`, `start_policy` and `ttl_seconds` fields as needed. Omit unused options. Use JSON values and represent integer identifiers larger than 2^53 − 1 as strings.
3. Plan the batch. Both clients validate the full list before contacting the runtime. A nonempty plan reads visible sessions once and issues no creation requests. Invalid requests and inventory retrieval failures raise exceptions.
4. Submit when ready. Submission reads the inventory again, checks for conflicts and sends only missing requests. Each worker submits one request at a time.

## Reading the outcome

| State | Meaning | Next step |
| --- | --- | --- |
| `existing` | One matching session was visible, including previously finished runs. | Inspect its session ID. |
| `missing` | Planning found no visible match. | Check the runtime and identity scope before submitting. |
| `conflict` | Multiple records shared a key, or the visible session differed from the request. | Inspect the original request and existing session. This blocks the batch before any writes. |
| `accepted` | A create response matched the requested task. The runtime may have reused a concurrent creation. | Track the session separately for its final outcome. |
| `rejected` | The runtime returned an HTTP 4xx response other than 408. | Inspect the HTTP status and resolve the cause. |
| `unknown` | The client could not confirm the outcome, for example after a timeout, server error or mismatched reply. | Run the read-only plan again before considering another submission. |
| `skipped` | The client did not submit this request. | Resolve the conflict or stop condition before resuming. |

The result also includes the zero-based index, agent, request ID, session ID when confirmed, and HTTP status when available for an error. Keep these identifiers private if they carry business information.

## Recovery limits

The clients compare agent, request ID, JSON input, start policy and parentage, plus the owner and lifetime when explicitly supplied. Lifetime is measured from the admission and expiry timestamps. Omitted owners can be assigned by the runtime. Unpinned batches do not compare deployment versions.

Planning sees only sessions visible to the caller. A missing record can also mean the session was removed or access changed. The runtime's request ID lookup protects repeated creation while the matching record exists. Planning and submitting are separate operations. They do not provide an atomic transaction or an exactly-once guarantee.

After a lost response, wait for the runtime to settle and plan the same requests again. Keep original keys on retries. A new key can launch a second run. The SDKs do not automatically retry a write, cancel running agents or roll back accepted work.

## Require an approved deployment

Save the full lowercase SHA-256 digest from your approved deployment alongside each task.
Keep it unchanged across retries. When any row has an `expected_digest_sha256`, every
row must have one and each agent must use a single digest. Enable the strict option
on both calls to catch an import that dropped the field from **all** rows.

```js
import { reviewBatch } from "@zyvor/sentra-agent";

const jobs = requests.map(row => ({ ...row, expected_digest_sha256: approved.get(row.agent) }));
const options = { requireVerified: true };
const plan = await client.sessions.planBatch(jobs, options);
if (!reviewBatch(plan).blocked.length) {
  const outcomes = await client.sessions.submitBatch(jobs, options);
  console.log(reviewBatch(outcomes));
}
```

```python
from sentra_agent import review_batch

jobs = [dict(row, expected_digest_sha256=approved[row["agent"]]) for row in requests]
plan = client.plan_batch(jobs, require_verified=True)
if not review_batch(plan)["blocked"]:
    outcomes = client.submit_batch(jobs, require_verified=True)
    print(review_batch(outcomes))
```

Planning compares the 12-character version in session inventory with the digest prefix.
An absent or different version is a conflict. An existing match skips creation, so it
cannot attest to the full historical digest or check what is deployed today.
For missing tasks, the runtime checks all 64 characters on each
`POST /v1/sessions/verified`. An older host returning 404 or 405 gets no fallback
write. A deployment can change between writes. The default stop policy lets
in-flight calls settle and leaves queued tasks skipped.

## Review a plan or submission

Pass the complete ordered outcome array to the review helper. It returns a total
and zero-based row indexes without copying inputs, session IDs or request IDs.

| Group | Meaning and next action |
| --- | --- |
| `confirmed` | Existing or accepted. Follow the session for execution results. |
| `changed` | HTTP 412. Review the deployment before approving any new digest. |
| `blocked` | Conflict or other rejection except 429. Resolve the cause first. |
| `replan` | Missing, skipped, unknown or throttled. Respect backoff and read inventory again before writing. |

`complete` means all rows have confirmed admission, including an empty batch.
The helper performs no network calls. Keep the complete original list for the next
plan so conflicts remain visible.

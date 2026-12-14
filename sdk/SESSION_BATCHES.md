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

The clients compare agent, request ID, JSON input, start policy and parentage, plus the owner and lifetime when explicitly supplied. Lifetime is measured from the admission and expiry timestamps. Omitted owners can be assigned by the runtime. The clients do not compare a deployment version or guarantee that an agent has not changed since the original submission.

Planning sees only sessions visible to the caller. A missing record can also mean the session was removed or access changed. The runtime's request ID lookup protects repeated creation while the matching record exists. Planning and submitting are separate operations. They do not provide an atomic transaction or an exactly-once guarantee.

After a lost response, wait for the runtime to settle and plan the same requests again. Keep original keys on retries. A new key can launch a second run. The SDKs do not automatically retry a write, cancel running agents or roll back accepted work.

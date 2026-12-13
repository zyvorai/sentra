# Reviewing agent approvals

Open **Approvals** to see the oldest pending requests first. The console refreshes the visible page every five seconds. Overdue means waiting at least one hour. This label does not determine runtime expiry.

## Review a request

1. Search by request ID, run ID, agent, kind, subject, prompt, decision note or recorded decision maker. Request previews and structured actions are excluded from search. Filters apply to the entire returned list before the first 25 matches are displayed.
2. Open **Review** to inspect the available preview, planned action or file changes. The run link opens the related session. A changeset without recognizable change details cannot be approved from this view. Reopen the review to retry the lookup.
3. Optionally write a decision note. The audit log records it and the agent may receive it. Avoid secrets. Closing a review or filtering out its card discards the draft.
4. Select **Approve** or **Deny** and confirm the individual request. Back returns to the draft. Egress uses the runtime's default one-time scope.

The console checks the latest request before submitting. If another reviewer has resolved it or the preview changes, review again. This client check is separate from the write. The runtime remains responsible for authorization, expiry, signature requirements and concurrent decisions. If submission fails, inspect the updated history before retrying.

## Interpret outcomes

**Decided** includes expired requests. An approval records the decision. A separate **Change not applied** message means execution failed. The corresponding filter finds these records without changing their recorded decision. Expand decision details to see notes and any reported policy identity or grant scope.

Summary counts cover the whole returned queue before filtering. Median decision time uses approvals and denials with valid nonnegative elapsed times, including automated decisions. Expired requests and missing timestamps do not contribute. The console shows the sample count.

## Verification

Run npm test and npm run build under web, then node approval-review-smoke.mjs with Chromium. The smoke test uses a mocked gateway and exercises changed previews, confirmation, note submission and history beyond 50 records. No live approvals are needed.

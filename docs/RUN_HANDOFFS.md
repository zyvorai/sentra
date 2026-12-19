# Hand off a finished run to a specialist

Open **Runs → Handoffs** or choose **Hand off** beside a finished run. Viewers can inspect visible follow-ups. Starting a session requires write access.

## Example

After a deployment fails, select the finished session, choose a different deployed agent and select **diagnosis**. Write a brief such as “The canary failed its health check after the configuration change. List the evidence needed to distinguish a bad port from a startup timeout.” Include only information appropriate for the recipient.

1. Read the source timeline. Choose diagnosis, recovery, verification or decision review. The recipient starts cold and receives a new task written by the operator.
2. Optionally include the source outcome and counts of passed checks, failed checks, unchecked items, remaining work and rollback entries. A missing or inconsistent report prevents preparing that optional summary. The console does not copy raw report text, prior input, credentials or approvals.
3. Preview the complete request. Its request ID includes the source session ID, the assignment type and a random suffix. The recipient has its own deployment permissions, credentials and costs. Choose a restricted deployment when needed. The advice-only instruction does not enforce tool restrictions.
4. Confirm to start. The console re-reads the source and checks its owner, version, status, update time and event sequence. The verified session API checks the recipient deployment digest. If the deployment changed, edit the request, refresh deployments and review a new preview.

## Recover from an uncertain start

Check the Runs list before restarting. While a preview stays open, retrying confirmation reuses the reviewed ID and payload. If a matching session appears in the poll, the console links it and disables another confirmation. Editing, closing the view or reloading discards the in-memory preview. A new preview gets a new ID and can start a separate billable session.

## Track the queue

Use the recipient and state filters to isolate work. Failed and expired sessions share a queue. Completed and cancelled sessions stay separate. An elapsed deadline takes precedence over a waiting flag. Running sessions without updates for 15 minutes are marked quiet, which does not prove they stalled. Follow the recipient link to investigate.

Handoffs are independent operator starts. The console recognizes a request ID convention in the visible session list. It does not establish authenticated lineage, transfer a parent budget or authorize access to another session. A missing source stays unavailable. Use the audit records to verify provenance. The filtered JSON export includes counts by assignment and state without IDs, names or briefs.

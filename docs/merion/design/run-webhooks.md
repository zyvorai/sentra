# Run webhooks

**Status:** built, default off. Tested against a local receiver.

`ZYVOR_AGENT_RUN_WEBHOOK` (https, or http to loopback) with `ZYVOR_AGENT_RUN_WEBHOOK_SECRET`. Seven events are sent:
`run.started`, `run.finished`, `run.hibernated`, `run.resumed`, `run.approval_decided`, `goal.status_changed` and
`goal.step_changed`. Every body also carries an `event` field with the same name. Headers match the approval webhook:
`x-zyvor-event: <event name>` and `x-zyvor-signature: sha256=<hex HMAC-SHA256 of the body>`. Bodies carry ids and
statuses only, never free text.

Verified end to end on a lab host: `run.started`, `run.finished`, `run.hibernated`, `run.resumed`,
`run.approval_decided` and `goal.status_changed`. `goal.step_changed` is covered by unit tests only.

## run.finished

Sent once when a session first moves into a final status (completed, failed, cancelled, expired). Body: `session_id`, `agent`, `agent_version`, `status`, `started_at`, `finished_at`. No error text, input, output or user:
a receiver that needs more asks the operator API. The hook sits where the store changes a session's status, so every path
that ends a run sends it, and a session already final does not send a second one.

## Not done

- The approval request webhook already exists separately.
- Journaling a final failure: an event the receiver never accepts is dropped after 24 hours with a warning in the log (nothing is journaled).
- Per-event secrets or several receivers.

## Durability

Each event is written to `<state dir>/run-webhook-spool/` before it is sent and removed when the receiver answers 2xx. A failed delivery stays
there and is retried every minute, and once at start, so a restart or a receiver outage loses nothing for up to 24 hours. Delivery is at least
once: a receiver that answers after the runtime gave up may see an event twice. Dedupe on the whole body (or on `event` plus the id fields and `at` / `decided_at`): `session_id` alone is not enough, because one run sends several events, and goal events carry no `session_id`.

## run.started

Sent once when a session first goes from creating to running, with `session_id`, `agent`, `agent_version` and `started_at`. A resume from hibernation is not a start. Same signature, header and spool as `run.finished`.

## run.hibernated and run.resumed

`run.hibernated` is sent when a session reaches the hibernated status; `run.resumed` when it goes from hibernated back to running. Fields: `session_id`, `agent`, `agent_version`, `at`.

## run.approval_decided

Sent once when an approval is approved, denied or expires. Fields: `approval_id`, `session_id`, `kind`, `status`, `decided_at`. The prompt, subject, comment and planned action are never sent; ask the operator API for them.

## goal.status_changed and goal.step_changed

Sent when a saved goal's status changes (`open`, `blocked`, `done`, `cancelled`) and for each existing plan step whose status changes (`pending`, `running`, `blocked`, `done`, `skipped`). A new goal or a new step is not a change. Fields: `goal_id`, `agent`, `status`, `at`, plus `step_id` for steps. Titles, details, errors and inputs are never sent.

# Run webhooks

**Status:** built, default off. Tested against a local receiver.

`ZYVOR_AGENT_RUN_WEBHOOK` (https, or http to loopback) with `ZYVOR_AGENT_RUN_WEBHOOK_SECRET`. One `run.finished` event
is POSTed when a session first moves into a final status (completed, failed, cancelled, expired). Headers match the
approval webhook: `x-zyvor-event: run.finished` and `x-zyvor-signature: sha256=<hex HMAC-SHA256 of the body>`.

Body: `session_id`, `agent`, `agent_version`, `status`, `started_at`, `finished_at`. No error text, input, output or user:
a receiver that needs more asks the operator API. The hook sits where the store changes a session's status, so every path
that ends a run sends it, and a session already final does not send a second one.

## Not done

- Other events (goal and step lifecycle, approvals decided, hibernated). The approval request webhook already exists.
- Journaling a final failure: an event the receiver never accepts is dropped after 24 hours with a log line.
- Per-event secrets or several receivers.

## Durability

Each event is written to `<state dir>/run-webhook-spool/` before it is sent and removed when the receiver answers 2xx. A failed delivery stays
there and is retried every minute, and once at start, so a restart or a receiver outage loses nothing for up to 24 hours. Delivery is at least
once: a receiver that answers after the runtime gave up may see an event twice, so dedupe on `session_id`.

## run.started

Sent once when a session first goes from creating to running, with `session_id`, `agent`, `agent_version` and `started_at`. A resume from hibernation is not a start. Same signature, header and spool as `run.finished`.

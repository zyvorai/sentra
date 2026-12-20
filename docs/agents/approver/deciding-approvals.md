---
title: Deciding approvals
sidebar_position: 0
---

# Deciding approvals

An approval is a request from an agent run for a human decision before something happens: sending a message, spending money, reaching a host that is not on its allowlist, or a custom step the agent author defined. The run waits until you decide, or until the request expires.

## What an approval shows

| Field | Meaning |
|---|---|
| `kind` | `send`, `purchase`, `egress` or `custom` |
| `subject` | the short target: a recipient, a host |
| `prompt` | the question, in the agent's words |
| `planned_action` | structured detail of what will run if you approve (for example `{"to": "finance@corp.com", "subject": "Weekly report"}`) |
| `session_id` | the run that asked |

## Before you approve

1. Read `planned_action`, not only the prompt. The prompt is text the agent wrote; the planned action is what will actually be done.
2. Check the `subject` is who or what you expect.
3. If the run was started by an email or other outside input, remember it is treated as untrusted and the session carries a taint such as `email:corp.com`. An outside message can try to talk an agent into asking.
4. For an `egress` approval, approving lifts only the host allowlist. The private-network block and credential host limits still apply afterwards.
5. If unsure, deny. A denial ends the request and the agent sees a refusal.

## Where you decide

- **Console:** the Approvals page lists pending requests.
- **API:** `POST /v1/approvals/{id}` with `{"decision":"approved"}` or `{"decision":"denied"}`. For an `egress` approval add `"scope":"once"` (default) or `"session"`.
- **CLI:** `sentractl approval list|approve|deny`.
- **Chat or phone:** if the operator connected Slack, Teams, Telegram or a phone app, the request can reach you there. When the operator requires a phone signature, chat messages carry no approve buttons and you must decide in the phone app.

## Open a test approval

To practise, or to test a webhook or chat delivery, you need an approval to decide. Only a running session can ask: `POST /v1/approvals` answers 409 `session is not active` for a session that has already finished (per the code). So first start an agent that stays running for a while.

1. Make a waiting agent and deploy it (see the [first agent guide](../developer/first-agent.md#an-agent-that-stays-running-for-testing-approvals)). `sentra-agent init waiting-agent.ts interactive` writes an agent that waits up to 60 seconds for a steer message, so you have about a minute.
2. Start a session and note its `id`:

```bash
A="Authorization: Bearer $SENTRA_AGENT_TOKEN"
curl -s -X POST -H "$A" -H 'content-type: application/json' \
  $SENTRA_AGENT_URL/v1/sessions -d '{"agent":"waiting-agent","input":{}}'
```

3. While the session is active, open the approval (fake values):

```bash
curl -s -X POST -H "$A" -H 'content-type: application/json' $SENTRA_AGENT_URL/v1/approvals -d '{
  "session_id": "<id>", "kind": "send", "subject": "someone@example.invalid",
  "prompt": "Send the weekly report?", "planned_action": {"to": "someone@example.invalid"}}'
```

It answers with a `pending` approval. Decide it with `POST /v1/approvals/{id}` and `{"decision":"approved","comment":"test"}`; a second decision answers 409.

A decision made with the operator token shows `decided_by: null` in the record: it is not attributed to a person. Use a user token with the `approve` scope when you want the decision tied to someone.

## What the system enforces

Checked on a lab host with one pending `send` approval for a run started for user `alice`:

| Attempt | Result |
|---|---|
| a user token for `alice` without the `approve` scope | 403 |
| a user token for another user (`bob`) with the `approve` scope | 404 (it is not bob's approval) |
| `alice` with the `approve` scope | decided |
| deciding an already decided approval | 409 `approval is already decided` |

A pending approval that times out becomes `expired` and cannot be decided afterwards.

## What gets recorded

Opening an approval writes a `planned` audit entry; your decision writes `approved` or `denied`. The entry holds the approval id and your comment, never the message body. See the [auditor guide](../auditor/verifying-the-record.md).

## Verified on 2026-12-20, lab host, what ran

- Opening a `send` approval with `POST /v1/approvals` against a running session of a waiting agent (`pending`), deciding it with `{"decision":"approved","comment":...}` (`approved`), and deciding it again (409).
- With `ZYVOR_AGENT_APPROVAL_WEBHOOK` and `ZYVOR_AGENT_APPROVAL_WEBHOOK_SECRET` (a fake secret) set to a local listener, the webhook was delivered and an HMAC-SHA256 of the body, recomputed, matched the `x-zyvor-signature` header after its `sha256=` prefix.
- Earlier, on 2026-12-18: the four attempts in the table above, the pending list, and the two audit entries.

## Not verified

- The console Approvals page: it was not opened in a browser and no decision was made there.
- `sentractl approval list|approve|deny`: the `sentractl` binary was not built on the lab host, so none of these commands was run.
- Chat and phone delivery, `egress` and `sentinel` approvals, and expiry.
- The 409 `session is not active` answer for a finished session (read from the code, not run).

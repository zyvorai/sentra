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

## What was checked

On 2026-12-18 on a lab host: opening a `send` approval, the four attempts above, the pending list, and the two audit entries. Not checked: the console Approvals page, chat and phone delivery, `egress` and `sentinel` approvals, expiry, the CLI commands.

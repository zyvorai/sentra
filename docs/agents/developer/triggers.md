---
title: Triggers
sidebar_position: 1
---

# Run an agent from a schedule, a webhook, a GitHub event or an email

All trigger routes need the operator token except the signed hook itself (`/v1/hooks/{id}`), which proves the caller with a signature instead.

```bash
H=$SENTRA_AGENT_URL; A="Authorization: Bearer $SENTRA_AGENT_TOKEN"; J='content-type: application/json'
```

## Cron schedule

```bash
curl -s -X POST -H "$A" -H "$J" $H/v1/schedules \
  -d '{"agent":"ops-healthcheck","cron":"*/5 * * * *","input":{}}'
```

The cron has five fields and is read in UTC. A bad expression is refused with `400 cron must have 5 UTC fields: minute hour day month weekday`; an unknown agent gives 404. List with `GET /v1/schedules`, remove with `DELETE /v1/schedules/{id}` (204).

## Signed webhook

```bash
R=$(curl -s -X POST -H "$A" -H "$J" $H/v1/webhooks -d '{"agent":"ops-healthcheck","input":{}}')
# the answer holds "id" and a one-time "secret": keep the secret, it is not shown again
```

The caller signs the exact body bytes with HMAC-SHA256 and sends the hex digest:

```bash
BODY='{"event":"ping"}'
SIG=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
curl -s -X POST $H/v1/hooks/$ID -H "x-zyvor-signature: sha256=$SIG" -H "$J" -d "$BODY"
```

| Result | Meaning |
|---|---|
| `202 {"session_id": ...}` | a session started |
| `401 invalid webhook signature` | the signature is missing or wrong |

The route does not use the bearer token. Delete the webhook with `DELETE /v1/webhooks/{id}`.

## GitHub events

A webhook also accepts GitHub's `X-Hub-Signature-256` header. Create it with an `events` list and only those event types run an agent:

```bash
curl -s -X POST -H "$A" -H "$J" $H/v1/webhooks -d '{"agent":"ops-healthcheck","events":["pull_request"]}'
```

A `pull_request` delivery signed with the secret gave `202`; a `push` delivery gave `200 {"event":"push","ignored":true}`. Use the secret as the GitHub webhook secret.

## Email

Sentra has no mail server. A relay you run posts one normalized message to a webhook created with `kind: "email"`:

```bash
curl -s -X POST -H "$A" -H "$J" $H/v1/webhooks \
  -d '{"agent":"inbox","kind":"email","senders":["@corp.com","ceo@other.org"],"bounds":{"max_runs":100}}'
```

`senders` is required (exact addresses, or `@domain` for that domain only). The relay signs and posts `{message_id, from, to, subject, text, received_at}` like any hook. Answers: `202` started, `200 {"ignored":true}` sender not listed, `200 {"duplicate":true}` the `message_id` already ran, `401` bad signature, `413` too large, `429` the bounds are used up. The run's input carries `email.untrusted: true` and the session starts tainted as `email:<domain>`.

**The relay must check SPF, DKIM and DMARC before it posts.** Sentra sees only the address the relay sends, and the signature proves only that the relay sent it.

## Loops

`POST /v1/loops` repeats a session. It must carry a `bounds` object; without it the call fails with `422 missing field bounds`. Set at least one of `max_runs`, `max_duration_secs`, `max_cost` or `max_no_progress`.

## What was checked

On 2026-12-18 on a lab host: schedule create, bad cron (400) and delete; signed webhook with a good (202), wrong (401) and missing (401) signature; GitHub-style hook with a matching and a filtered event; loop without bounds (422). The email trigger was checked live on an earlier day (202 with taint, duplicate 200, ignored 200, bad signature 401).

Not checked: a schedule firing at its time, a loop run to its bound, a real GitHub delivery, a real mail relay.

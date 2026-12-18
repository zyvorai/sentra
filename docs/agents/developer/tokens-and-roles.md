---
title: Tokens and roles
sidebar_position: 2
---

# Tokens and roles

| Credential | Who holds it | Reaches |
|---|---|---|
| Operator token (`ZYVOR_AGENT_API_TOKEN`) | the operator, your backend | every runtime route |
| User token (`kut1.…`) | one end user, minted by your backend | that user's own sessions, and little else |
| Webhook secret | a system that calls `/v1/hooks/{id}` | only that hook |
| Console login | people using the web console | what the gateway allows for their role |

Never give an operator token to a browser or a customer. Mint a user token for them.

## Mint a user token

```bash
curl -s -X POST -H "Authorization: Bearer $SENTRA_AGENT_TOKEN" -H 'content-type: application/json' \
  $SENTRA_AGENT_URL/v1/user-tokens \
  -d '{"user_id":"alice","scopes":["read","run"],"ttl_seconds":600}'
```

The answer holds the token (it starts with `kut1.`). Scopes are `read`, `run` and `approve`; the default is all three. `ttl_seconds` sets the lifetime; it is held between 60 seconds and seven days.

## What a user token can do

Checked with a token for `alice` with scopes `read` and `run`:

| Call | Result |
|---|---|
| start a session (`POST /v1/sessions`) | 201 |
| list agents (`GET /v1/agents`) | 403 |
| create a webhook | 403 |
| deploy an agent (`POST /v1/agents`) | 403 |
| decide an approval without the `approve` scope | 403 |

Routes that touch a session, thread, goal or approval also check that the object belongs to the token's user. The [API reference](api-reference.md) lists for every route whether a user token can call it and with which scope. Routes that change what the platform does (deploy, webhooks, schedules, evals, purge, fork) are operator only.

Revoke a user's tokens with `POST /v1/users/{id}/revoke-tokens`.

## The console gateway

People signing in to the console go through the gateway (`sentrad`), which holds the operator token and forwards only the routes it knows, by role. Admin-only routes include schedules, webhooks, tool servers, evals, alerts and halt. A non-admin's requests are narrowed to their own user and agents, and ownership of goals and threads is checked before forwarding. The generated [API reference](api-reference.md#console-gateway) has the full table.

## Other tokens

Export tokens (`POST /v1/export-tokens`) are scoped, short-lived credentials for audit and trajectory export. Agent identity tokens (`POST /v1/agents/{name}/identity-token`) prove which agent made a call to a third party and need `ZYVOR_AGENT_RECORDING_KEY`. Both are operator-minted.

## What was checked

On 2026-12-18: minting a token and the five calls in the table above on a lab host. The scope and own-object rules come from the generated reference, which is built from the code.

Not checked: token expiry, revocation, export tokens, identity tokens, console roles end to end.

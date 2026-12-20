---
title: Write, deploy and run a first agent
sidebar_position: 0
---

# Write, deploy and run a first agent

This guide takes an agent from a file to a finished session using the SDK command `sentra-agent`. It assumes an installed platform ([install guide](../operator/install.md)) and a FluxVM template with Node.js, here called `node22-agent`.

## Set up the CLI

The SDK is not published to a registry. Use it from a clone of the repository:

```bash
cd sentra/sdk/agent-runtime
npm install
export SENTRA_AGENT_URL=http://127.0.0.1:${SENTRA_RUNTIME_PORT:-9096}   # your runtime API port (9096 is only the default)
export SENTRA_AGENT_TOKEN="$(cat $SENTRA_HOME/secrets/runtime_token)"
node src/cli.js --help
```

Without `npm install` the command fails with `Cannot find package 'esbuild'`. In the examples below `./src/cli.js` stands for the same command. The old name `fabric-agent` and the old variables `FABRIC_AGENT_URL` and `FABRIC_AGENT_TOKEN` still work.

## Deploy an example that needs nothing

`examples/agent-runtime/ops-agent.ts` is a plain Node health check. It needs no credential and no outside host:

```bash
node src/cli.js deploy ../../examples/agent-runtime/ops-agent.ts \
  --name ops-healthcheck --template node22-agent
```

It prints `Deployed ops-healthcheck@<version>` and a `sha256:` digest. The version is the first 12 characters of the digest, and every session records the version it ran.

## Start a session and read the result

```bash
A="Authorization: Bearer $SENTRA_AGENT_TOKEN"
curl -s -X POST -H "$A" -H 'content-type: application/json' \
  $SENTRA_AGENT_URL/v1/sessions -d '{"agent":"ops-healthcheck","input":{}}'
```

The answer holds the session `id` and `"status":"creating"`. Poll `GET /v1/sessions/{id}` until the status is `completed` or `failed`; a cold start took about 16 seconds and the whole run under a minute on the lab host.

**The agent's answer is not in the session record.** On a completed session `GET /v1/sessions/{id}` shows `"result": null` and `"output": null`. Read the answer from the event log: `GET /v1/sessions/{id}/events` holds an event of kind `session.result` whose data is what the agent returned.

```bash
curl -s -H "$A" $SENTRA_AGENT_URL/v1/sessions/$ID/events | jq '.'   # look for the "session.result" event
```

(The exact JSON wrapper around the event list was not recorded; filter on the kind `session.result`.)

| Status | Meaning |
|---|---|
| `creating` | the sandbox is starting |
| `completed` | the agent returned |
| `failed` | `error` says why |

Read the `error` field and the event kinds before guessing. Two useful ones: `sandbox.broker_unreachable` means the sandbox cannot reach the egress broker (fix the broker address in the [install guide](../operator/install.md)), and `session.failed` carries the reason, for example `credential 'anthropic' is not granted to this agent`.

To remove a test session: `DELETE /v1/sessions/{id}` cancels it, then `POST /v1/sessions/{id}/purge` erases the record.

## An agent that stays running, for testing approvals

`sentra-agent init <file> [echo|interactive|model]` writes a starter agent. The default `echo` returns its input and ends at once. `interactive` waits up to 60 seconds for a steer message (`ctx.nextSteer`), so the session stays active while you test something against it, for example [opening a test approval](../approver/deciding-approvals.md#open-a-test-approval):

```bash
node src/cli.js init waiting-agent.ts interactive
node src/cli.js deploy waiting-agent.ts --name waiting-agent --template node22-agent
```

`init` refuses to overwrite an existing file. The `model` starter calls `ctx.model.chat` and needs a [model socket](model-socket-and-guardrails.md).

## An agent that calls a model

`examples/agent-runtime/agent.ts` calls a model through the host's egress broker, so the API key never enters the sandbox:

```bash
node src/cli.js deploy ../../examples/agent-runtime/agent.ts \
  --name research-agent --template node22-agent \
  --credential anthropic --allow-host api.anthropic.com
```

Two things must be true first:

1. The runtime has a credentials file that names the variable holding the key (`ZYVOR_AGENT_CREDENTIALS_FILE`, see the install guide). Otherwise deploy fails with `credential 'anthropic' is not configured`.
2. The deploy grants the credential (`--credential`) and the host (`--allow-host`). A credential that exists but is not granted ends the session with `credential 'anthropic' is not granted to this agent`.

## Where to go next

- [Model socket and guardrails](model-socket-and-guardrails.md): a model endpoint, PII checks, which hosts an agent may reach.
- [Triggers](triggers.md): run an agent on a schedule, a signed webhook, a GitHub event or an email.
- [Tokens and roles](tokens-and-roles.md): give a person or another system limited access.
- [Evals and the CI gate](evals-and-ci.md): test an agent and block a release that regresses.
- [API reference](api-reference.md): every route, generated from the code.

## Verified on 2026-12-20, lab host, what ran

Clean-room run on a Linux lab host, with its own home and ports: `node src/cli.js deploy` of `ops-agent.ts`, a session from `creating` to `completed` (about 5 polls at 4 seconds; startup 16 s), and the result read from the `session.result` event. Earlier, on 2026-12-18: the `broker_unreachable` event with a loopback broker, the `not granted` failure, session cancel and purge, and the old `fabric-agent` names.

A waiting agent made with `init ... interactive` was run for the approval test. Deploying with `--credential anthropic` was refused before a credentials file existed and accepted after one (with a fake key).

## Not verified

- Deploying `agent.ts` with a real model key, and the `init ... model` starter against a real model.
- A template other than `node22-agent`; the console's Deploy dialog.
- The `npm install` step on a machine without an npm cache: the clean-room run used an offline npm cache.
- The exact JSON shape of the events list (only the `session.result` kind was checked).

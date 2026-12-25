---
title: "Agent runtime overview"
sidebar_position: 9
---

<!-- GENERATED FILE. Do not edit. Source: agent-runtime/README.md. Run `python3 scripts/docs/sync_entry_docs.py` to regenerate. -->
# Sentra Agent Runtime

The agent runtime deploys JavaScript or TypeScript agents (or a coding-agent CLI such as `claude`, `codex`, `gemini` or `opencode`) like serverless functions, and gives every session its own durable FluxVM Linux sandbox. Provider keys stay on the host: an egress broker injects them after a request leaves the guest. Every session has a resumable event journal, and risky steps wait for a person.

The runtime is intentionally a standalone component in the Sentra repository. It consumes FluxVM's existing `/v1/sandboxes` API directly and does not alter the existing `sentrad` VM API or backend workspace.

For bounded calculations in Rust, see [Native Python cells](https://github.com/zyvorai/sentra/blob/main/agent-runtime/PYCELL.md).

## Architecture

```text
agent.ts -> sentra-agent deploy -> immutable bundle
                                 |
SDK / HTTP -> Agent Runtime -----+---- durable session/event state
                  |              |
                  |              +---- host credential descriptors -> host env
                  |
                  +---- FluxVM /v1/sandboxes -> one Linux sandbox/session
                                      |
                                   worker.mjs
                                      |
                              session capability only
                                      v
                              host egress broker
                                      |
                      inject provider key after VM boundary
                                      v
                       OpenAI / Anthropic / any HTTPS API
```

Provider secret values are never serialized into agent deployments, session records, guest files, environment variables, or API responses. The guest receives only a random session-scoped egress capability. The broker validates the session, immutable agent version, destination host, credential grant and credential host before resolving the provider secret from the host environment.

## Quick start

You need a working FluxVM server, and a FluxVM sandbox template with Node.js 20 or later. See [Host requirements](operator/runtime-reference.md#host-requirements).

```bash
cd agent-runtime
export ZYVOR_AGENT_API_TOKEN="$(openssl rand -hex 32)"   # the runtime refuses to start without a token
cargo run --release --locked --bin sentra-agent-runtime
# public API on 127.0.0.1:9096; the egress broker listens on 0.0.0.0:18082 (firewall it to sandbox networks)
```

Tests, with no FluxVM and no model key:

```bash
cargo test --manifest-path agent-runtime/Cargo.toml --lib
bash agent-runtime/tests/session-ci.sh
```

For a real install on one host (binaries, secrets, the egress broker address, the console), follow the [install guide](operator/install.md). To deploy and run an agent, follow [Write, deploy and run a first agent](developer/first-agent.md).

## Documentation

Guides by role are in [`docs/agents/`](index.md).

| You want to | Read |
|---|---|
| Install and operate the platform | [Install on one Linux host](operator/install.md) |
| Look up an environment variable | [Environment variables](operator/environment.md) (generated from the code) |
| Write, deploy and run an agent | [First agent](developer/first-agent.md) |
| Call the HTTP API | [API reference](developer/api-reference.md) (generated from the code) |
| Run agents from a schedule, webhook, GitHub event or email | [Triggers](developer/triggers.md) |
| Use a model through the host, and filter personal data | [Model socket and guardrails](developer/model-socket-and-guardrails.md) |
| Decide approval requests | [Deciding approvals](approver/deciding-approvals.md) |
| Verify the audit record and evidence packs | [Verifying the record](auditor/verifying-the-record.md) |
| Look up a control or behaviour (containment, egress modes, skills, credentials, warm pools, hibernation, CI) | [Runtime reference](operator/runtime-reference.md) |

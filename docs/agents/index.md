---
title: Agent platform guides
sidebar_position: 0
slug: /agents
---

# Agent platform guides

Sentra's agent platform runs agents (JavaScript or TypeScript, or a coding-agent CLI) in sandboxes, holds their model keys on the host, asks people before risky steps, and keeps a signed record. Pick the guide for your role.

| You are | You want to | Start here |
|---|---|---|
| **Operator** | install it, set secrets and model keys, back up, check what each setting does | [Install on one Linux host](operator/install.md), then [Environment variables](operator/environment.md) |
| **Developer** | write and deploy an agent, start it from a schedule, webhook, GitHub event or email | [First agent](developer/first-agent.md), then [Triggers](developer/triggers.md) |
| **Developer or integrator** | let a person or another system use the API with limited access | [Tokens and roles](developer/tokens-and-roles.md), then the [API reference](developer/api-reference.md) |
| **Developer** | test an agent and stop a bad release | [Evals and the CI gate](developer/evals-and-ci.md) |
| **Anyone using the console** | find your way around the agent pages | [Console tour](console/tour.md) |
| **Approver** | decide what an agent asks to do | [Deciding approvals](approver/deciding-approvals.md) |
| **Auditor or security reviewer** | check the record and evidence, know what it proves | [Verifying the record](auditor/verifying-the-record.md) |

## How the parts fit

```
 person ── console (sentrad, HTTPS) ──┐
 your backend ── runtime API ─────────┼──► agent runtime ── sandbox (FluxVM) ── agent code
 webhook / schedule / email relay ────┘          │
                                                 ├── egress broker ──► model and other hosts (keys stay here)
                                                 ├── approvals ──► console, chat, phone
                                                 └── audit journal ──► evidence packs
```

## What these guides were checked against

Each guide ends with what was run, when and where, and what was not. They were written from a clean install on one Linux host. Not yet written: a guide for the outbound integrations (Slack, Teams, Telegram, OTLP, SIEM export, MCP and A2A), most of which have not been run against a real service. Until then, see `agent-runtime/README.md` and `docs/merion/design/`.

## Names

The product used to be called Fabric. The commands `fabric-agent`, the variables `FABRIC_AGENT_URL` and `FABRIC_AGENT_TOKEN`, and the class `Fabric` still work as aliases for `sentra-agent`, `SENTRA_AGENT_URL`, `SENTRA_AGENT_TOKEN` and `Sentra`.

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
| **Operator or developer** | send approvals, runs and the audit journal to other systems | [Outbound integrations](developer/integrations.md) |
| **Operator or developer** | connect an agent to a model, check prompts for personal data | [Model socket and guardrails](developer/model-socket-and-guardrails.md) |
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

Each guide ends with what was run, when and where, and what was not. They were written from a clean install on one Linux host. The chat, phone, Vault, MCP and A2A integrations have not been run against a real service; the integrations page lists where each is described.

## Names

The product used to be called Fabric. The commands `fabric-agent`, the variables `FABRIC_AGENT_URL` and `FABRIC_AGENT_TOKEN`, and the class `Fabric` still work as aliases for `sentra-agent`, `SENTRA_AGENT_URL`, `SENTRA_AGENT_TOKEN` and `Sentra`.

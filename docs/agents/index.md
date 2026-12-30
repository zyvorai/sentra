---
title: Agent platform guides
sidebar_position: 0
slug: /agents
---

# Agent platform guides

Sentra's agent platform runs agents (JavaScript or TypeScript, or a coding-agent CLI) in sandboxes, holds their model keys on the host, asks people before risky steps, and keeps a signed record. Pick the guide for your role.

## Which guide is for me

| You are | You want to | Start here |
|---|---|---|
| **Platform operator** | install it, set secrets and model keys, connect the sandbox host, back up and restore, check what each setting does | [Install on one Linux host](operator/install.md), then [Environment variables](operator/environment.md) and the [Runtime reference](operator/runtime-reference.md) (containment, egress modes, skills, credentials, warm pools, hibernation) |
| **Agent developer or integrator** | write and deploy an agent, start it from a schedule, webhook, GitHub event or email, call the API, limit what a caller can do | [First agent](developer/first-agent.md), [Writing and publishing skills](developer/skills.md), [Triggers](developer/triggers.md), [Tokens and roles](developer/tokens-and-roles.md), [API reference](developer/api-reference.md) |
| **Agent developer or integrator** | connect an agent to a model and check prompts for personal data; send approvals, runs and the audit journal to other systems; test an agent and stop a bad release | [Model socket and guardrails](developer/model-socket-and-guardrails.md), [Outbound integrations](developer/integrations.md), [Evals and the CI gate](developer/evals-and-ci.md) |
| **Approver** | decide what an agent asks to do | [Deciding approvals](approver/deciding-approvals.md) |
| **Console user** | launch and watch runs, read traces and cost, find your way around the agent pages | [Console tour](console/tour.md) |
| **Auditor or security reviewer** | check the record and evidence, know what it proves | [Verifying the record](auditor/verifying-the-record.md) |

Two pages are generated from the source and stay current by construction: the [API reference](developer/api-reference.md) (every route, who may call it) and the [environment variables](operator/environment.md) (every setting, default and meaning). The [runtime overview](runtime-readme.md) is the mirrored `agent-runtime/README.md`.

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

---
title: Console tour
sidebar_position: 0
---

# A tour of the agent console

Sign in at the console address from the [install guide](../operator/install.md) as `admin` (or a user your operator created). The **Agents** menu in the top bar holds the pages below; the pill under it shows what is running now.

## Registry

![Registry page with two deployed agents](img/registry.png)

The page `Agents > Registry` has one card per deployed agent: its template, owner, **what it can reach** (hosts and secrets), run count, success rate, last run, and each version's record. A badge shows its state (here `Sealed` for an agent with no outside hosts and `Scoped` for one allowed a single host). Buttons: **Run**, **Run options**, **All runs**, **Versions**, and **Deploy agent** at the top right. Links under the title lead to warm pools, **Alerts**, **A2A remotes** and **Email triggers**.

## Launch

`Launch` starts a coding agent against a repository and a task. It asks you to review the agent's access and delivery settings before it starts.

## Runs

Every run, newest first, filtered by `All`, `Running`, `Completed`, `Failed` or `Cancelled`. Open one for a step-by-step timeline.

## Approvals

![Approvals page](img/approvals.png)

Requests that wait for a person, oldest first. The tiles count **Overdue** (waiting at least an hour), **Expired**, **Failed to apply** and the **median decision time**. Tabs: **Waiting** and **Decided**. Filters: search, agent, kind, outcome. How to decide well is in the [approver guide](../approver/deciding-approvals.md).

## Evals

Saved eval sets per agent, with **New eval**, **Run**, **Results**, **Compare runs** and **Review readiness**. The result of each run is kept per agent version, so you can see whether a new version got better or worse. See [Evals and the CI gate](../developer/evals-and-ci.md).

## Triggers

What starts agents without you: schedules, webhooks and watched folders, with **New schedule**. See [Triggers](../developer/triggers.md).

## Alerts

`Registry > Alerts` holds up to 20 rules for latency and spend (`Rules (0 of 20)` on a new install) and the recent alerts. **Add rule**, then **Save rules**.

## Agent audit trail

The journal of actions and decisions with a live view (**Pause live updates**), filters, paging and a numbered entry list; select an entry to see its context. **Verify recordings** opens the recording check. The chain and what it proves are in the [auditor guide](../auditor/verifying-the-record.md).

## Governance

One page for control: **Emergency stop** (**Stop all agents**), **Pause one agent**, the **Evidence pack** (**Download**, or a readable copy to print), the **Controls map**, your execution quotas and the **Decision queue**.

## Usage

**Usage and budgets**: what you have used against your limits, model spend across agents, and a batch planner.

## What was checked

On 2026-12-18 on a clean install (current `main`, built from a fresh clone, admin sign-in through the gateway): the ten pages above loaded and showed the headings, buttons and tiles described, with two deployed agents, eleven runs and one decided approval. Two screenshots are included; no secrets or tokens are visible in them.

Not checked: a non-admin user's view, the phone layout, every button's action (this tour reads the pages; it does not use each control), the Launch form's submission, the Deploy agent dialog, the light theme (the screenshots are the dark theme). One request returned a 404 in the browser console during the tour; it was not investigated.

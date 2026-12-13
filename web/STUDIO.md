# Agent Studio

Open **Agent Studio** in the agent navigation at `/app/studio`.
Start with parallel review, deployment checks or a single task. Templates
supply example text and dependencies. Choose deployments that accept text
and give them the repository or service context they need.

1. Select a node to edit its ID, deployment and task. IDs must be unique.
2. Use **Add after selected** to create a dependent step. Clear its
   prerequisites to run independently. The editor disables cycles.
3. Choose a parallel limit from 1 to 8. A plan can contain up to 24 steps.
4. Inspect every task before running an imported plan. Each step starts a
   separate potentially billable session with that deployment's permissions.
5. Run and confirm. Use **View run** to open the existing session details
   in another tab for logs, approvals and lifecycle controls.

A dependency means the upstream session must complete successfully. It
does not transfer output. A session that reports a failed test as a normal
result still counts as completed. Use agents that signal failures through
the session status. Failed, expired or cancelled steps skip downstream work.

## Monitoring

Studio polls active sessions every 2.5 seconds. A failed status request
holds new work until status is known. A failed launch pauses scheduling.
Check Runs before retrying. Studio reuses its original request ID while
the plan remains open. Deduplication depends on server session retention.

Pause stops polling and admission. Detaching or navigating away also
discards the in-page queue. Active sessions can continue to accrue costs.
Use the Runs page for any remote cancellation. There is no automatic
recovery after closing the page.

## Transfer a plan

Export JSON saves task text and deployment names locally. Keep sensitive
information out of the plan. Import accepts the Studio subset of SDK
workflows and rejects additional fields to avoid losing settings.
For a separate run with durable local checkpoints, use the
[workflow CLI](../sdk/agent-runtime/WORKFLOWS.md).

```sh
fabric-agent workflow validate studio-workflow.json
fabric-agent workflow run studio-workflow.json state.json
```

## Verification

From web, run `npm test`, `npm run build` and `node studio-smoke.mjs`.
The smoke test uses the repository's browser harness with mock sessions
on desktop and phone. Set PUPPETEER_EXECUTABLE_PATH for system Chrome.

## Rehearse a workflow

Expand **Rehearse workflow** to simulate the plan locally. This does not create sessions, call a model or reserve resources. You can rehearse an incomplete template. Unassigned steps have no deployment-specific limit, and live launch still requires valid deployments and task text.

1. Open **Step estimates and deployment limits**. Enter a duration in whole seconds per step (1–86,400). The 60-second default is an assumption. Optionally enter a USD estimate per step with up to six decimal places. Zero is an explicit price. If any simulated session lacks a price, the total is unavailable.
2. Choose a step under **Simulate failure**. It consumes its estimated time and cost. Its descendants are skipped. Independent branches continue.
3. Inspect the timeline and compare parallel limits from one through eight. The suggested setting is the smallest limit that achieves the shortest time for the selected scenario. Applying it changes the editable workflow limit without starting the workflow. Switch back to **All steps succeed** to check the normal path.
4. Download a simulation report to keep the estimated timings, cost, step IDs, deployment names and simulated outcomes. Task text is excluded. Treat names as potentially sensitive.

The timeline shows elapsed time from workflow start. Queue time begins when dependencies have completed and ends when a slot opens. Waiting times can overlap across branches. The total queue time sums those waits and may exceed elapsed time.

Studio checks each deployment's reported maximum concurrent sessions as well as the workflow limit during rehearsal and live scheduling. For example, if three independent steps target a deployment capped at one session, they run sequentially even with a workflow limit of three. An unrelated ready step using another deployment may still start.

These checks count sessions within the current workflow. The runtime also sees other workflows and clients. External load, changes to deployment limits, per-user quotas, setup time, polling, approvals and retries can change actual admission and timing. The runtime remains authoritative.

Estimates are temporary and reset when the step ID or deployment list changes. The workflow JSON format excludes rehearsal settings. Simulated failures never carry over into execution.

After building web, run node studio-rehearsal-smoke.mjs and node studio-smoke.mjs with Chromium to exercise the rehearsal and launch flows using mocked services.

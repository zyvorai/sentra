# Operations Lab

Open **Agents → Operations Lab** at `/app/operations-lab`. Use a deployment with restricted tools, credentials and egress. A proposal-only instruction describes the intended task. The deployed agent's policy determines what it can actually do.

## Walk through an incident

1. Choose an incident objective, optionally select a VM and sample its last 200 console lines. Compare the captured CPU, memory and power state with a proposed target. Log counts are hints. Zero matches do not establish health.
2. Select up to three deployments. Suggestions use manifest metadata. Review the actual names, skills and permissions. Assign specialist roles to split diagnosis, recovery and verification, or keep the same assignment for independent comparisons.
3. Review the JSON for each cold start. The optional scenario includes resource state, counts and checks. The lab omits VM names, raw log text and saved notes from the generated scenario. Anything you type in the objective goes to the selected deployments.
4. Confirm once. Each seat starts independently and can incur costs. Closing the page does not cancel sessions. If a response is lost, check sessions before retrying that seat. A fresh review creates new request IDs.
5. Inspect checked work, gaps and rollback evidence. Use the run page for detailed review. A finished session can be the parent of a new cold start with a revised objective.

## Scope of the first release

| Capability | Available in the lab | Further work |
| --- | --- | --- |
| Agent Arena | Parallel starts, fixed trials, host comparisons and human review | Scheduled suites and shared reviews |
| Time Machine | Parent-linked retries of finished runs with fresh input | VM checkpoint restoration |
| AI SRE | Console signal counts and incident assignments | Multi-source incident correlation |
| Production Twin | In-browser resource and state rehearsal | Isolated workload replicas |
| Agent Desktop | On-demand browser snapshots when supported | Interactive remote desktop |
| Agent Marketplace | Installed skill filtering and existing marketplace link | Compatibility checks during installation |
| Self-healing infrastructure | Recovery checks and rollback review | Policy-gated execution and validation |
| Agent Swarm | Up to three independent specialist assignments | Inter-agent handoffs |
| Enterprise Knowledge Brain | Search eligible saved memory and follow source links | Cross-source retrieval |
| Agent Live Studio | Polled status, event counts and existing live view | Synchronized playback |
| Autonomous Migration Agent | Migration waves, live readiness checks, downtime stress tests and agent review | Destination verification and cutover automation |
| Private AI Factory | CPU, memory and GPU placement estimates | Inventory-backed reservation and provisioning |

The capacity planner uses manually entered limits per wave. It places each workload in the first wave with enough room and lists blocked workloads separately. Plans stay in the browser and reserve no resources.

## Gateway contract

The console sends `POST /api/sessions/verified` with `request` and `expected_digest_sha256`. The gateway requires write access, applies the ordinary session ownership and tenant rules to the nested request and forwards it to `/v1/sessions/verified`. An unavailable endpoint or rejected pin fails that seat. There is no unverified fallback. A 412 requires reviewing the current deployment again.

## Checks

From `web/`, run `npm run typecheck`, `npm test -- --maxWorkers=3` and `npm run build`. With Chromium installed, run `node operations-lab-smoke.mjs` after building to exercise desktop and mobile views with mocked APIs. The Rust unit test is named `verified_envelope_never_downgrades_an_invalid_pin`.

## Repeatable Arena benchmarks

1. Select one to three deployments under Agent Arena. Detach any previous run before starting a trial. Use restricted deployments even for synthetic tasks. The fixture's tool restriction is a prompt instruction.
2. In **Arena benchmarks**, choose memory pressure, disk exhaustion, migration cutover or GPU placement. Read the facts and expand the review criteria. The criteria stay in the console.
3. Choose **Review benchmark launch** and inspect the exact request. The synthetic task replaces the normal objective, specialist roles and VM scenario for this launch. Confirm to start one cold session per deployment. Each repetition requires fresh confirmation and may incur costs.
4. Repeat with another agent or version. Use **Refresh trial history** to load the latest visible sessions. The console matches the full versioned task input, including ordered facts, and requires an independent cold session with a lab request ID. This filter helps locate similar runs. It does not authenticate how a run originated.
5. Compare two finished sessions. The default candidate is the newest finished run, and the default baseline is the previous one. Change either selection to compare a different pair. Timing shows median startup per deployment version across available samples. Missing times are excluded. This measures startup only.
6. Inspect changed checks and open each linked run in a separate tab. A matching source and label identify a check. Added and removed checks are reported separately. Duplicate identities or mismatched reports block the comparison. Empty reports provide no evidence of correctness.
7. Grade each response against the three criteria. A partial review stays incomplete. Download the JSON before switching runs, comparing again, refreshing or leaving. Ratings live only in the current view. The download includes session identifiers, deployment names and versions, timings, counts, criteria and ratings. It omits task inputs, raw host check labels and logs.

Operators can compare deployments with different policies and resources. Review those differences before attributing a change to the agent version. The console neither ranks agents automatically nor promotes deployments.

## Rehearse a live migration

Expand **Live migration rehearsal** and choose **Refresh migration evidence**. This reads the VM inventory, host readiness, migration records and runtime capabilities. Select the running VM and the backend you have verified on both hosts. A capability listing alone does not establish which backend serves a VM. Evidence expires after five minutes. Refreshing clears the manual confirmations.

### Estimate the window

Replace the example inputs with measured values. Enter whole MiB, MiB/s and seconds. Use effective payload throughput after protocol overhead. Include freeze, switching, startup and validation in the fixed overhead.

- During pre-copy the backlog falls by transfer speed minus the dirty data rate each second, down to zero.
- At freeze, writes stop. Estimated downtime equals fixed overhead plus the remaining data divided by transfer speed, rounded up to whole seconds.
- The stress case reduces transfer speed by the selected percentage. A positive pre-copy window with no net progress yields no downtime estimate. A zero window models freezing immediately.
- Minimum pre-copy time is the shortest whole-second lead that fits the downtime budget under constant rates. This simplified model excludes bursts, page churn after catch-up, device state and unexpected retries. Measure those separately and allow margin.

For example, with 92,160 MiB remaining, 128 MiB/s throughput, 16 MiB/s dirtying and 600 seconds of pre-copy, 24,960 MiB remain. With 60 seconds of overhead, downtime is 255 seconds. A 20% throughput reduction raises the estimate to 454 seconds. A five-minute budget puts this rehearsal on hold.

### Review a decision

Check the assumptions, then confirm a tested restore, destination compatibility, backend, competing operations and rollback ownership. The ordinary migration inventory cannot rule out native or external jobs. Verify those independently. Missing host evidence, warnings, incompatible capabilities, active jobs or an infeasible stress window keep the rehearsal on hold. Even a clear result requires operator review.

Download the local JSON or select up to three restricted deployments in Agent Arena and choose **Review with selected agents**. Hold cases can be reviewed too. The request includes the model, timing, capability flags, blockers and manual attestations. It omits VM names, host addresses and raw API responses. Inspect the preview before confirming a paid or privileged agent run. The instruction to avoid tools is advisory. The planner itself starts no migration, reserves no capacity and changes no VM.

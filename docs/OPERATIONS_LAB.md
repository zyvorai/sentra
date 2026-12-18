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
| Agent Arena | Parallel starts and side-by-side host evidence | Repeatable benchmark suites |
| Time Machine | Parent-linked retries of finished runs with fresh input | VM checkpoint restoration |
| AI SRE | Console signal counts and incident assignments | Multi-source incident correlation |
| Production Twin | In-browser resource and state rehearsal | Isolated workload replicas |
| Agent Desktop | On-demand browser snapshots when supported | Interactive remote desktop |
| Agent Marketplace | Installed skill filtering and existing marketplace link | Compatibility checks during installation |
| Self-healing infrastructure | Recovery checks and rollback review | Policy-gated execution and validation |
| Agent Swarm | Up to three independent specialist assignments | Inter-agent handoffs |
| Enterprise Knowledge Brain | Search eligible saved memory and follow source links | Cross-source retrieval |
| Agent Live Studio | Polled status, event counts and existing live view | Synchronized playback |
| Autonomous Migration Agent | Migration mission and local CPU/memory waves | Storage, network and cutover automation |
| Private AI Factory | CPU, memory and GPU placement estimates | Inventory-backed reservation and provisioning |

The capacity planner uses manually entered limits per wave. It places each workload in the first wave with enough room and lists blocked workloads separately. Plans stay in the browser and reserve no resources.

## Gateway contract

The console sends `POST /api/sessions/verified` with `request` and `expected_digest_sha256`. The gateway requires write access, applies the ordinary session ownership and tenant rules to the nested request and forwards it to `/v1/sessions/verified`. An unavailable endpoint or rejected pin fails that seat. There is no unverified fallback. A 412 requires reviewing the current deployment again.

## Checks

From `web/`, run `npm run typecheck`, `npm test -- --maxWorkers=3` and `npm run build`. With Chromium installed, run `node operations-lab-smoke.mjs` after building to exercise desktop and mobile views with mocked APIs. The Rust unit test is named `verified_envelope_never_downgrades_an_invalid_pin`.

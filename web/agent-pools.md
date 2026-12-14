# Agent warm pools

Administrators can open Registry → Agent warm pools to inspect prewarmed
agent sandboxes. These are scoped to the active agent version and separate
from the virtual machine pools in the infrastructure console.

## Check a group

1. Search by agent name or manifest owner. Clear the configured-only option
   to include agents whose target is zero.
2. Start a check. At most four pool reads run concurrently. Stop preserves
   completed results. Retry missing requests only failed or skipped agents.
3. Filter for below-target pools, slow transitions, registry mismatches or
   burst shortfalls. Expand a pool to inspect individual sandbox states and
   follow a claiming session when its ID is available.
4. Refresh the registry after a promotion. Refresh clears previous readings.
   Different agents can have different snapshot times, particularly after
   a retry. The age shown is measured at receipt of each snapshot.

The gateway permits administrators to read GET /api/agent/agents/{name}/warm-pool.
The runtime's POST reconciliation operation is not exposed through this route.
An unavailable response or inconsistent membership stays outside the totals.
A valid snapshot with a changed target or version contributes to inventory
but is excluded from the burst estimate.

## Interpret the scenario

The planner assumes simultaneous starts on otherwise idle agents. It applies
each manifest concurrency limit first. Each ready sandbox can cover one
admitted start. The rest lack ready capacity. Claims in progress, reconciliation,
future replenishment, scheduling delays and existing workload are excluded.
A missing concurrency cap leaves the requested burst uncapped in this estimate.

For five starts, a cap of three and one ready sandbox, one start has warm
capacity, two lack ready capacity and two exceed the cap. Surplus on another
agent cannot cover this shortfall. No sessions start during the simulation.

Five minutes is the default review threshold for transition age. It does not
change the runtime's own timeout. Invalid or future timestamps have unknown
age. The JSON download includes aggregate inventory and scenario counts for
the entire checked scope, excluding names, session IDs and sandbox details.

## Verification

Run npm test, npm run typecheck and npm run build from web. With
PUPPETEER_EXECUTABLE_PATH set to Chromium, run node agent-pools-smoke.mjs
for desktop and phone checks with fixture responses. From backend/sentrad,
run cargo test agent_warm_pool_is_admin_read_only to check gateway routing.

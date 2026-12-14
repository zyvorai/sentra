# Comparing agent replays

Open **Compare replay history** beside the latest replay in version history,
or follow **Replay history** in the rollout review. Administrator access is
required. The console reads existing records. It does not start new sessions.

## Workflow

1. Choose an agent and a selected replay. The latest appears first. Check the
   number of results received before interpreting an in-progress replay.
2. Choose a reference replay for the same agent. To examine a new version,
   use an earlier version as reference. The comparison follows your selection
   even when the timestamps are reversed.
3. Select **Stopped finishing** to see original runs that finished on the
   reference replay and stopped finishing on the selected one. **Recovered**
   is the reverse. A replay error is recorded separately because the outcome
   is unknown. Compare steps opens the two candidate sessions.
4. Use the selected replay section to search notes or original versions,
   filter by verdict, and compare an original session with its replay.
   A word overlap score measures text similarity, not correctness. Replays
   refuse writes, so inspect blocked actions before attributing a failure to
   a code change.

## Reading the totals

Replay samples can differ. Each pair requires the same unique original
session ID and original version on both sides. Duplicate, missing or
conflicting rows remain unmatched. A partial result may change on refresh.

The first cost section compares original and replay costs. The matched
section compares the two replay costs on shared originals. Both include
only pairs with two completed outcomes and finite nonnegative reported
costs. The ratio divides total selected cost by total comparison cost.
A zero denominator has no ratio. The runtime also records zero when the
session did not report cost, so these are estimates.

The JSON download always covers the full selected replays, regardless of
local search or transition filters. It contains counts, completion flags
and cost totals. Session IDs, agent and version labels, notes, and timestamps
are omitted. The browser receives the full replay list in a single request.
Refresh and reset loads it again and restores the initial selection.

## Local verification

Run npm test, npm run typecheck and npm run build from web. Set
PUPPETEER_EXECUTABLE_PATH to Chromium and run node replay-history-smoke.mjs.
The smoke test uses synthetic gateway results on desktop and phone layouts.

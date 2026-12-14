# Build and monitor agent goals

Open **Goals → Build a plan**. The original short form remains available
for goals that still need a planner.

## Author a goal

1. Start blank, use a starter, copy an established plan or import a local
   template. Hiding the builder keeps the draft on the page. Navigating away
   or reloading clears it.
2. Choose a deployed agent, give the goal a title and describe success.
3. Add up to 20 steps. Duplicate or reorder them and verify the sequence.
   Restore returns to the snapshot before the latest layout change,
   discarding subsequent edits.
4. Enter step instructions or supply explicit JSON. With no explicit input,
   the worker supplies the goal and step information. Explicit JSON replaces
   that default. Keep each serialized input within 16 KiB and quote large
   integer identifiers to preserve precision.
5. Set the attempt limit from 1 to 10. The session estimate assumes every
   step consumes every attempt. It excludes planning sessions and work
   delegated by individual runs.
6. Review the complete request and choose **Save inactive goal**. The goal
   is open with automatic runs off. Check the queue before retrying an
   unconfirmed save. A second submission could create a duplicate.

A step approval pauses progress **after** the step session succeeds.
It cannot prevent an external action inside the session. Review the
agent's action permissions and repeatability before enabling automatic runs.

## Reuse plans

Copying takes the goal title, description, agent, retry setting, step titles
and approval settings. The runtime can overwrite step details during execution,
so copies omit those details along with JSON inputs, previous session IDs,
operator bindings and execution history. Pending proposals are excluded.

A downloaded template uses the sentra.goal-template.v1 schema and includes
draft instructions and approval reasons. Step JSON inputs are omitted.
Review the unencrypted preview before sharing. Imports are local, limited
to 1 MiB and reject unexpected fields. Verify imported text and re-enter
required inputs before saving. Loading a file never submits a goal.

## Monitor work

Queue filters combine with search and phase filters. The current step is
the first step that is neither complete nor skipped. Sort by retry time,
remaining work or total step attempts. The audit link opens the latest
session attached to that step.

Retry eligibility uses the browser time at the last successful list refresh.
A timestamp in the past does not guarantee immediate dispatch. Approval
refusal, approval waiting and exhausted attempts are separate states.
A running session can continue even with automatic dispatch switched off.

The queue export contains the filtered rows in display order with ordinal
numbers, counts, queue states and retry limits. It omits names, identifiers,
inputs, timestamps, descriptions and errors.

## Verification

From the web directory with Chromium available, run

```sh
npm test
npm run typecheck
npm run build
node goal-builder-smoke.mjs
node goal-review-smoke.mjs
```

Both browser fixtures use synthetic records and intercepted gateway requests.

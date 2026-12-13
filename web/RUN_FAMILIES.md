# Investigating delegated runs

Open **Runs → Run families** or follow **Run family** on a run detail page.
A link such as `/app/runs?family=<session-id>` focuses on that member inside
its family. Access is determined by the current session list.

1. Choose **Open after parent** to find nonterminal children whose immediate
   parent has finished. This can include intentional background work.
2. Search for an agent or apply a status filter. A single match keeps its
   entire visible family in the results. Counts include contextual rows.
3. Inspect a family and follow a parent, open its audit events, or select
   two sessions to compare. Choosing a third replaces the oldest selection.
4. Download the current family as JSON for offline analysis.

## Reading the timeline

Only explicit `parent_session_id` links in the last successful response are
used. An unavailable parent starts a partial family at its visible child.
Two children referencing the same absent parent remain separate. A circular
chain is displayed with one edge removed at the earliest cycle member.
Neither case triggers additional lookups or changes stored sessions.

The span covers the earliest start through the latest end, including gaps.
Completed, failed, cancelled and expired sessions end at their last update.
Other sessions extend to the last successful refresh, including hibernation.
Peak overlap counts simultaneous open intervals, excluding their end points.
These estimates cannot measure CPU time or active workers. Missing, reversed
or future-start intervals remain visible but are excluded from calculations.

## Export

The `sentra.run-family.v1` report numbers rows from one, using a null parent
for the displayed root. It includes the link issue, overlap, span, omitted
interval count, status, depth, duration and open-after-parent flag.
Unavailable durations are null. The report omits identifiers, agent names,
inputs, error messages and absolute timestamps. Review before sharing since
execution patterns and timings may still be sensitive.

## Local checks

From the web directory with dependencies and Chromium installed, run

```sh
npm test
npm run typecheck
npm run build
node run-families-smoke.mjs
```

The browser check uses local fixtures for both desktop and phone layouts.

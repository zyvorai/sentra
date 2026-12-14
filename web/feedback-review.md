# Reviewing run feedback

As an administrator, open Runs → Review feedback. The page reads the current
ratings from GET /api/agent/feedback once. Refresh and reset replaces the
snapshot and clears the selection. The gateway enforces administrator access.

## Investigate a change

1. Select an agent and a vote window. Compare the number of votes behind each
   positive percentage before drawing conclusions. One run can have several
   reviewers. The runtime retains each person's latest vote on that run.
2. Select a version card to narrow the queue. Choose disputed ratings to find
   runs with both vote directions, or downvoted without correction to find runs
   where nobody in the window supplied a suggested answer.
3. Search a note, correction or run ID. Expand the matching run to see all of
   its votes in the window. Dates apply to votes, independent of run start time.
4. Select two runs to compare their steps. Changing filters clears the pair.
   To create a regression case, open the source run and check the most recent
   feedback first. The runtime uses the latest feedback when saving a case,
   which may differ from the correction found by search.

## Sharing results

Export summary downloads JSON covering every filtered run, including results
beyond the visible page. Group numbers correspond to the displayed cards and
can change when filters change. The file excludes names, versions, identifiers,
filter text and comments. Small groups can still reveal individual ratings.
The gateway returns all feedback in one response. Filters and pagination run
in the browser and do not reduce that payload.

## Verification

Run npm test and npm run typecheck from web. After npm run build, run
node feedback-review-smoke.mjs with PUPPETEER_EXECUTABLE_PATH set to Chromium.
The browser test supplies mock votes and verifies read-only requests,
disagreement filtering, JSON export, responsive layout and comparison links.

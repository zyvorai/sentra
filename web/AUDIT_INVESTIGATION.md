# Investigating agent activity

Open **Agent audit** or follow **Open run audit** from a run. Administrators can inspect all recent journal events. Other users select one owned run at a time. The gateway checks ownership and the console rejects a scoped response containing entries for another run. A malformed run link does not fall back to the global journal.

## Find an event

The runtime returns up to the 500 most recent records in the requested scope. The console shows 50 matches per page. Selecting a specific run requests a fresh window for that run, so it can reveal events outside the most recent global window. The page does not retrieve older archives.

- Search by action, subject or run ID. Phase and action options show counts for the loaded window.
- Filter to the last 15 minutes, hour or 24 hours relative to the browser's fetch time. Events without valid times appear only in the full loaded window.
- The summary counts matches, distinct runs, failures and denials across all filtered pages.
- Change pages or select an entry number to pause updates. Resume to fetch the latest snapshot and return to page one. A failed refresh leaves the previous snapshot labeled with its fetch time.

## Review context

The inspector shows up to two events before and after the selected entry from the same run in the loaded window. These neighboring events may fall outside the filters. Events without a run ID have no run context. Run links preserve the run scope only. Search terms and subjects are excluded from URLs.

The global verification result comes from the runtime. A scoped response may omit the total entry count. The inspector compares stored hash references only when the preceding global sequence is present. Gaps are normal for a single run and at the edge of a window. A local match cannot independently verify journal integrity.

## Verification

From web, run npm test and npm run build, then node audit-investigation-smoke.mjs with Chromium available. The mocked browser test exercises 500 entries, desktop and phone layouts, deep links and non-admin scope changes.

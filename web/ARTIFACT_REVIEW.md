# Review agent outputs

Administrators can open **Review artifacts** from Merion history or
**Run artifacts** from a run detail page. The console uses the existing
artifact list and line comparison endpoints. The page makes no writes.

## Locate an output

The inventory requests up to 100 recent outputs. A link from a run applies
a local source filter to this sample. If the run is older than the sample,
an empty result does not establish that the run produced no artifacts.
Remove the source filter to return to the full sample.

Search matches titles, agents, kinds, run and goal IDs, and use cases.
Enable body search to include available text in matching. The setting
affects local search only. The server may return bodies in the initial
response. Previews render text literally and show at most the first 16,000
UTF-16 code units. Totals measure UTF-8 text bytes. Entries without a body
are counted separately.

Expiry groups use the browser clock. The page checks timestamps every
15 seconds and hides expired entries. A missing expiry and a malformed
expiry have different labels. Refresh inventory to request fresh data.

## Compare outputs

1. Choose two entries in order, then compare A to B. Alternatively,
   **Compare previous match** chooses an earlier output with the same
   agent, title, kind and use case within the filtered set. This is a
   suggestion. Matching labels cannot prove a revision relationship.
2. Inspect additions, removals and contiguous groups of edits. Line
   numbers advance independently on each side. Filter lines by literal
   text and operation, then include neighboring lines for context.
   Overlapping context ranges appear once.
3. Swap sides to reverse the comparison or open **Compare source runs**
   if the two artifacts have distinct run links. Each entry also links
   to its source run and audit when available.

The runtime limits comparisons to 2,000 lines per side. The page checks
the returned pair and totals before rendering. Changing inventory filters
or refreshing clears selection and comparison state.

## Export and verify

The sentra.artifact-review.v1 JSON report contains filtered inventory
counts, retention buckets and known byte totals. The comparison export
adds full comparison totals regardless of which lines are displayed.
Neither export includes titles, identifiers, bodies, timestamps or lines.

From the web directory with Chromium available, run

```sh
npm test
npm run typecheck
npm run build
node artifact-review-smoke.mjs
```

The browser fixture uses synthetic records and intercepted API responses.

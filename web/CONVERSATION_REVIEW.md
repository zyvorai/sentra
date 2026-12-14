# Review a conversation across pages

Open **Conversations** and select a thread, or follow **Source conversation**
from a memory entry with a thread ID. The console resolves the ID against
the current conversation list. The URL contains that ID. It does not carry
the message search or grant access to other users.

## Find a message

1. Narrow the conversation list by agent, title, owner or activity.
   The long-conversation filter uses the reported message count. A missing
   count is distinct from a reported zero. List filters leave an open
   conversation visible until you select another one.
2. Choose **Review across pages**, then **Scan conversation**. Opening the
   panel by itself does not fetch more pages.
3. Search the scanned messages by literal text, role or run link. Search is
   case-insensitive and normalizes Unicode compatibility forms.
4. Choose **Show in transcript** to reload the original page, clear the
   page-level filters and focus the matching sequence. Reopen the review
   to see the scan again. The original and scanned views share the same
   selection of up to 20 excerpts.

## How much gets loaded

Each scan request reads a page of 100 messages plus one continuation row.
The next cursor is the last retained sequence, even if sequence numbers
have gaps. The browser checks thread identity when supplied, strict sequence
ordering and message shape before committing a page.

A click loads at most ten pages. Continue for another batch or stop at any
time. Hiding the panel cancels the outstanding scan request. A failed request
can be retried from the last verified cursor. Scans stop at 5,000 messages
or 4 MiB of UTF-8 message text. A message that would exceed the text limit
and all following messages are omitted. Metadata and response overhead are
outside this limit.

**Reached end at scan time** means the final request had no continuation.
Requests do not share an atomic snapshot. Clear and rescan to check new
activity. Clearing the scan keeps explicitly selected excerpts. Switching
threads clears both.

## Read the results

- **Reply times** groups consecutive user inputs until the first assistant
  reply. System events do not end a request. Timing starts at the last user
  message in the group and includes queueing and waits. Median and p95 use
  nearest rank. Missing or reversed timestamps are excluded from timing.
  A trailing request may have a reply outside a partial scan.
- **Linked runs** groups messages by session ID, including nonadjacent
  messages. Jump to the first or last message, open a run or audit record,
  or select two runs for trace comparison. Following another route leaves
  the current conversation and its local selections.
- **Download aggregate JSON** exports counts and timing statistics for the
  entire scanned sample, independent of the active search. The
  `sentra.conversation-review.v1` schema labels coverage and numbers runs
  by first appearance. It omits message contents, timestamps and IDs.
  Aggregate activity can still be sensitive.

The separate excerpt export contains user-selected text. Review and redact
it before downloading. Neither export is encrypted.

## Local checks

Run the following from the web directory with Chromium available.

```sh
npm test
npm run typecheck
npm run build
node conversation-review-smoke.mjs
node transcript-smoke.mjs
node memory-review-smoke.mjs
```

The new fixture covers three pages of synthetic messages with sparse
sequence numbers, jump navigation, selection, comparison links, aggregate
download and absence of writes on desktop and phone.

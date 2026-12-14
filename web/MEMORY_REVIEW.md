# Personal memory in the console

Open **Memory** to review your own entries. Turning memory off stops context
delivery while retaining saved notes. A user must enable memory before adding
a note. Suggestions remain separate until accepted.

## Create and edit

Choose **Add memory** and enter a note, fact or preference. Text is trimmed
and limited to 2,000 UTF-8 bytes. Newlines are allowed. The runtime still
checks content and rejects secrets. Avoid including credentials.

Editing an entry sends changed fields only. Its origin, source, kind and
untrusted warning stay intact. Keep the current expiry, remove it explicitly,
or choose 1–3,650 days from save. Relative expiry is calculated by the server.
Pinning changes priority and does not prevent expiry.

## Review suggestions

Inspect the source run and thread identifier where provided. The untrusted
warning means the proposing session had access to untrusted content. Matching
text ignores case, repeated whitespace and Unicode canonical composition.
Matches may have different origins, kinds or meanings. They are never merged
automatically. Keeping flagged or matching suggestions requires confirmation.

## Preview next-run context

The local estimate uses the latest fetched entries and the browser clock.
It assumes a session started by the current user with an agent that requests
memory. It does not start a session or alter any agent.

1. Exclude suggestions, expired entries and unreadable expiry dates.
2. Put pinned entries first, then order by most recent update within each
   group. Fall back to creation time for older records.
3. Take the first 20 entries or stop before the first entry that would put
   the total above 4,096 UTF-8 bytes. Subsequent smaller entries stay out.

The browser uses millisecond timestamps. Ties, clock skew, concurrent edits
and server-side expiry can change the actual selection. Refresh for changes
made elsewhere. Search and filters do not change the preview.

## Batch priority changes

Filter entries, then select individual rows or all visible entries. Changing
filters clears the selection. Review the count before confirming. The console
sends one PATCH at a time and skips unchanged entries. This is not an atomic
operation. A failure does not roll back earlier changes. Refresh and check
the remaining selections before retrying. There is no automatic retry.

## Local verification

Run the web unit tests, typecheck and production build. With Chromium
available, run both browser fixtures from the web directory.

```sh
npm test
npm run typecheck
npm run build
node memory-review-smoke.mjs
node knowledge-smoke.mjs
```

Both fixtures intercept API requests and operate on synthetic entries.

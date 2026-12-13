# Reviewing agent conversations

Open **Conversations** and select a thread. The main search filters titles, agents and owners. Inside the transcript, search applies to the current page. Combine it with a role and **Linked runs only**. Reset filters to restore the entire page. A run link opens the session behind the message.

The console requests 101 records after the last displayed sequence and shows up to 100. The extra record indicates whether Next is available. First and Previous revisit earlier cursors. Refresh page to check for new messages. A failed request leaves the selection intact and can be retried. Search does not fetch unseen pages.

## Prepare an excerpt file

1. Select up to 20 messages, including messages on different pages. Selection order follows the original conversation.
2. Open **Review selection**. Edit sensitive text, remove messages or restore originals. Edits affect only the draft. Deselecting an excerpt discards its edits.
3. Choose plain text or JSON. Review the exact preview before downloading. The 128 KiB limit includes formatting.
4. Clear the selection when finished. Leaving the page or switching conversations discards the selection. Refreshing a transcript page keeps the selected snapshots.

Both file formats are unencrypted. They include sequence numbers, roles, edited indicators and reviewed text. Thread metadata, owner, timestamps, message IDs, session IDs and unedited originals of modified excerpts are excluded. Text itself can still identify people or contain secrets. No automatic redaction is performed.

Deleting a conversation affects the entire thread regardless of filters or selected messages. Switching threads resets pending deletion confirmation.

## Verification

Run npm test and npm run build from web. Run node transcript-smoke.mjs with Chromium to check desktop and phone layouts using a 503-message mocked thread. The smoke test checks cross-page selection, filtering, exported contents, thread switching and absence of writes.

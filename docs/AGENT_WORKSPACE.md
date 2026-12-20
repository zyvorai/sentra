# Agent workspace

Open **Agents → Workspace** at `/app/workspace` to work across pending
approvals, goals, conversations and personal knowledge notes. The workspace
uses the existing signed-in APIs. If a source fails, its entries disappear
and the remaining lists stay usable. Refresh to retry and update counts.
Counts reflect the loaded sample. The goal list defaults to 100 items.

Search titles, agent names, status labels and note tags. The search does
not inspect prompts, step inputs, messages or note bodies. An agent filter
excludes personal notes and requests without a known agent. **Needs
attention** shows pending decisions, blocked goals, goals needing plans or
plan review, and conversations with a linked run waiting for a person.

Select an item to open it. Changing filters keeps the current detail open.
**Same run** links items through exact session IDs. A conversation needs
a matching agent and owner on its linked run. A shared agent name alone
does not establish a relationship.

- **Approvals** uses the regular decision review, including its fresh
  request check and confirmation. Only pending requests appear.
- **Goals** offers step inspection, planning, plan review, retry settings
  and execution controls. Planning and execution may spend model budget.
- **Conversations** loads the transcript when selected. Use its paging,
  search and excerpt controls. The transcript has its own refresh controls.
- **Notes** reads the selected personal note. Manage notes on the Notes
  page. Sending an instruction never attaches a note automatically.

## Guide a running agent

For a running, non-waiting session with no pending approval, enter an
instruction of at most 4,096 UTF-8 bytes. Review the target and the text,
then choose **Send instruction**. Switching items discards the draft.

The console rechecks the thread, session and approvals before sending
`{ "message": { "instruction": "..." } }` to the existing steer endpoint.
Checks and submission are separate requests. The server enforces write
access and session ownership. A successful response means the runtime
accepted the request. The agent must consume steering messages for it to
take effect. This does not create a message in the chat transcript.

The instruction is recorded in run events. Keep secrets out. If delivery
is unconfirmed, inspect the run events before retrying. The console does
not automatically resend.

## Presence, briefing and voice

Expand **Live agent board and daily briefing**. The initial board uses
the workspace sample. Optional polling refreshes only the board every
15 seconds while the tab is visible. Turn it off to return to the workspace
sample. Completed, failed and expired counts use the last 24 hours by
update time. Running and waiting sessions include older sessions.
Choose a card or type an exact leading `@agent` in search to focus the
inbox. Mentions filter locally and do not notify anyone.

Read counts aloud uses browser speech synthesis and omits names. In an
eligible conversation, open **Voice input** to dictate one instruction
into the editable draft. Some browsers send audio to a remote service.
Use typing where policy prohibits this. Language support depends on the
browser. Review the transcript and explicitly send it. There is no
continuous recording, automatic sending or full-duplex voice call.

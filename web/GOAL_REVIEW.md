# Reviewing agent goals

Create a goal with a title, agent and optional instructions. Agent suggestions come from the console catalog. A manually entered name still works if the catalog is unavailable.

Use **Ask for a plan** to request a planning session. Leave the planner blank for the server default. Planning may incur model charges. A planning session link remains useful if no proposal arrives. Check that session before retrying. The runtime rejects overlapping planner sessions.

## Review the proposal

The console displays proposed steps separately from accepted work. Read the approval requirements and expand each step input. If the planner encountered untrusted content, inspect it before checking the acknowledgement. Rejecting a proposal needs no acknowledgement.

Before submitting a decision the console fetches the goal and compares the proposal with the displayed version. A difference stops submission and refreshes the list. The comparison is a client-side check. The runtime has no conditional decision token, so a concurrent change between the read and the write remains possible. Coordinate with other reviewers.

## Control execution

Approving a plan preserves the existing automatic execution setting. When it is on, the console asks for confirmation because work can start immediately. Otherwise, use **Start automatic runs** on the accepted plan. The console never marks a pending step complete to start work.

- Set one to ten attempts per step. Changing the limit does not reset previous attempts.
- Review blocked reasons, approval links, session links, previous errors and retry times.
- Pause to prevent further automatic starts. Cancellation also turns off automatic execution. Existing sessions may continue.

The visible page checks for updates every 15 seconds. Search covers goal titles, instructions, agents and step titles. Step inputs are excluded. The phase selector shows counts for the entire loaded list.

## Verification

Run npm test and npm run build in web, followed by node goal-review-smoke.mjs with Chromium. The browser test uses mocked responses to change a proposal mid-review and verify that the stale decision generates no write.

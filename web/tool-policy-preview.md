# Previewing agent tool policies

Open Tools as an administrator and choose Edit for a registered server.
The preview evaluates the saved rules and your draft against each distinct
registered tool. It runs locally and never calls the registered tools.
The existing Save rules and Approve actions still change server state.

## Review a draft

1. Change a rule, the dry run setting or the definition hold setting.
   Invalid drafts need correction before a preview can be shown.
2. Compare No reason and Valid reason. To test a boundary, enter the length
   of the reason after trimming, measured in Unicode characters. The broker
   accepts 10 through 300 inclusive. The preview never needs the reason text.
3. Filter by changed behavior or multiple matches. Numbers refer to the
   current draft order. A refusal takes priority over a reason requirement.
   A trailing star matches a prefix. Exact names are case sensitive.
4. Review the impact of definition holds separately. Dry run applies only
   to per-tool rules. A known held definition can still prevent a call.
   If definitions could not load, retry before relying on the preview.
5. Export all preview counts to share totals across the registered list.
   Filters only affect the display. The export includes scenario settings
   and counts and omits server and tool names, rule patterns and events.
6. Reset draft restores the loaded registration. It cannot undo a saved
   policy change or definition approval.

The preview describes the currently loaded registration and definition
snapshot. It does not authenticate a session, check rate limits, contact
an upstream server or guarantee that a tool call will succeed.

## Review recorded events

History loads automatically for servers already in dry run. Use Load dry
run history on other servers to inspect earlier trials. Totals cover retained
events across policy revisions. Searching or filtering by action applies
only to the latest 200 event details returned by the gateway. Follow a run
link to investigate an individual event. Historical events cannot establish
how often a new rule will trigger.

## Local verification

Run npm test, npm run typecheck and npm run build in web. Set
PUPPETEER_EXECUTABLE_PATH to Chromium and run node tool-preview-smoke.mjs.
Desktop and phone checks use a mocked gateway.

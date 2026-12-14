# Agent request policies and session limits

In Registry, choose Deploy agent and expand Request policies and session
limits. Existing defaults are preserved when the controls are untouched.

## Configure outbound requests

Choose how the runtime treats unlisted hosts. Deny is the default. Ask
requests operator review. Sentinel delegates initial review to the host's
configured reviewer. Operator configuration determines whether the reviewer
can grant access. Set an approval timeout of 5–240 seconds or leave it blank
to use runtime defaults.

Add allowed hosts above the controls. To limit brokered requests, choose
Add host rule and select an existing host. Enter HTTP methods separated by
commas or whitespace, one path prefix per line, or a maximum body size in
bytes. Leave a field blank to omit that condition. Remove a rule to discard
it. Removing the corresponding host requires resolving the rule before
deployment.

Rules match the named host and subdomains. Within a rule, all specified
conditions must match. Across rules, any matching rule can permit the
request. For example, GET on /reports/ and POST on /submit/ need two
separate rules to keep the methods paired with their respective paths.
A host with no matching rule has no additional method, path or size
restriction from this feature. The coverage list includes parent domains.

The request rules apply to the JSON broker. They cannot inspect methods,
paths or bodies inside encrypted CONNECT tunnels. Existing destination
checks still apply.

## Configure session and response controls

- The write threshold requests review for further brokered writes.
- The request limit caps brokered calls per session, including reads.
- The repeat threshold pauses a session after repeated identical answers
  for the same method, host and path. The minimum is two.
- Sensitive data review holds suspected outbound disclosures for a decision.
- Response checks can flag or block suspected prompt injection and flag
  or redact detected personal data. Detection applies to supported
  uncompressed text responses up to 1 MiB and can miss sensitive content.

Review the normalized rules before deploying. The Registry displays the
active controls and distinguishes conditional host access from sealed agents.
Changing a draft leaves existing agent versions untouched.

## Verification

Run npm test, npm run typecheck and npm run build in web. Set
PUPPETEER_EXECUTABLE_PATH to Chromium and run node deployment-controls-smoke.mjs.
Desktop and phone checks inspect the submitted manifest with a mock gateway.
They do not exercise the runtime broker or send outbound agent requests.

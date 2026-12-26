# Sentra Operator for JetBrains IDEs

Build from this directory using a JDK 21 and an installed IntelliJ platform
IDE (2024.3 or later). Run `IDE_HOME=/absolute/ide/root sh package.sh`.
Install sentra-operator.zip from disk and restart the IDE. Install the
Python SDK from this branch in a private virtual environment first.

Set SENTRA_OPERATOR to the absolute path of its sentra-operator executable,
SENTRA_URL to the runtime HTTPS origin and SENTRA_TOKEN to a scoped user
token in the IDE environment. Use a trusted workstation and projects.
The CLI inherits this environment. Never save a token in project files.

Choose Tools → Sentra Operator. Launch takes a trusted verified request
JSON file containing agent, expected_digest_sha256, request_id and input.
Use Status with the returned session ID. Review Pending approvals and
copy the exact review digest into Approve once or Deny. The CLI rereads
the record before sending. Review large diffs in the runtime console.
Only status snapshots are shown. The plugin does not stream events.

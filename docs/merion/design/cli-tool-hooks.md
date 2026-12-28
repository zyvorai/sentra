# Design: tool-call hooks for coding-agent CLIs

Status: **built for Claude Code, off unless the manifest asks. Not yet run against a real Claude Code CLI.**

Without this, a `claude` session's tool calls are only raw log lines, and a person is asked only if the model prints
`ZYVOR_APPROVAL` or an egress or changeset rule fires.

## This is not a security boundary

The hook, its configuration and the CLI all run inside the guest. What the host records is **the guest's own report**,
and an agent that gains enough access in its guest, or a CLI that does not honour hooks, is not stopped by it. Use it
to see what an agent does and to put a person in front of chosen actions in the ordinary course of its work. What must
hold against a hostile agent belongs in egress rules, credential approvals and changeset review, which the host
enforces. `inner_container: strict` keeps the agent's process from editing the hook files and is recommended with it.

## Turning it on

```json
"runtime": "claude",
"tool_hooks": {
  "rules": [
    {"tool": "WebFetch", "action": "deny"},
    {"tool": "Bash", "action": "require_approval", "when": [{"arg": "/command", "op": "contains", "value": "git push"}]}
  ]
}
```

`"tool_hooks": {}` records calls and refuses nothing. Rules and `when` conditions are those of the
[MCP gateway](mcp-gateway.md#tool-rules), over the CLI's tool names (`Bash`, `Write`, `Edit`, `mcp__*`) and the tool's
input; only `deny` and `require_approval` apply. History conditions count these calls under the server name `cli`.

A text test on a shell command is a convenience, not a filter: the same effect can be written many ways. To have a
person see every command, give `Bash` a `require_approval` rule with no condition.

Other runtimes are refused at deploy, so the setting never looks on while doing nothing.

## How it works

- At session start the host writes the hook script, its config (broker URL, session id and capability) and a managed
  settings drop-in (`/etc/claude-code/managed-settings.d/50-sentra-tool-hooks.json`) into the guest. If it cannot, the
  session fails. A template's own managed settings are not overwritten.
- Before each tool, the hook posts to `POST /v1/tool-gate` on the broker port. The host records and judges the call,
  holds it for a person when a rule asks, and answers allow or deny. On allow the hook says nothing, so it never
  widens what the CLI would do by itself.
- The hook refuses the tool on every failure it can see: no host, a bad answer, a wrong capability, no decision in
  300 s. A paused or halted agent is refused.
- A start hook leaves a marker. If the model replies and the marker is absent, the harness stops the run as failed.
  This catches a CLI or template that ignored the settings; a tool could begin in the instant before the stop.

## What you see

- Timeline events `host.cli_tool` (`started`, `requested`, `finished`) with the tool, decision and a one-line summary
  (command, path or URL; withheld if it looks like a secret). `reported_by` is always `guest_hook`.
- Audit entries `tool.gate` with the tool, decision, reason and the SHA-256 of the input, never the input.
- An approval of kind `tool`, the same one the MCP gateway uses: full input shown while pending (refused if over
  16,000 characters, which includes large file writes), egress approval timeout, at most 8 waiting per session.

## Limits and what is not verified

- Claude Code only. Codex, Gemini CLI and OpenCode have no hooks wired.
- Tests run the real hook script with `node` against the real broker router, and the harness with a stand-in `claude`.
  **No real Claude Code CLI has run with it**, so that the CLI reads the drop-in, runs `SessionStart` before its first
  reply, honours a deny in this permission mode and fails closed on a hook timeout is taken from its documentation.
- The host cannot tell whether the guest asked about every tool it ran.

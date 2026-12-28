# Design: MCP gateway and registry

Status: **built, off until an operator registers a server.**

Agent teams put a gateway between agents and MCP tool servers to get one place for who may call what, how often, and
a record of it. Merion already had the hard parts (the egress broker with host rules, MCP body rules, DLP, taint,
approvals, the vault). This adds the registry and the relay on top, so none of those are re-implemented.

**As built**
- **Registry (operator only).** `GET /v1/mcp/servers`, `GET/PUT/DELETE /v1/mcp/servers/{name}` on the public router.
  An entry has `url` (`https`, or `http` to a loopback address; no credentials in the URL), an optional `credential`
  (a vault name the broker attaches; the agent never sees the value), `tools` (the tool names a `tools/call` may use;
  empty means none) and `max_calls_per_minute`. The name comes from the path. Stored in `mcp_servers.json`; set and
  remove are journaled (`merion.mcp_server.set`, `.removed`).
- **Relay (the cell).** `POST /v1/mcp/{server}` on the broker port, with the same session id and egress capability
  headers as `/v1/egress`. Body: one JSON-RPC 2.0 request. Relayed methods: `initialize`,
  `notifications/initialized`, `ping`, `tools/list`, `tools/call`. Batches and every other method (sampling,
  resources, prompts, completion) are refused with 403. A `tools/call` must name a listed tool.
- **Rate limit** per session and server per minute, in memory (a restart resets it).
- **Journal.** Each call writes an `mcp.call` row with the method, tool name and outcome. Arguments and results are
  never journaled.
- **Then the ordinary broker.** The relay builds an egress request to the server's URL and runs it through the same
  path as any brokered call, so the agent's own host rules, MCP body rules, DLP, taint, write limit and approvals
  still apply. **A registry entry is necessary, not sufficient:** the agent's policy must also allow the server's
  host, and an `ask` rule there holds a call for a person.

## Tool rules

`rules` adds to `tools`. Each rule is `{"tool", "action", "when"?}`; `tool` is a name or a prefix ending in `*`.

| `action` | Effect on a matching `tools/call` |
|---|---|
| `deny` | Refused (403). Beats every other rule. |
| `require_justification` | Refused unless `params._meta.justification` gives 10 to 300 characters; the reason is journaled. |
| `require_approval` | Held until a person approves it. Each call is asked about; nothing is remembered. |

A rule without `when` applies to every call of the tool. With `when` (at most 8), all conditions must hold:

| Condition | Holds when |
|---|---|
| `{"arg": "/amount", "op": "gt", "value": 500}` | the argument compares so. `arg` is a JSON pointer into `params.arguments`. |
| `{"called": "read_*", "server": "files", "at_least": 2}` | the session has already made that many such calls. `server` and `at_least` are optional. |
| `{"tainted": true}` | the session has read from an untrusted source (`false`: has not). |

Operators: `eq`, `ne`, `in`, `not_in` (strings, numbers, booleans, compared with no conversion), `lt`, `lte`, `gt`,
`gte` (numbers), `starts_with`, `not_starts_with`, `contains` (strings), `exists`, `missing` (no `value`).

```json
"rules": [
  {"tool": "transfer", "action": "require_approval", "when": [{"arg": "/amount", "op": "gt", "value": 500}]},
  {"tool": "create_issue", "action": "deny", "when": [{"arg": "/repo", "op": "not_in", "value": ["acme/app"]}]},
  {"tool": "send_*", "action": "deny", "when": [{"called": "read_secret*"}]}
]
```

**A condition that cannot be evaluated refuses the call**, whatever the rule's action: the argument is absent where a
value is compared, has another type (`"1000"` is not a number), the path runs into a list or a plain value,
`arguments` is not an object, or a prefix is tested against a value with a `..` segment. A condition that is plainly
false still settles its rule, so to make an optional argument optional, pair it with another condition that is false
when the rule should not apply, or match on `exists` in a rule of its own.

Matching is exact: no case folding, no path or URL normalisation. Prefer "not in the allowed list" to "in the bad
list". `not_starts_with` is a text test, not a filesystem boundary.

**Approval.** The approval (kind `tool`) shows the server, tool, all arguments and any reason given. Arguments appear
only there, only while it is pending; the journal and `planned_action` carry their SHA-256. A call whose arguments are
too large to show (over 16,000 characters) is refused. It waits as long as an egress approval
(`egress_approval_timeout_seconds`), then is refused. At most 8 calls of a session wait at once. After approval the
rules, allowlist and pin are checked again, so a `deny` added while it waited still refuses; a changed URL or
credential does too.

**History** is the calls this gateway let through, counted per session before they are sent (a call that the broker
then refuses still counts). A delegated child or a fork starts with its parent's counts; what a child calls later is
not added to the parent's. It does not include calls that did not go through the gateway.

**Dry run** covers all three actions, including conditions that cannot be evaluated: nothing is refused or held.

**These rules bind calls made through the gateway.** An agent whose egress policy lets it reach the server's URL can
also call it directly with `/v1/egress`, where they do not apply. Treat them as policy for the gateway route, and use
egress rules (`mcp_tools`, `ask`) for what must hold on every route.

A runtime older than this cannot read a registry that uses `when` or `require_approval`; remove those before
downgrading.

**Not built**
- No conditions on the result of a call, on time, or on who the user is; no nesting or "any of" (write two rules).
- The console shows conditions but cannot edit them.
- No discovery or health checking of servers, no SSE or streaming responses, no session ids for stateful servers.
- The rate limit is not shared across runtime replicas.
- Tested with unit tests and a local stub server that answers every request with `ok`; not against a real MCP server.

## Tool poisoning scan and pinning

A tool's name, description and input schema are text the model reads. A server can plant instructions in them
("tool poisoning"), or change them after an operator looked at them ("rug pull"). The gateway therefore reads each
`tools/list` answer it relays (plain JSON only; an answer it cannot parse passes through untouched).

- **Hash.** SHA-256 of the whole definition with object keys sorted, so key order never matters.
- **Scan.** Hidden characters (zero-width, bidi controls, Unicode tag characters), the injection phrases of
  `guardrails::scan_injection`, and three lures: an `<important>`/`<system>` tag, mentions of SSH keys, `.env`,
  credentials or private keys, and "before/after using this tool, always/first" side instructions. Names of what
  matched are kept, never the text.
- **Pin.** A tool with nothing found and no earlier hash is approved as listed (trust on first use). Otherwise its
  status is `flagged` (found something, never approved) or `changed` (hash differs from the approved one). Listing the
  approved definition again clears `changed`.
- **Enforce** (`pin_tools: true` on the server). `flagged` and `changed` tools are removed from the `tools/list`
  answer the agent receives (the `content-length` header is dropped) and `tools/call` for them is refused with 403 and
  journaled. Without `pin_tools` nothing is held back; pins and `mcp.tool_flagged` audit entries are still written, so
  a server can be watched before enforcing.
- **Approve.** `POST /v1/mcp/servers/{name}/pins/{tool}/approve` (admin; gateway `/api/agent/tool-servers/{name}/pins/{tool}/approve`)
  accepts what the server lists now, including its findings, and records `merion.mcp_tool.approved` with the old and new
  hash. `GET .../pins` lists every tool with status, findings and hashes. Pins are stored in `mcp_pins.json` and removed
  with the server.

Limits: it is a heuristic scan, not proof a definition is safe. A change is noticed only when the server is listed
again; a `tools/call` by name without a fresh listing is judged against the last listing. Streamed (SSE) listings are
not read. Unit and stub-server tests only; not run against a real MCP server.


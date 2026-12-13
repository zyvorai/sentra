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

**Not built**
- No per-tool "ask" in the registry itself; approvals come from the agent's egress rules for the host.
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


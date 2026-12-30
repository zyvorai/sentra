---
title: Runtime reference
sidebar_position: 9
---

# Runtime reference

Controls and behaviours of the agent runtime that the role guides do not cover. It was split out of `agent-runtime/README.md`, which is now a short entry page. Environment variables are in [Environment variables](environment.md) and the routes in the [API reference](../developer/api-reference.md); both are generated from the code.

## Capabilities

- immutable, content-addressed agent deployments
- one FluxVM sandbox per session
- durable JSONL event journal with monotonically increasing sequence numbers
- resumable SSE streams (`?after=<seq>`)
- mid-run steering and cancellation
- memory+disk checkpoint followed by pause for hibernation, then resume
- host-side egress broker: provider API keys are resolved from host environment variables and injected only after the request leaves the guest
- arbitrary credential headers (`Authorization`, `x-api-key`, etc.)
- per-agent host allowlists and credential grants
- private/link-local egress blocked by default to reduce SSRF/metadata exposure
- TypeScript/JavaScript SDK and `sentra-agent deploy` CLI
- no dependency on a particular model SDK or provider
- idempotent session creation with caller `request_id` keys
- per-agent non-terminal session concurrency caps
- automatic hibernation only at the safe `ctx.nextSteer()` waiting point
- method/path/port scopes on host-side credentials
- bounded-concurrency SDK fan-out with stable result ordering
- single-use prewarmed FluxVM sandbox pools per immutable agent version
- warm-pool health repair, stale-claim recovery and automatic replenishment
- runtime-owned TTL expiry so warm sessions receive their full requested lifetime
- `start_mode` + `startup_ms` observability for warm/cold launch measurement
- per-session operation serialization for steer/hibernate/resume/cancel/delete/expiry
- a coding-agent harness for `claude`, `codex`, `gemini`, or `opencode`, with operator approvals
- agent-to-agent delegation that keeps the child's own allowlist and grants
- cron schedules, HMAC webhooks, and bounded loops
- an MCP endpoint for listing agents, listing executions, and chatting
- GitHub session CI that runs those paths with no FluxVM and no model key
- **Merion** product surface (0.1 live proof): Merion mode fail-closed signed
  `merion.policy.yaml`, BYO `model_socket`, credential `authorize_resolve`, session
  cockpit + browser live view, measured/`software-test` labeling, `scripts/merionctl`,
  scoped export tokens, `./scripts/merion-live-lab.sh` —
  [docs/merion/MERION.md](../../merion/MERION.md) · [PRODUCTION.md](../../merion/PRODUCTION.md) ·
  [Tutorial 16](../../tutorials/16-merion-workstation.md) · [CI](https://github.com/zyvorai/sentra/blob/main/.github/workflows/merion.yml)

## Host requirements

1. A working FluxVM server reachable from the Agent Runtime.
2. A FluxVM sandbox template containing Node.js 20+. A `claude`, `codex`, `gemini`, or `opencode` agent also needs that CLI on `PATH` in the same template. The harness adapter is still Node; it does not put provider keys in the guest.
3. The template should use `tap` + `netns` networking. The worker derives the host-side gateway from its default route so it can reach the egress broker. If that is not appropriate, set `ZYVOR_AGENT_EGRESS_ADVERTISE_HOST` explicitly.
4. The FluxVM guest agent must be present. FluxVM sandbox creation enables it by default.

Example FluxVM template name used below: `node22-agent`.

**Known limitation:** `POST /v1/sandboxes` always creates a FluxVM
`flux-vm`-backend sandbox (its own in-tree microVM hypervisor,
`fluxvm-hypervisor`), regardless of what a template's `backend` field
says. This backend is less mature than FluxVM's QEMU backend for
general-purpose images: confirmed live (direct `fluxvm-hypervisor`
invocation with serial output captured) that it hangs indefinitely
bringing up a second vCPU (`--cpus 1` boots fine; `--cpus 2+` doesn't),
and separately hangs during guest kernel boot at virtio-mmio device
probe on at least one general-purpose Ubuntu+Node.js image. Until
that's resolved, build and test your template image with `--cpus 1`
first before assuming a real session will complete end to end.

## Coding-agent harness

Set `manifest.runtime` to `claude`, `codex`, `gemini`, or `opencode` to run that CLI inside the session instead of a JavaScript bundle. The choice is part of the immutable version. Deploy an existing `CLAUDE.md` or `AGENTS.md` without rewriting it:

```bash
sentra-agent deploy ./CLAUDE.md --name reviewer --template node22-agent \
  --runtime claude --credential anthropic --allow-host api.anthropic.com
```

The template must contain Node.js and the selected CLI. The adapter writes the instruction file into the sandbox and points `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, and `GEMINI_API_BASE_URL` at a loopback shim. `codex` ignores `OPENAI_BASE_URL`, so the adapter also passes it a provider on the command line (`-c model_provider=...`) that points at the shim, and `--model` with a model socket. That provider uses the Responses API, so a model socket or Fabric endpoint used with `codex` has to serve `/responses`. `codex exec` alone is read-only, so in a session's cell the adapter runs it with `--sandbox workspace-write`: Codex's commands and patches may write in the workspace (`/opt/zyvor/agent/workspace`) and the temporary directories (`/tmp`, `$TMPDIR`), so a session can edit files and propose project notes. They get no network and no extra writable roots, `.git` and `.codex` there stay read-only, and `codex exec` never asks to escalate. This replaces a sandbox mode set in the template's Codex configuration. The adapter recognises the cell by the path the host starts it from (`/opt/zyvor/worker.mjs`); run from anywhere else, such as the CI stand-in on your own machine, it sets nothing and Codex keeps its default. The adapter sets no approval mode. `opencode` reads its endpoints from a file instead, so the adapter writes an `opencode.json` into the workspace with each provider's `baseURL` set to the shim (and, with a model socket, a custom OpenAI-compatible provider and that model) and with permissions set to allow, since nobody answers a prompt in the sandbox. The file uses the OpenCode 1.x schema (checked with 1.19.0), for the `opencode` binary; OpenCode 2 installs as `opencode2`, which the harness does not run. A bundle may supply its own `opencode.json` in its `files` (the adapter does not overwrite one). The shim calls the host egress broker, which injects the granted credential. Placeholder client keys in the guest are not provider secrets. If the broker call fails, the shim responds `502` with `upstream request failed` and writes the exception to the guest process log. It does not put the exception message or stack in the HTTP body.

**Metering.** A POST to a model API of Anthropic, OpenAI or Gemini (or of a host in `ZYVOR_AGENT_MODEL_HOSTS`, of the `model_socket`, or with a `fabric` credential) is a model call whichever CLI sends it. The agent's `guardrails.input_pii` and the [model budgets](../../merion/design/model-budgets.md) apply before it is sent, and a `model.call` row (`path: native`) records the tokens the provider reports, also when the sandbox hangs up or a response guardrail then refuses the answer. Prices are looked up by the exact model id; a model with no price adds to the call count but not to the cost, so set a call cap as well. `cache_read_per_mtok` and `cache_write_per_mtok` in a price entry are optional; without them cached input costs the same as other input. With `input_pii: redact` or `block`, a body that is compressed or not JSON is refused. While a cost cap applies, batch and `background` calls are refused (they report no usage) and a streamed chat completion is asked to include usage. Not counted: tokens of a failed call, model APIs on other hosts, and WebSocket APIs.

**Streaming.** An event stream (`text/event-stream`) answering one of the CLI's requests is passed through the broker and the shim as it arrives. Every check on the request runs first, unchanged. The stream is cut after 120 s without data, after 30 minutes, past 16 MiB, or when the session ends; a cut response ends in a connection error, never as a complete one. The journal has an `egress.stream` row before the first byte and the usual `egress.http` row (with `streamed: true`) at the end, also if the sandbox stops reading. Loop detection and flag-only guardrails run on the whole body when it ends.

Two guardrails need the whole response, so with `guardrails.injection: block` or `guardrails.pii: redact` nothing is streamed: the response is read, checked and then returned, within 120 s as before. A CLI that expects a stream may stall or time out on long turns with those settings. The model-backed agent runtime, the MCP gateway and TLS interception still return whole responses.

A JSON bundle is also accepted: `{"instructions":"...","files":{"CLAUDE.md":"...","src/main.py":"..."}}`.

When the model's reply has a line starting `ZYVOR_APPROVAL <question>`, the runtime opens an operator approval and waits. `POST /v1/approvals/{id}` with `{"decision":"approved"}` or `"denied"` steers the session. `POST /v1/sessions/{id}/delegate` starts another agent; the child keeps its own allowlist and credential grants, and delegation stops at three levels.

## Email trigger details

The [trigger guide](../developer/triggers.md#email) covers creating an email webhook. These are the details beyond it.

Sentra has no mail server. Create the webhook with `{"agent": "inbox", "kind": "email", "senders": ["@corp.com", "ceo@other.org"], "bounds": {"max_runs": 100}}` (`senders` is required: exact addresses or `@domain`, which matches that domain only, not subdomains). A mail relay then posts one normalized message to `POST /v1/hooks/{id}`, signed like any hook:

```sh
BODY='{"message_id":"<abc123@mail.corp.com>","from":"Ann <ann@corp.com>","to":"inbox@example.dev","subject":"Invoice 42","text":"Please pay by Friday.","received_at":"2026-01-02T09:00:00Z"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$HOOK_SECRET" -hex | sed 's/^.* //')
curl -sS -X POST "$RUNTIME/v1/hooks/$HOOK_ID" -H "x-zyvor-signature: sha256=$SIG" -H 'content-type: application/json' --data-binary "$BODY"
```

Answers: `202 {"session_id"}` run started; `200 {"ignored":true}` sender not on the list (the relay should not retry); `200 {"duplicate":true,"session_id"}` this `message_id` already ran; `401` bad signature; `400` malformed message or subject over 200 characters; `413` text over 64 KiB or body over 128 KiB; `429` the webhook's bounds are spent. The run's input is the webhook's static input plus `email: {untrusted: true, from, subject, text, message_id}`: treat it as untrusted text (control and bidirectional-override characters are removed, and the session starts tainted as `email:<domain>`). Only the parsed address decides the sender, never the display name. **The relay must verify SPF, DKIM and DMARC before it posts**: Sentra only sees the address the relay sends, and the HMAC proves only that the relay sent it. The journal records `mail.started|ignored|duplicate|rejected` with the sender address and message id, never the subject or body.

## MCP

`POST /mcp` speaks MCP over JSON-RPC (`initialize`, `tools/list`, `tools/call`) on the same bearer token as the rest of the API.

- `list_agents`
- `list_executions`
- `chat_with_agent` creates a session, or steers one when `session_id` is set

## Newer controls (each one is off until set)

Details are in the design notes under `docs/merion/design/`; all of these are unit-tested against stubs and have not been run against a real model provider.

| Control | How to turn it on | Note |
|---|---|---|
| Response cache | `model_socket.cache_secs` in the manifest, or `ZYVOR_AGENT_MODEL_CACHE_SECS` | Exact match only, temperature 0, no tool messages ([model gateway](../../merion/design/model-gateway.md)) |
| LLM-judge eval check | `ZYVOR_AGENT_JUDGE_URL` and `ZYVOR_AGENT_JUDGE_MODEL` | An eval case with `{"kind":"judge","rubric":...}` |
| Loop breaker | `sequence.max_repeats` (2 or more) | Pauses a session that repeats a request and gets the same answer ([sequence policy](../../merion/design/sequence-policy.md)) |
| MCP tool pinning | automatic | Tool definitions are hashed and scanned; a changed one is refused until an admin re-approves ([MCP gateway](../../merion/design/mcp-gateway.md)) |
| Agent identity token | `ZYVOR_AGENT_RECORDING_KEY`; `identity_hosts` in the manifest | `POST /v1/agents/{name}/identity-token`; sent as `X-Sentra-Agent-Identity` to the listed hosts ([agent identity](../../merion/design/agent-identity.md)) |
| Org structure and who may call whom | `department`, `role`, `reports_to` and `may_call` in the manifest | `GET /v1/org` lists departments, reporting lines, allowed calls and what is wrong in them (a reporting line to an agent that is not deployed, a loop, a `may_call` entry that is not deployed). `may_call` limits A2A: an agent with it set can start a task only on the agents it lists (an empty list: none; absent: no limit). The receiving side checks the caller's signed identity, which the broker attaches to that agent's calls to `ZYVOR_AGENT_A2A_URL`; needs `ZYVOR_AGENT_RECORDING_KEY`. A call with no identity is an operator's or an outside client's and is not limited. |
| Personal knowledge graph | always available | Notes that link to each other with `[[Title]]`, one set per user (`knowledge/<user>.json` in the state directory; a user token reaches only its own, the operator names `user_id` and is journaled). `GET /v1/knowledge/notes`, `GET|PUT|DELETE /v1/knowledge/note?title=` (a read returns the note, what it links to and whether each target exists, and its backlinks), `GET /v1/knowledge/graph[?title=&depth=]` (whole graph with dangling targets and orphans, or the neighbourhood to depth 3; capped at 500 nodes), `GET /v1/knowledge/search?q=`. The graph is derived from the notes, so deleting a note leaves nothing of it behind. Titles are unique ignoring case; at most 1000 notes of 20,000 characters. Nothing is extracted by a model and nothing is put in an agent's prompt: an agent reaching the notes is a separate decision. |
| A system: agents, schedules and permissions in one file | `POST /v1/systems/deploy` | Takes `name`, `agents` (each as `POST /v1/agents` takes it), `schedules`, an optional `department` default and `permissions`: `manual` (default), `full-mesh`, `hierarchy` (an agent may call its reports and its boss) or `isolated`. A preset and an explicit `may_call` contradict and are refused. Everything is checked before the first agent is stored; `dry_run` stops there and returns the plan. A repeat deploy stores the same versions and reuses schedules it already made. Admin only. |
| An agent from a template in a public GitHub repo | `ZYVOR_AGENT_TEMPLATE_FETCH=1` (`ZYVOR_AGENT_TEMPLATE_BASE` for a mirror) | `POST /v1/templates/deploy {name, repo: "owner/repo", commit, path?, overrides?, confirm?}`. The commit must be the full 40-character hash (a branch, tag or short hash is refused) and the repository public: the runtime downloads that one commit's zip from the fixed host, with no redirects and no credentials, and checks the archive is that commit. The template is `sentra-agent.json` (`manifest`, `bundle`, optional `files`) in `path`. Nothing is stored on the first call: it returns a preview of what the manifest grants and a `digest`; deploying repeats that digest as `confirm`, so a changed repo, commit or override cannot slip through. `overrides` may set only `owner`, `department`, `role`, `reports_to`, `may_call`. Off by default; admin only. |
| Skill sets, and skill libraries from a repo | `skill_sets` in the manifest; `ZYVOR_AGENT_TEMPLATE_FETCH=1` for imports | `PUT /v1/skill-sets/{name} {skills: ["a", "b@ver"]}`; an agent that lists the set in `skill_sets` gets those skills added to its own `skills` (its own entry wins on a clash) and pinned at deploy, so nothing moves under a deployed agent. `GET /v1/skill-sets/{name}/drift` lists the agents pinned behind the set; bringing one up to date is a deploy. `POST /v1/skill-libraries/import {repo, commit, path?, prefix?, scope?, confirm?}` publishes every folder with a `SKILL.md` from a public repo at a full commit hash (executable bits kept). It previews first and needs the digest back as `confirm`, and it refuses the whole import if any skill would replace a different skill of the same name (use `prefix`). `GET /v1/skill-libraries` lists imports. Imports and set changes are admin only. |
| History and undo for personal memory | always on with memory (`memory/history/<user>.json` in the state directory) | `GET /v1/memory/history` lists the user's last 200 changes (add, propose, edit, accept, pin, unpin, expiry, settings, and the removals). `POST /v1/memory/history/{seq}/undo` reverses one change if the entry is still as that change left it (otherwise 409: undo the later change first); an undo is itself a change. The history keeps an edited entry's old and new text and nothing of an entry that is gone: deleting, rejecting, expiry or forgetting erases what its history entries held, and a removal cannot be undone. Forgetting everything deletes the history too; `DELETE /v1/memory/history` clears it alone and keeps the memory. Not a git repository, because a git history would keep deleted text. A user reaches only their own; the operator names `user_id` and is journaled. |
| Second opinion on approvals | `ZYVOR_AGENT_SECOND_OPINION=1` and a judge (`ZYVOR_AGENT_JUDGE_URL`, `_MODEL`) | When an approval is raised, the judge model is asked if the action looks routine (`looks_routine`), `unsure` or a `concern`, with a one-sentence reason. Advice only: it never approves, denies or delays anything, and the approval exists before it is asked. The reviewer sees the kind, destination, planned action and agent name, not the agent's prompt, the request body or the preview. Use a judge from a different vendor than your agents' model for independence (the host can't see which model an agent used). Counts against the judge's daily cap; journaled as `judge.call`. `GET /v1/approvals/{id}/second-opinion` (the owner or operator), `POST` asks again (operator). Kept in memory, last 500. |
| Ephemeral agents with a budget | always available (operator) | `POST /v1/sessions/{id}/ephemeral` `{base?, input, max_tool_calls, ttl_seconds, max_writes?, egress_allow_hosts?, credentials?, skills?}` derives a throwaway `eph-…` agent from a deployed base and starts a child session. It can only be narrower than the base: tool calls (1 to 500) and lifetime (30 to 3600 s) may not exceed the base's, hosts and skills are inherited or a subset, credentials are none unless named (and then a subset). The calls are deducted from the parent's own `max_tool_calls` when it has one (refused if too few are left) and given back if nothing starts. No home volume, memory, card, warm pool or `may_call`; one session at a time, at most 5 live children per parent, and an ephemeral agent cannot spawn another. The `eph-` name prefix is reserved. A reaper retires an ephemeral agent once it has no live session and deletes its files after 7 days. Audited as `session.ephemeral`. Operator only (user tokens are refused): an agent cannot ask for one itself yet. |
| Projects with an owner and a shared budget | always available (operator) | `GET|POST /v1/projects`, `GET|PUT|DELETE /v1/projects/{id}`. A project is a named group of deployed agents with an `owner`, an optional `steward` (one of its agents; a label, with no extra power) and an optional budget `{max_tool_calls, resets: never|daily}` shared by every session of every member. Past it, each further brokered request is refused with 429 and audited as `egress.project_budget`; the agents' own per-session `max_tool_calls` still applies. An agent is in at most one project; names are unique; ephemeral agents cannot join. An ephemeral child spawned from a member's session is paid for from the project when it is spawned. Usage is written on every charge, so a restart does not refund it; replacing a project with a different budget starts the count again. Created, updated and deleted are audited (`project.*`). The runtime API is operator only; through the gateway (`/api/agent/projects`) anyone signed in may read and an admin changes. Console page: `/app/projects`. |
| Project rules and memory | always available for a project (`projects/context/<id>.json` in the state directory) | Every session of a project's agents is given its rules and approved notes at startup; a session can only propose a note, which waits for a person. See [Project rules and memory](../developer/project-context.md). |
| Latency and spend alerts | always available (operator) | `GET|PUT /v1/alert-rules` (the whole set, at most 20 rules), `GET /v1/alerts` (last 100, newest first). A rule has a `name`, a `kind` and optionally an `agent` (all agents if left out): `latency` (`threshold_ms`, `window_minutes` 5-10080 default 60, `last_sessions` 10-500 default 50, `min_samples` 5-500 default 10: fires when the p95 of session `startup_ms` is above the threshold with at least `min_samples` sessions measured), `spend_daily` (`amount`: today's UTC spend reaches it) and `spend_spike` (`factor` 1.5-1000, `floor`: today is at least `factor` times the average of the 7 days before and at least `floor`). `measure` is `cost` (default) or `calls`. **Spend data:** the runtime records no price; a model call's cost exists only with `ZYVOR_AGENT_MODEL_PRICES_FILE` and provider-reported tokens (the same figure as the model budgets), and unpriced calls are left out, not counted as free. Without a prices file `cost` rules are skipped (`GET /v1/alerts` shows `spend_data: calls_only`); use `measure: calls`. Checked every minute; one alert per rule and agent per window (latency slot or UTC day), re-armed when the condition clears or the window rolls. Each is journaled (`alert.fired`), sent to the approval webhook as signed event `alert.fired` and posted to Slack, Teams and Telegram; it holds names and numbers only. Gateway: `/api/agent/alert-rules` and `/api/agent/alerts`, admin only. Console page: `/app/agents/alerts`. |
| A2A server | `ZYVOR_AGENT_A2A_URL` | Agent card and JSON-RPC `message/send`, `tasks/get`, `tasks/cancel` ([A2A](../../merion/design/a2a.md)) |
| Security tests | `POST /v1/agents/{name}/redteam`; nightly with `PUT .../redteam-schedule` | Eleven bundled attacks on shadow sessions; a working attack is journaled and sent to `ZYVOR_AGENT_APPROVAL_WEBHOOK` ([security tests](../../merion/design/redteam.md)) |
| Evidence packs | `ZYVOR_AGENT_RECORDING_KEY`; on a schedule with `ZYVOR_AGENT_EVIDENCE_DIR` | Signed JSON; the console can also print a readable copy ([session recording](../../merion/design/session-recording.md)) |
| GenAI trace attributes | the existing OTLP export | `chat <model>` and `execute_tool <tool>` spans ([OTLP export](../../merion/design/otlp-export.md)) |

## Sentra-managed inference (Phase 6)

Agents can call a Sentra `InferenceEndpoint` Maglev VIP without an external
provider API key. Add a credential with `"kind": "fabric"` (see
`credentials.example.json`), grant it on the agent, set
`SENTRA_INFERENCE_BASE` to the VIP base URL, and optionally
`SENTRA_AI_API_KEY` (or the old `FABRIC_AI_API_KEY`) when endpoint keys are enabled. HTTP to private Maglev
ports is allowed for `kind: fabric` only.

## Approvals and the action journal

An approval is a request for a human decision. `POST /v1/approvals` takes `session_id`, `prompt`, and optional `kind` (`custom` by default, `egress`, `purchase`, `send`), `subject` (a short target such as a host or recipient), and `planned_action` (structured JSON describing what will run if approved). The coding-agent harness still opens `custom` approvals itself when the CLI prints `ZYVOR_APPROVAL`.

Every approval and every brokered egress call is written to `audit.jsonl` in the state directory, one entry per line:

| Phase | Written when |
|-------|--------------|
| `planned` | An approval is opened |
| `approved` / `denied` | A human decides it |
| `performed` | An egress call completed |
| `denied` | An egress call was refused (allowlist, private network, scope, credential grant) |
| `failed` | An egress call was allowed but failed upstream |

Each entry commits to the previous entry's SHA-256, so editing or deleting a line breaks the chain. `GET /v1/audit` returns entries (newest last, `limit` defaults to 200, maximum 5000, optional `session_id`) plus `chain: {entries, chain_ok, broken_at?}`. Egress entries record the method, host, and path only, never the query string, headers, or credentials. Calls that fail the session capability check (401) are not journaled, because their claimed session id is unproven. A failed journal write is logged and does not fail the request.

Through the Sentra daemon these are `GET/POST /api/approvals`, `POST /api/approvals/{id}`, and `GET /api/audit/agent-actions`; from the CLI, `sentractl approval list|approve|deny` and `sentractl agent-audit`.

### Asking a human before egress

By default a request to a host outside `egress_allow_hosts` is refused (`"egress_mode": "deny"`). Set `"egress_mode": "ask"` in the manifest and the broker instead holds the request and opens an `egress` approval whose `subject` is the host and whose `planned_action` holds the method and URL without its query string. `egress_approval_timeout_seconds` (5-240, default 90) bounds the wait.

Decide it with `POST /v1/approvals/{id}` and `{"decision":"approved","scope":"once"}`. `once` (the default) releases the requests that were waiting; `session` also allows every later request to that host for the life of the session. Denying, timing out, or ending the session refuses the request with 403; a timed-out approval becomes `expired` and cannot be decided afterwards. Concurrent requests to the same host share one approval.

Approval only lifts the allowlist check. DNS pinning, the private-network gate, and credential host scoping still run afterwards, so approving a host never allows a request into loopback, private, or link-local ranges unless `allow_private_networks` is set. The agent only sees the 403 or the response: approving does not steer the session.

### Sentinel review

`"egress_mode": "sentinel"` puts a reviewer model in front of the operator. For a request to an unlisted host the broker asks an OpenAI-compatible chat endpoint for a verdict, and the reviewer sees only the agent name, its allowlist, and the request's method, host and path (never headers, bodies, query strings, or credentials). Configure it on the runtime:

| Variable | Meaning |
|---|---|
| `ZYVOR_AGENT_SENTINEL_URL` | Base URL; `/chat/completions` is appended. Point it at the Sentra inference gateway or any compatible server. |
| `ZYVOR_AGENT_SENTINEL_MODEL` | Model name. Required when the URL is set. |
| `ZYVOR_AGENT_SENTINEL_API_KEY` | Optional bearer token. |
| `ZYVOR_AGENT_SENTINEL_TIMEOUT_SECS` | Per-review timeout, default 15. |
| `ZYVOR_AGENT_SENTINEL_CAN_ALLOW` | `1` lets an `allow` verdict release a single request. |

### Eval judge

A `judge` eval check (`{"kind":"judge","rubric":"...","threshold":0.7}`) has a model grade the run's final result against the rubric; it passes at the threshold or above. It is off until a grader is set:

| Variable | Meaning |
|---|---|
| `ZYVOR_AGENT_JUDGE_URL` | OpenAI-compatible base URL; `/chat/completions` is appended. |
| `ZYVOR_AGENT_JUDGE_MODEL` | Model name. Required when the URL is set. |
| `ZYVOR_AGENT_JUDGE_API_KEY` | Optional bearer token. |
| `ZYVOR_AGENT_JUDGE_TIMEOUT_SECS` | Per-grade timeout, default 30. |
| `ZYVOR_AGENT_JUDGE_TEMPERATURE` | Sampling temperature sent with each grade: a number from 0 to 2, default 0, or `omit` to send none. Claude 4.7 and later refuse a value below 1, so use `omit` there ([Claude](../../merion/MODELS.md#claude-anthropic)). |
| `ZYVOR_AGENT_JUDGE_MAX_CALLS_PER_DAY` | Judge calls allowed in any 24 hours, default 2000, `0` = no cap. Counted in memory: a restart resets it. |

The judge sees only the rubric and the answer (cut to 8,000 characters), and is told the answer is untrusted. A missing grader, an error, a grade outside 0 to 1 or an unparseable answer fails the check with the reason; it never passes by default. One eval run makes at most 100 judge calls. Judge calls go straight to the configured endpoint, not through the agent's egress.

The reviewer's authority is deliberately narrow, because the request it reads is written by a possibly injected agent. `deny` refuses the request with 403 and no human is asked. `escalate`, and any error, timeout, unparseable answer, or missing configuration, opens the normal `egress` approval with the reviewer's note in `planned_action.sentinel`. `allow` is treated as `escalate` unless `ZYVOR_AGENT_SENTINEL_CAN_ALLOW=1`, and even then it releases one request and never creates a session grant. Allow and deny verdicts are journaled as `sentinel.egress`. The private-network gate and DNS pinning still apply afterwards.

Changing `egress_mode` or the timeout changes the agent's version, like any manifest change; manifests that leave both at their defaults keep their existing version ids.

### GPUs

`"gpus": N` in the manifest (1 to 8) gives each cell N GPUs, passed through with VFIO. The runtime sends the count to FluxVM, which picks free ones itself, under a lock, so two sessions are never given the same GPU (see FluxVM's `docs/sandbox-gpus.md`).

```json
{ "template": "cuda-agent", "cell_backend": "qemu", "gpus": 1 }
```

- Deploy refuses combinations that cannot work: it needs `"cell_backend": "qemu"` (only QEMU cells can be given a device), and it cannot be combined with `confidential`, `warm_pool_size` or `idle_hibernate_seconds`.
- FluxVM must already have the GPUs bound to `vfio-pci` (`POST /v1/host/gpus/bind`); see `docs/gpu-passthrough.md`. A GPU in use by another VM is not picked.
- **No free GPU is a 503** on session create, with FluxVM's count of how many are free. The runtime leaves retries to callers. The Python SDK provides a resumable [GPU queue](../../../sdk/agent-runtime-python/GPU_QUEUE.md). The `503` message starts `no GPU is free for this agent`.
- **A CPU-only cell is never started by mistake.** After the create, the runtime reads the devices FluxVM assigned from the returned record. If there are fewer than the manifest asked for (an older FluxVM ignores `gpus`), the cell is deleted and the session fails with 502. The assigned addresses are journaled as `merion.cell.gpus`.
- The egress and credential policy are unchanged: a GPU cell still reaches the network only through the broker.
- Not verified on real GPUs: the runtime's part is tested against a stand-in FluxVM, and FluxVM's picking logic is tested on its own. A passed-through device sits outside what the runtime can attest or snapshot, and the cell's own workload sees the GPU directly.

### Egress guard

An operator-run HTTP service can refuse any request through the JSON broker, for every agent. It is the hook for a check the runtime does not have: a content filter, a per-tenant rule, a legal hold.

| Variable | Meaning |
|---|---|
| `ZYVOR_AGENT_GUARD_URL` | The guard's URL (`http` or `https`). Unset means no guard. |
| `ZYVOR_AGENT_GUARD_TOKEN` | Optional bearer token. Refused at startup unless the URL is `https` or a loopback host. |
| `ZYVOR_AGENT_GUARD_TIMEOUT_SECS` | 1 to 60, default 3. |

The guard is called after the agent's own rules (`egress_rules`, including body rules) and the DLP scan, and before an operator is asked or a credential is added, so it never sees a secret the runtime injects. It gets a JSON `POST`:

```json
{"version":1,"session_id":"…","agent":"desk","method":"POST","url":"https://api.example.com/v1/x",
 "host":"api.example.com","path":"/v1/x","header_names":["content-type"],"dlp":["aws-access-key"],
 "body_bytes":5,"body_sha256":"…","body_base64":"aGVsbG8="}
```

The URL has no query string or credentials, only header *names* are sent, and a body over 256 KiB is described by size and hash (`"body_omitted": true`). It answers `200` with `{"decision":"allow"}` or `{"decision":"deny","reason":"…"}`. The guard can only narrow what policy allows. It **fails closed**: a timeout, a connection error, any status but 200, an answer over 64 KiB, or anything but an exact `allow` or `deny` refuses the request with 403, and the agent sees the guard's reason (control characters removed, 200 characters at most). Refusals are journaled like any other denied egress.

It does not see CONNECT-proxy traffic, which exposes only `host:port`; put `egress_rules` on a host to keep it off the proxy.

## Data sensitivity

Label guest paths and content by sensitivity, and have the host refuse to carry what is protected. Set `ZYVOR_AGENT_DATA_POLICY_FILE` to a file such as:

```json
{"rules": [
  {"id": "payroll", "label": "restricted", "paths": ["/workspace/app/hr"], "allow_agents": ["payroll-bot"]},
  {"id": "keys", "label": "secret", "paths": ["*.pem", "*.key"]},
  {"id": "source", "label": "internal", "paths": ["/workspace/app"], "deny": ["publish"]}
]}
```

- A path without `*` covers itself and everything under it. `*` matches any run of characters, `/` included. Matching is case sensitive. To classify a repository, name the directory it is checked out in.
- `deny` lists `write` (applying a changeset that adds, modifies or deletes the path) and `publish` (committing and pushing the file to a Git remote). Both are refused when `deny` is absent. `"deny": []` only classifies and records.
- `allow_agents` are agents that rule does not refuse. Their access is still recorded. Another rule covering the same path still applies.
- The file is read at every decision.

### Path rules

Where `rules` are checked: when a changeset is produced (a refused one is rejected in FluxVM before anyone is asked), when a person or a changeset auto-approval policy approves it, on `retry-apply`, before the host reads files for a Git publication, and again before the push. A changeset with one refused file is refused whole. No approval or auto-approval policy overrides it. Deleting a directory that holds a rule's path counts as deleting that path.

### Content rules

`content` is an optional second list in the same file. It classifies by what data says, wherever its file is:

```json
{"rules": [],
 "content": [
  {"id": "marked", "label": "confidential", "markers": ["INTERNAL ONLY"]},
  {"id": "cards", "label": "payment", "detectors": ["card"], "deny": ["publish", "egress"]},
  {"id": "keys", "label": "secret", "detectors": ["secret"], "allow_agents": ["release-bot"]}
]}
```

- `markers` are literal strings of 4 to 200 bytes, matched without regard to case. `detectors` are `card`, `ssn`, `email`, `phone` and `secret`: the pattern checks of [`input_pii`](../developer/model-socket-and-guardrails.md#guardrail-modes-for-personal-data), plus private keys and common token shapes for `secret`. They are heuristics, with false positives and misses. There is no trained or semantic classifier.
- `deny` lists `publish`, `egress` and `output`; all three when absent. `"deny": []` only records. `allow_agents` works as for path rules.

| `deny` | What is checked | What a match does |
|---|---|---|
| `publish` | The path and content of every file a Git publication adds or changes, when it is prepared and again before the push | 403; nobody is asked and nothing is pushed |
| `egress` | The URL, header values and body of every request through the egress broker (including tool, MCP, A2A, model-socket and TLS-intercepted calls), and the text of the host's own use-case model calls. Percent-encoding in the URL, form bodies and JSON string escapes are undone first | 403; nothing is sent, not even to the [guard](#egress-guard) |
| `output` | Each string and key of every event a session reports: results, progress and log lines, errors, and memory, project-note, suggestion and card proposals | The string is replaced by `[withheld by the data policy]` before the event is stored or acted on; a matching key withholds its whole object |

A request with a `content-encoding` other than `identity` cannot be read, so it is refused when a content rule would deny this agent `egress`.

### Records and visibility

Every decision about a classified path is journaled as `data.access` (`denied`, or `approved` when the rules let it through) with the agent, rule ids, labels, stage and up to 100 paths, and evidence packs list them under `data_access`. Decisions about content are journaled the same way, with the host or event kind instead of a path list. File contents are never recorded. Names are recorded as they are, also when a name is what matched: file paths, hosts, and the URL path in the egress row.

Operators see the rules in force and the latest decisions with `sentra-agent data policy` and `sentra-agent data access [--session <id>]`, on the console's Governance page (admin), or from `GET /v1/data-policy`. The rules are changed by editing the file.

**What this does not cover.** These are checks on what the host carries, not a sandbox for files, and matching text is easy to get around on purpose:

- Reads and writes inside the cell. The agent can read any file the guest lets it and write with its own tools, and nothing records that.
- Encoded, encrypted, compressed, split or reworded content: base64 or hex in a body or file, text spread over several requests or streamed events, a paraphrase. Files that are not UTF-8 text are not published at all.
- CONNECT proxy tunnels, where the host sees only `host:port`. Put [egress rules](#request-rules-secret-scanning-and-taint) on a host to keep it off the proxy, and allow only hosts you trust.
- Changeset apply is checked by path only, not by content.
- What the host does not take in through the checks above: the output of a speculative command (`stdout`, `stderr`), files read through the file, editor or preview routes, volumes, snapshots, terminal or browser screenshots and recordings, artifacts created through `POST /v1/artifacts`, and what a person types or uploads.
- Numbers in JSON events are not scanned, only strings and keys.
- What the host sends on its own to the sentinel, second-opinion and eval-judge models, webhooks, chat and approval notices, and the session's input.
- Path rules match paths, not contents. A protected file copied to an unprotected path is caught only if a content rule matches what it says. A symbolic or hard link is matched by the path FluxVM or Git reports, not by its target.

If the file is set but cannot be read or is invalid, every apply, publication, brokered request and host model call is refused, and session events are held (not stored, and asked for again) until it reads. Replace the file atomically.

## Containment

These controls are aimed at a compromised or prompt-injected agent. They stack: each one assumes the others may be bypassed.

### Network confinement

Every egress control above is moot if the sandbox can reach the internet itself. `"confinement": "strict"` (or `ZYVOR_AGENT_CONFINE=1` on the runtime, which forces it for every agent) applies a FluxVM per-VM eBPF policy before any agent code is written to the guest: only the host gateway, only on the broker and proxy ports; everything else, DNS included, is dropped. The runtime uses FluxVM's `POST /v1/vms/{id}/network/policy` and fails the session rather than run it unconfined if that call fails. The gateway must be an IP address (`ZYVOR_AGENT_EGRESS_ADVERTISE_HOST`, or the guest's default route). **Not yet verified against a live FluxVM:** whether the policy's port rules also match reply traffic on the tap, so try it on a real template and check that `curl --noproxy '*' https://example.com` fails while a brokered request succeeds.

### Approvals that reach a person

Set `ZYVOR_AGENT_APPROVAL_WEBHOOK` and `ZYVOR_AGENT_APPROVAL_WEBHOOK_SECRET` and every new approval is POSTed there, signed `x-zyvor-signature: sha256=<HMAC-SHA256 of the body>`, with the approval's kind, subject, prompt, `planned_action`, agent and `user_id` (so a receiver can route it to the right device) and the path to decide it. Delivery retries twice and is journaled as `approval.notify` if it finally fails; it never blocks the request. The same webhook also receives `run.finished` and `run.failed` when a one-click use case ends (`x-zyvor-event` names the event): the use case, session, artifact titles and connection count, never the file name or extracted text. A rejected upload or unknown use case (400/404) is not a failed run and sends nothing. The receiver answers approvals through the operator API (`POST /v1/approvals/{id}`). The agent cannot: the operator routes sit behind `ZYVOR_AGENT_API_TOKEN` on the public listener, and the broker and proxy listeners that the sandbox can reach serve nothing else (both are tested).

Escalation for approvals nobody decides (all off unless set; see `src/reminders.rs`): `ZYVOR_AGENT_APPROVAL_REMINDER_SECONDS` sends one `approval.reminder` event and chat line; `ZYVOR_AGENT_APPROVAL_ESCALATE_SECONDS` (60 to 604800) announces the approval to a second approver with a signed `approval.escalated` event to `ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK` (+ `ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK_SECRET`, required with it) and/or a plain line to `ZYVOR_AGENT_ESCALATE_SLACK_WEBHOOK`, `ZYVOR_AGENT_ESCALATE_TEAMS_WEBHOOK`, `ZYVOR_AGENT_ESCALATE_TELEGRAM_CHAT_ID`; `ZYVOR_AGENT_APPROVAL_AUTO_DENY_SECONDS` (strictly greater than the escalate delay) closes a still-pending broker-held approval of a running session as denied, `decided_by` `policy:auto-deny`. Nothing is ever auto-approved, an approval that needs a phone signature is never auto-decided, and the second approver decides through the same `POST /v1/approvals/{id}`. Journal actions: `approval.reminder`, `approval.escalated`, `approval.auto_denied`.

A credential descriptor can require a decision per request: `"requires_approval": ["POST"]` (methods, or `"*"`) and `"approval_kind": "send"` (default) or `"purchase"`. The broker then holds the request after every other check and opens an approval showing the method, the URL without its query string, the credential name, and the body's length and SHA-256, never the body or a header. Each request needs its own decision; nothing is remembered.

### Inside the sandbox: a contained worker

`"inner_container": "strict"` starts the worker (and so any browser it launches) through `/opt/zyvor/contain.sh`, which the runtime writes into the guest: an unprivileged `agent` user in a bubblewrap container with a read-only view of the guest (the agent cannot edit its own bundle, the worker or the launcher), a private `/tmp`, its writable home, no capabilities and no new privileges. The template needs `bubblewrap` and `util-linux` (`templates/browser-agent/build.json` has both), and it fails closed: without them the worker never starts. A seccomp filter (`/opt/zyvor/seccomp.bpf`, written next to the launcher and loaded with `bwrap --seccomp`) answers `EPERM` to the syscalls an agent has no business making: `ptrace`, `process_vm_*`, `mount` and the new mount API, `pivot_root`, `chroot`, module loading, `kexec`, `bpf`, `perf_event_open`, `userfaultfd`, kernel keyrings, clock and port changes, and `io_uring` (the list is `DENIED_SYSCALLS` in `src/contain.rs`). It is x86_64 only, kills other architectures and the x32 ABI, and the launcher refuses to run if the filter file is missing or the CPU is not x86_64. It leaves `unshare`, `clone`, `setns`, `memfd_create`, `seccomp` and `prctl` alone, because Chromium, V8 and Node use them. The VM stays the outer boundary; this limits what an escape from the agent's own process gets. It shares the network namespace on purpose, since the agent must reach the broker, so pair it with `confinement: strict`. Known gap: the guest agent's vsock channel is reachable from that namespace, so set a guest-agent token for an untrusted agent. There is deliberately no Landlock layer: see `docs/merion/REMAINING.md` §6 for why. Not exercised against a live FluxVM guest yet; the launcher's logic is tested with stand-in binaries. The filter itself was run under a real `bwrap` on a Linux x86_64 host (denied calls returned `EPERM`, ordinary process, socket and file work was unaffected, every syscall number matched the kernel header), but not through `contain.sh` in a cell, and not with Chromium.

### Always-on workstations

Deploy with `"persistent": true`, then declare a workstation: `PUT /v1/workstations/{agent}/{user_id}` (`GET`, `DELETE`, and `GET /v1/workstations` too; operator token only). The runtime keeps a session running for it and starts a new one when it ends, fails or expires, retrying with exponential backoff (5 s doubling to 5 min) while starts keep failing; the record shows `restarts`, `consecutive_failures`, `last_error` and `next_attempt_at`. State survives restarts through the user's per-user home volume, so it is meant to be used with `home_volume.per_user`. Deleting a workstation cancels its session and leaves the volume.

### Looking at the agent's browser

With `"browser_port": 9222` (Chromium started with remote debugging on that port, bound so FluxVM's sandbox proxy can reach it), an operator can:

- `GET /v1/sessions/{id}/browser/json/list` (also `json`, `json/version`, `json/protocol`) — raw DevTools listings with WebSocket/frontend URLs stripped
- `GET /v1/sessions/{id}/browser/view` — Merion 0.1 live tab summary (title + URL)
- `GET /merion/browser?session=<uuid>` — HTML that polls the live view

Only listing paths are forwarded, plus a screenshot and a read-only screencast through the host CDP bridge. **Input takeover is not implemented.**

### Confidential VMs, when the host has them

`"confidential": "auto"` asks FluxVM for a hardware-encrypted VM (AMD SEV-SNP or Intel TDX) and quietly runs a normal VM when the host cannot, recording why on the session (`confidential: {active, tech, reason}`, also in the `session.created` event). `"required"` refuses to run without one: FluxVM refuses the launch, and the runtime also deletes any sandbox that comes back without an active confidential status, including from a FluxVM too old to report one. Deploy rejects the combinations that would leak guest memory or disk: `warm_pool_size` and `idle_hibernate_seconds` (a snapshot copies memory out), and, for `required`, `home_volume` (a virtiofs share is readable by the host). `GET /v1/host/confidential` on FluxVM shows what a host offers.

**Not yet real on hardware.** FluxVM detects SEV-SNP and TDX but does not launch confidential guests yet (`LAUNCH_SUPPORTED` is false and guarded by a test): the QEMU arguments for them interact with FluxVM's memory-hotplug and CPU settings and cannot be checked without the hardware. So today `auto` always falls back and `required` always refuses, with an accurate reason. This is TEE isolation only: a user-held key that the operator cannot use is the key-broker work in `docs/design/confidential-agent-vms.md`, not done.

### Request rules, secret scanning and taint

- `egress_rules`: `[{"host": "api.example.com", "methods": ["POST"], "path_prefixes": ["/v1/messages"], "max_body_bytes": 65536}]`. A host with any rule needs a matching one; hosts without rules are unrestricted beyond the allowlist. Checked first, so a request the agent may never send never reaches an operator. The CONNECT proxy refuses a host that has rules, because a TLS tunnel hides the method and path.
- `"dlp": true` holds any brokered request whose URL, headers or body contain a secret-shaped string (private keys, AWS, GitHub, Slack and API-key formats, JWTs) for approval. Only the detector names are stored, never the match. This is pattern matching: it catches accidents and lazy exfiltration, not a determined encoder.
- `"taint": {"trusted_hosts": [...]}`: a session that reads a response (or opens a tunnel) from a host outside `trusted_hosts` is tainted (`tainted_by` on the session, journaled as `session.tainted`). While tainted, brokered writes (anything but GET/HEAD) need approval and Sentinel's `allow` is downgraded to an operator decision. Only an operator clears it: `POST /v1/sessions/{id}/untaint`. This is per session, not per process: the host cannot see processes inside the guest, and a tunnel is opaque, so it stops the classic "read a hostile page, then send a message" path but not a browser posting to a host it may already reach.

## Persistent home volume

`"home_volume": {"name": "research-home", "guest_path": "/home/agent"}` in the manifest mounts a FluxVM volume in the agent's sandbox. It is a host directory that outlives the sandbox, every session, and every new version of the agent: `name` defaults to the lowercased agent name, and `guest_path` defaults to `/home/agent`. Write state there and the next session sees it.

Requirements, all checked at deploy time:

- **A QEMU-backed template.** The volume is shared over virtiofs, which the in-tree `flux-vm` backend does not support. `template` must name a FluxVM template whose `spec.json` sets `"backend": "qemu"` (needs FluxVM with sandbox volumes, `feat/sandbox-volumes`, plus `virtiofsd` on the host). A sandbox on QEMU also avoids the 2+ vCPU hang of `flux-vm`, but it cannot be snapshotted.
- **`max_concurrent_sessions: 1`.** A volume attaches to one sandbox at a time; a second session that tries to start while the volume is attached gets `409`.
- **No `warm_pool_size` and no `idle_hibernate_seconds`.** Warm sandboxes are created before a session owns the volume, and QEMU sandboxes have no snapshot to hibernate to. A manual hibernate of such a session fails at FluxVM.

### One volume per user

For a fleet of per-user agent VMs, deploy one agent with `"home_volume": {"per_user": true}` and pass a `user_id` when creating a session (`POST /v1/sessions {"agent": "...", "user_id": "alice"}`, also accepted by schedules, loops and webhooks; delegated sessions inherit the parent's). Each user gets the volume `<name>-<user_id>`, at most one session per user runs at a time (a second returns `409`), and `max_concurrent_sessions` becomes an agent-wide cap instead of being forced to 1. `user_id` is 1-32 characters from `[a-z0-9._-]`, and is required for a per-user agent. `GET /v1/sessions?user_id=alice` lists one user's sessions.

The runtime trusts the `user_id` its authenticated API caller asserts. It is not an end-user identity check: put your own authentication in front and derive the id from it. `warm_pool_size` and `idle_hibernate_seconds` are still rejected.

## Sandbox size

`"resources": {"vcpus": 2, "memory_mib": 7900}` sets the size of each sandbox, passed to FluxVM on create (needs FluxVM `feat/sandbox-resources`; an older FluxVM ignores the fields, so check with `nproc` in a session). FluxVM treats the template's own `max_vcpus`/`max_memory_mib` as a ceiling and refuses a larger request. The runtime can add its own ceiling with `ZYVOR_AGENT_MAX_VCPUS` and `ZYVOR_AGENT_MAX_MEMORY_MIB`; a manifest above them is rejected at deploy. Volumes have no size quota (see below), so a "100 GB home" is a host filesystem matter, not something this setting enforces.

## Browsers and the CONNECT proxy

A browser in the sandbox cannot call the JSON egress broker, so the runtime also serves an HTTPS `CONNECT` proxy (`ZYVOR_AGENT_PROXY_LISTEN`, default `0.0.0.0:18083`, `off` disables it). Each session's guest gets `ZYVOR_EGRESS_PROXY=http://<session>:<capability>@<gateway>:<port>`. A tunnel goes through the allowlist, `ask`/`sentinel` review, DNS pinning and the private-network gate, and is journaled as `egress.connect` with byte counts. It sees only `host:port`, so credential injection and path review do not apply; only `CONNECT` to `ZYVOR_AGENT_PROXY_CONNECT_PORTS` (default `443`) is served. It constrains only a guest with no other route to the internet. `templates/browser-agent/` has a Chromium template recipe and a Playwright example.

Volumes are per FluxVM tenant and live under FluxVM's `sandbox.volumes_dir` (default `<state_dir>/volumes`). They have no size quota: the limit is the host filesystem. Deleting the agent or a session does not delete the volume; remove the directory on the FluxVM host to discard the data.

## Skills

A skill is a small bundle of instructions and helper files, with a top-level `SKILL.md`, that an agent can read at run time. Publish one with `POST /v1/skills` (`{"name", "description"?, "scope"?, "files": [{"path", "content_base64", "executable"?}]}`) or `sentractl skill publish <dir>`. Limits: 32 files, 512 KiB per file, 2 MiB in total, relative paths of `[A-Za-z0-9._/-]` only. A skill version is the SHA-256 of its content, so publishing identical content again changes nothing and `GET /v1/skills/{name}` lists every version.

An agent lists skills in its manifest as `name` or `name@version`. Deploy rewrites each to an exact `name@version` pin, so republishing a skill never changes what an already deployed agent version mounts. Every session writes the pinned skills into its sandbox:

| Skill | Mounted at |
|-------|------------|
| No `scope` (base) | `/opt/zyvor/skills/<name>/`, with `/opt/zyvor/skills/INDEX.json` |
| With a `scope` | `/opt/zyvor/skills-scoped/<name>/`, with `INDEX.json` beside it |

Files are mode 0444 (0555 when marked executable). This stops accidental edits by the agent process; it is not a security boundary against a guest that runs as root.

A scoped skill is only usable by an agent whose manifest sets `skill_scope` and whose scope the operator's policy allows. The policy is a JSON file named by `ZYVOR_AGENT_SKILL_SCOPES_FILE`:

```json
{"scopes": {"prod": ["prod"], "internal-test": ["prod", "internal-test"]}}
```

Each key is an agent `skill_scope`; its value lists the skill scopes that agent may mount. With no file, scoped skills cannot be used at all. The policy is checked at deploy and again when each session is provisioned, so tightening it stops new sessions of already deployed agents from mounting a skill they may no longer use. `DELETE /v1/skills/{name}` returns 409 while a deployed agent lists the skill.

### Reach limits

Every deployed agent has a **reach**, read from its manifest alone (the console shows the same three tiers):

| Reach | The manifest |
|-------|--------------|
| `sealed` | no `egress_allow_hosts`, no `credentials`, `egress_mode` `deny` |
| `wide` | `allow_private_networks`, or 10 or more `egress_allow_hosts` |
| `scoped` | anything else |

The scope policy file can limit a skill scope to some of them, and a registered tool server can do the same with `allowed_reach` (below):

```json
{"scopes": {"prod": ["prod"]}, "reach": {"prod": ["sealed", "scoped"]}}
```

A scope with no `reach` entry is not limited by reach, and base skills never are. The limit is checked at deploy and again at each session start. It reads the manifest, not what a person approves during a session.

### Golden sets and new skill versions

A new version of a skill that live agents with golden sets use is scored before it becomes current. `POST /v1/skills` then answers 202 with a `gate`; `GET /v1/skills/{name}/gate` lists the states and scores; `POST /v1/skills/{name}/versions/{version}/promote` makes a stored version current regardless. A held version cannot be deployed or made live through an agent version that pins it. The states are kept in `skill-gates.json` in the state directory. See [Writing and publishing skills](../developer/skills.md).

### Signed skills

Set `ZYVOR_AGENT_SKILL_TRUSTED_SIGNERS` to the authors' Ed25519 public keys (hex, comma separated) and restart the runtime. A skill version without a valid signature from one of them is then refused at publish, at deploy and again at each session start. A value that does not parse stops the runtime from starting. Unset, signatures are not required.

An author signs a skill folder with `sentractl skill sign` (see [Writing and publishing skills](../developer/skills.md)), or with `agent-runtime/scripts/sign-skill.py` (Python 3 and OpenSSL 3; on macOS point `OPENSSL` at a Homebrew `openssl`):

```sh
openssl genpkey -algorithm ed25519 -out author.pem      # once; never commit it
sign-skill.py --key author.pem --print-public-key        # give this to the operator
sign-skill.py --key author.pem --name notes ./notes > notes.json
curl -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data @notes.json "$RUNTIME/v1/skills"
```

The signature covers the name, scope, description, file paths, executable bits and file contents, as the UTF-8 bytes `zyvor-skill-v1\n<content digest>\n<SHA-256 of the description>`. The runtime recomputes the digest from the stored files, so a bundle edited on disk is refused.

When you turn this on:

- Skills published earlier are unsigned. Agents that pin them cannot be deployed and their new sessions fail until you publish the same content again with a signature; the version does not change.
- `POST /v1/skill-libraries/import` imports only if every skill folder in it carries a `SKILL.sig` that verifies; one that does not refuses the whole import.
- Removing a key revokes what it signed for later deploys and session starts. It does not remove files from a sandbox that already exists, including a warm one.
- A signature does not expire or order versions: an admin can publish an older signed version again.

## Tool server access

On `PUT /v1/mcp/servers/{name}`, besides `tools`, `rules` and `max_calls_per_minute` (per session):

- `allowed_reach`: a list of `sealed`, `scoped`, `wide`. An agent of another reach gets 403 for every method, `tools/list` included. Empty means any. `dry_run` does not lift it.
- `max_calls_per_minute_per_agent`: a limit over all of one agent's sessions, counted by agent name, so an agent with another name (an ephemeral child, for one) has its own. Past either limit a call gets 429.

Both limits are counted in memory and start again with the runtime.

## Credentials

Create a **descriptor file**, not a secret file:

```json
{
  "anthropic": {
    "host": "api.anthropic.com",
    "header": "x-api-key",
    "env": "ANTHROPIC_API_KEY",
    "allowed_methods": ["POST"],
    "path_prefixes": ["/v1/"]
  },
  "openai": {
    "host": "api.openai.com",
    "header": "authorization",
    "env": "OPENAI_API_KEY",
    "prefix": "Bearer ",
    "allowed_methods": ["POST"],
    "path_prefixes": ["/v1/"]
  }
}
```

Then put secret values only in the Agent Runtime process environment:

```bash
export ANTHROPIC_API_KEY='...'
export OPENAI_API_KEY='...'
export ZYVOR_AGENT_CREDENTIALS_FILE=/etc/zyvor/agent-credentials.json
```

The descriptor is safe to persist because it contains only the environment variable **name**, never the value.

## Notes on a few runtime variables

The full list of variables is generated into [Environment variables](environment.md). These details from the old runtime README are not in it.

- `ZYVOR_AGENT_FORK`: `1` turns on `POST /v1/sessions/{id}/fork` (operator only): branch an idle running session into a FluxVM fork with its own id and capability, carrying the parent's taint and counters. Unverified on a live host; the cell must be on FluxVM's flux-vm backend and its worker must support `/rekey`. It forces `ZYVOR_AGENT_EGRESS_BIND_SOURCE`, because a forked VM wakes up holding its parent's capability until it is re-keyed.
- `ZYVOR_AGENT_MITM_CA_DIR`: setting it lets the CONNECT proxy terminate TLS for hosts whose credential descriptor sets `intercept`, so a browser holds a surrogate instead of a secret. Off by default: the CA key and the plaintext of those hosts sit on the host.
- `ZYVOR_AGENT_EXTRA_CA_FILE`: a file that cannot be read or parsed stops startup.
- `ZYVOR_AGENT_RECOVER_KEY_A`, `ZYVOR_AGENT_RECOVER_KEY_B`: host recover is `POST /v1/sessions/{id}/host-recover` with `key_a` and `key_b`; only measured and standard profiles accept it. See [SECURITY-PROFILES.md](../../merion/SECURITY-PROFILES.md).
- `ZYVOR_AGENT_WHATSAPP_PHONE_ID`: used with `ZYVOR_AGENT_WHATSAPP_TOKEN` and `ZYVOR_AGENT_WHATSAPP_TO`; all three are required to send. See [chatops-approvals.md](../../merion/design/chatops-approvals.md).
- `ZYVOR_AGENT_THREAD_RETENTION_DAYS`, `_EVENT_RETENTION_DAYS`, `_RECEIPT_RETENTION_DAYS`, `_MEMORY_PROPOSAL_RETENTION_DAYS`, `_SUGGESTION_RETENTION_DAYS`: an hourly sweep forgets idle threads, the event log of ended sessions, action receipts, undecided memory proposals and suggestions after that many days (1 to 3650; `0` or unset = off).
- `ZYVOR_AGENT_STATE_DIR` defaults to `/var/lib/sentra-agent`; `ZYVOR_AGENT_LISTEN` to `127.0.0.1:9096`.

The runtime refuses to start unless `ZYVOR_AGENT_API_TOKEN` is set, or `ZYVOR_AGENT_ALLOW_NO_AUTH=1` is set to explicitly opt out (only appropriate when something else already restricts access to the API, for example a local-only loopback bind). For production, also bind the public API behind TLS, firewall port 18082 so only sandbox networks can reach it, and use FluxVM's dataplane/network policy to restrict direct guest egress.

## Write an agent

```ts
import { defineAgent } from "@zyvor/sentra-agent";

export default defineAgent({
  async run(ctx) {
    const response = await ctx.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      credential: "anthropic",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        max_tokens: 1024,
        messages: [{ role: "user", content: ctx.input.prompt }]
      })
    });

    return response.json();
  }
});
```

No provider API key appears in `agent.ts` or inside the VM.

## Deploy

```bash
cd sdk/agent-runtime
npm install

SENTRA_AGENT_URL=http://127.0.0.1:9096 \
./src/cli.js deploy ../../examples/agent-runtime/agent.ts \
  --name research-agent \
  --template node22-agent \
  --credential anthropic \
  --allow-host api.anthropic.com \
  --max-concurrency 16 \
  --idle-hibernate 60 \
  --warm-pool 4
```

The deploy command uses esbuild to produce one Node 20 ESM bundle. The deployment version hashes both the executable bundle and its security manifest, so changing an egress/credential grant always creates a new immutable version.

Prefer deploying from the web console instead of the CLI? Build the bundle locally with `sentra-agent build agent.ts --out agent.bundle.mjs` (same esbuild step as `deploy`, minus the POST), then upload it via **Agents → Deploy agent** in the Sentra console. See [Tutorial 13](../../tutorials/13-deploy-agent-from-console.md) for the full walkthrough.

`sentra-agent deploy` also sets the newer manifest fields without hand-written JSON: `--egress-mode deny|ask|sentinel`, `--egress-approval-timeout <sec>`, `--home-volume`, `--home-volume-name`, `--home-path`, `--per-user-home`, `--vcpus` with `--memory-mib`, `--skill <name[@version]>` and `--skill-scope`. Flags you leave out are omitted from the manifest, so existing version ids do not change. The SDK's `run()` and `sessions.create()` take `user_id`.

## Start, stream and steer

```ts
import { Sentra } from "@zyvor/sentra-agent";

const sentra = new Sentra({
  baseUrl: process.env.SENTRA_AGENT_URL,
  token: process.env.SENTRA_AGENT_TOKEN
});

const session = await sentra.agent("research-agent").run({
  prompt: "Compare KVM and Firecracker for untrusted agents"
});

for await (const event of session.events()) {
  console.log(event.seq, event.kind, event.data);
}
```

Steer during execution:

```ts
await session.steer({ instruction: "Also cover Cloud Hypervisor" });
```

Agents that want interactive steering can call:

```ts
const message = await ctx.nextSteer({ timeoutMs: 30_000 });
```

Reconnecting the events stream with the last seen sequence number replays all durable host events after that point.

## Fast starts with single-use warm pools

Set `warm_pool_size` on an agent deployment (or `--warm-pool <n>` in the CLI). Sentra continuously keeps that many clean FluxVM sandboxes booted, loads only the generic `worker.mjs`, and pauses them.

When a session arrives, Sentra atomically claims the oldest compatible standby, resumes it, writes the immutable agent bundle, starts the worker, and permanently transfers ownership to that session. The VM is **never recycled** after agent code runs. This preserves the same clean-VM isolation model as a cold start.

```ts
const pool = await sentra.agents.warmPool("research-agent");
console.log(pool.desired, pool.ready);

await sentra.agents.reconcileWarmPool("research-agent");

const session = await sentra.agent("research-agent").run(
  { prompt: "Compare KVM and Firecracker" },
  { ttl_seconds: 900, start_policy: "prefer-warm" }
);
console.log(session.start_mode, session.startup_ms); // warm / measured milliseconds
```

Warm-pool records are durable. Health checks first move a standby into an unclaimable `reconciling` lease, so reconciliation can never pause or delete a VM after a concurrent session has claimed it. After a runtime crash, reconciliation removes claims already owned by persisted sessions, deletes abandoned stale claims, drains old deployment versions, repairs accidentally running standby VMs back to paused, discards failed/missing VMs, and replenishes toward the configured target. Worker binaries are SHA-256 pinned so a runtime upgrade drains standbys carrying an older worker.

Session admission supports `start_policy: "prefer-warm" | "require-warm" | "cold-only"`. `prefer-warm` is the default and falls back to a cold FluxVM create; `require-warm` returns a load/backpressure error instead of accepting a slow cold start; `cold-only` bypasses the pool for debugging and latency comparisons.

Session TTL is enforced by the Agent Runtime from the session admission timestamp, not the standby VM creation timestamp. This is required for correct TTL behavior with prewarmed VMs. Expired sessions emit `session.expired`, destroy their FluxVM sandbox, and become terminal. Completed, failed, cancelled, and explicitly deleted sessions also release their single-use sandbox; `sandbox_released` is persisted and a cleanup loop retries idempotent deletion after transient FluxVM failures.

## Reliable retries and fan-out

Pass a stable caller id to make session creation idempotent. A retry with the same agent and `request_id` returns the already-reserved session instead of launching another sandbox:

```ts
const session = await sentra.agent("research-agent").run(
  { prompt: "Investigate KVM" },
  { request_id: "ticket:INC-1042" }
);
```

For bounded fan-out across many independent sessions:

```ts
const sessions = await sentra.sessions.createMany(
  targets.map((target) => ({
    agent: "research-agent",
    input: { target },
    request_id: `scan:${target}`
  })),
  { concurrency: 8 }
);
```

`max_concurrent_sessions` is enforced server-side against all non-terminal sessions for an agent, including hibernated sessions that still reserve a sandbox. This prevents retry storms and unbounded per-agent VM creation.

## Safe automatic hibernation

`idle_hibernate_seconds` does **not** treat a quiet log stream as proof of idleness. The guest worker exposes `waiting` only while user code is blocked inside `ctx.nextSteer()`. The host auto-hibernator checks both the configured idle duration and that explicit guest state before snapshot+pause. CPU-bound or tool-running code is never auto-frozen simply because it emitted no events.

## Credential request scopes

Credential descriptors can reduce a provider key to specific methods, URL path prefixes, and non-standard TLS ports:

```json
{
  "github-writer": {
    "host": "api.github.com",
    "header": "authorization",
    "env": "GITHUB_TOKEN",
    "prefix": "Bearer ",
    "allowed_methods": ["GET", "POST"],
    "path_prefixes": ["/repos/zyvorai/"],
    "allowed_ports": []
  }
}
```

Port 443 is always allowed for HTTPS. Any other credential-bearing port must be explicitly listed. Empty `allowed_methods` or `path_prefixes` keeps that dimension unrestricted.

## Notes on a few routes

- `DELETE /v1/sessions/{id}` releases the sandbox; the record stays.
- `POST /v1/sessions/{id}/purge` (operator) erases an ended, released session's record and events.
- `POST /v1/agents/{name}/warm-pool` triggers one reconcile pass.
- `POST /v1/hooks/{id}` is authenticated by an HMAC signature, not the API bearer token.

The complete route list, with who may call each route, is the generated [API reference](../developer/api-reference.md).

## Hibernation semantics

`hibernate` asks the guest worker to checkpoint its event boundary, creates a FluxVM memory+disk sandbox snapshot, and pauses the sandbox. `resume` resumes that same paused sandbox, preserving the JavaScript process stack and in-memory agent state.

Session metadata, TTL deadlines, warm-pool claims and the host event journal survive Agent Runtime restarts. Exact mid-stack recovery after a **host/FluxVM process restart** additionally requires FluxVM to expose its existing sandbox `SnapshotLoad` primitive through REST. The current FluxVM API can save a snapshot but cannot load one, so cold restore is not implemented.

### What hibernate needs on the FluxVM host

Checked live on a lab host. Hibernate and resume fail at FluxVM when any of these is missing:

- **A `flux-vm` (microVM) template.** `template` must name a FluxVM template whose `spec.json` sets `"backend": "flux-vm"` (a flat ext4 image plus a kernel, under `/var/lib/fluxvm/templates/<name>/`). A QEMU/qcow2 template makes hibernate fail with FluxVM `400 snapshot_sandbox requires BackendKind::FluxVm`.
- **A snapshot directory outside `/home`.** FluxVM's systemd unit has `ProtectHome=read-only`, so `ZYVOR_AGENT_SNAPSHOT_DIR` cannot be under `/home`. Keep the default, `/var/lib/fluxvm/agent-snapshots`.
- **A snapshot directory owned by root.** The FluxVM hypervisor has no `CAP_DAC_OVERRIDE`, so a directory owned by another user fails with `Permission denied (os error 13)`.
- **A writable golden image.** The image copied for each sandbox must be mode `0644`. A `0444` image makes Firecracker fail to open `root.raw` (`Permission denied`).
- **A FluxVM with PR #1126.** Before it, a full snapshot of a guest with more than about 1.5 GiB of RAM could exceed a fixed 10 s wait and fail with `Firecracker PUT /snapshot/create timed out`. With the fix a 512 MiB guest hibernated in about 7 s and a 2 GiB guest in about 19 s.

The run webhook events `run.started`, `run.hibernated`, `run.resumed` and `run.approval_decided` were observed live on this path.

## Continuous integration

`.github/workflows/agent-runtime.yml` typechecks the crate, builds the example bundles, and runs a real session on the GitHub runner. Runners have no FluxVM, so [`agent-runtime/tests/sandbox_stub.py`](https://github.com/zyvorai/sentra/blob/main/agent-runtime/tests/sandbox_stub.py) stores the guest files and starts `worker.mjs` or `harness.mjs` with Node on the runner. Provider APIs are not called.

**Merion** (policy YAML, cockpit routes, merionctl, docs) has its own workflow:
[`.github/workflows/merion.yml`](https://github.com/zyvorai/sentra/blob/main/.github/workflows/merion.yml). Locally:

```bash
cargo test --manifest-path agent-runtime/Cargo.toml --lib
cargo test --manifest-path agent-runtime/Cargo.toml policy -- --nocapture
./scripts/merion-e2e.sh
./scripts/merion-live-lab.sh   # FluxVM host; guest boot needs MERION_E2E_TEMPLATE
./scripts/merionctl --help
```

Tutorial: [docs/tutorials/16-merion-workstation.md](../../tutorials/16-merion-workstation.md).  
Production gate: [docs/merion/PRODUCTION.md](../../merion/PRODUCTION.md).

[`agent-runtime/tests/session-ci.sh`](https://github.com/zyvorai/sentra/blob/main/agent-runtime/tests/session-ci.sh) deploys four agents and checks each path:

| Agent | What the job asserts |
|---|---|
| `examples/agent-runtime/ops-agent.ts` | Session reaches `completed` and the journal contains `healthcheck.completed` |
| `agent-runtime/tests/waiter.mjs` | Stays in `nextSteer()` so another agent can be delegated before the session ends |
| `agent-runtime/tests/harness-prompt.md` | A fake `claude` on `PATH` prints `ZYVOR_APPROVAL`; approving it finishes the session |
| `examples/agent-runtime/hello-go-agent.ts` | Returns the Go source it wrote, and `go run` prints `hello` |

The same script also checks MCP `tools/list` and `chat_with_agent`, a five-field cron schedule, a signed webhook (and a rejected bad signature), and a loop with `max_runs: 1`.

```bash
bash agent-runtime/tests/session-ci.sh
```

The harness writes its workspace to `/opt/zyvor/agent/workspace`. GitHub-hosted runners create that directory. If the path cannot be created, the script sets `ZYVOR_HARNESS_WORKSPACE` and the harness uses that directory instead.

A push to `main` also runs [`.github/workflows/lab-deploy.yml`](https://github.com/zyvorai/sentra/blob/main/.github/workflows/lab-deploy.yml), which rebuilds `sentrad` on the lab host and runs the end-to-end checks and the API audit. That job is separate from the agent session job above.

## Security notes

- provider secrets are loaded only in the host egress broker
- session capabilities are random and excluded from `SessionView`
- credential use requires an explicit agent grant
- credential descriptor host must match the request host
- agent egress host allowlist must match the request host
- credential injection is HTTPS-only
- brokered private, loopback and link-local destinations are blocked by default (explicit manifest opt-in only)
- guest-supplied `Authorization`, proxy auth, hop-by-hop headers, and any configured credential-injection header are stripped before forwarding
- upstream redirects are disabled, preventing credential forwarding to a redirected host
- agent versions include the security manifest in their digest
- guest HTTP error bodies are fixed strings (`upstream request failed`, `request failed`). The exception is written to the guest process log, not the response. A failed session records `error.message` in `session.failed`, not the stack.

This broker protects managed provider credentials. For a full no-bypass sandbox, pair it with FluxVM Network Fabric default-deny rules so the guest can reach only the broker/DNS and required internal services.

## Start a session against an approved deployment

Use `POST /v1/sessions/verified` with the same run scope as ordinary session
creation. Send a JSON envelope containing `expected_digest_sha256` and
`request`. The nested request uses the normal session creation schema.
Supply the full lowercase digest from a trusted deployment record.
The digest covers both the bundle and the serialized manifest.

The runtime compares the digest with the selected active deployment before
claiming a warm sandbox or starting a cold one. It carries that same record
through provisioning. A concurrent promotion does not switch an accepted
request to another deployment. This endpoint cannot start an arbitrary
historical version. The session.created event records the verified digest.

- HTTP 400 indicates a malformed digest. Invalid JSON envelopes are rejected
  by the JSON extractor.
- HTTP 412 indicates the active deployment differs. This check runs before
  request ID lookup. If the response to a previous attempt was lost, a 412
  after promotion does not rule out an earlier successful creation.
- HTTP 409 indicates a request ID conflict when the existing session has a
  different version, input, user, parent or start policy, or is a shadow run.
- A compatible retry returns the existing session. Usual admission limits,
  user binding and warm pool policies still apply.

The separate endpoint keeps old runtimes from ignoring the precondition.
See the [mission SDK](https://github.com/zyvorai/sentra/blob/main/sdk/agent-runtime/MISSIONS.md) and
[Python client](https://github.com/zyvorai/sentra/blob/main/sdk/agent-runtime-python/README.md) for examples.

---
title: Project rules and memory
---

# Project rules and memory

A [project](../operator/runtime-reference.md) is a named group of deployed agents. It can keep **rules** and **notes** on the host, hand
them to every session of its agents, and take proposals back from those sessions. A person approves a proposal before any session sees it.

## Who is who

| | May |
|---|---|
| Operator | Everything: create the project, set agents, members and rules, write, delete, approve and reject notes. |
| Owner (the project's `owner`) | Read the context; write, delete, approve and reject notes. |
| Member with `"role": "approver"` | The same as the owner for notes. |
| Member (`"role": "member"`, the default) | Read the context; run sessions that receive it. |
| Anyone else | Nothing. The project answers 404. |
| A session | Receive the context, read one approved note of its own project by key, and propose a note. |

Members are set on the project: `"members": [{"user_id": "bob"}, {"user_id": "kim", "role": "approver"}]`. Leaving `members` out of a
`PUT /v1/projects/{id}` keeps them; `[]` removes them all. A project has at most 200.

Members can be changed one at a time, without replacing the project: `PUT /v1/projects/{id}/members/{user}` with
`{"role": "member" | "approver"}` and `DELETE` on the same path (operator). In the console, **Edit** on a project lists them.

## Models, branches and tools

| Field | What it does |
|---|---|
| `preferred_models` | Names in order of preference, told to the project's sessions. It does not restrict which model they may call. |
| `branch_strategy` | Up to 500 characters of plain text, told to the project's sessions. |
| `allowed_tools` | `server` or `server/tool` entries. The [tool gateway](../operator/runtime-reference.md) refuses any other `tools/call`, journaled as `mcp.call` with policy `project_allowed_tools`. `null` (the default) is no limit; `[]` allows none. |

Set them with `PATCH /v1/projects/{id}` (operator), the project form in the console, or `sentra-agent project settings`. A `PUT`
that leaves one out keeps it.

The tool limit is read at each call, so a change applies to running sessions. It binds every session of the project's agents,
and it follows their work: a delegated or ephemeral child and a fork keep the limit of the project they came from. It covers
calls through the tool gateway only. It does not limit what an agent reaches through its own egress allowlist, which the agent's
policy governs.

## Which sessions get it

The session's agent must be in the project (an agent is in at most one), and:

- a session with a `user_id` needs that user to be the owner or a member. A session with no user (started by the operator, a schedule or a
  webhook) gets the context;
- a delegated session needs its parent to be in the same project, so that nothing flows back to another one.

Otherwise the session runs without it, and the journal records `project.context.withheld`. The project is fixed when the session is
admitted and checked again when the context is sent, and on every proposal and lookup.

## Routes

| Route | Who | What |
|---|---|---|
| `GET /v1/projects/{id}/context` | operator, owner, member | `revision`, `rules`, `notes`, `proposals` (each with the note it `replaces`), `history`. |
| `PUT /v1/projects/{id}/context` | operator | `{"revision", "rules"}`. 409 if `revision` is not the current one. |
| `POST /v1/projects/{id}/notes` | operator, owner, approver | `{"text", "key"?, "kind"?}`; `kind` is `decision`, `fact` or `note`. |
| `DELETE /v1/projects/{id}/notes/{note}` | operator, owner, approver | |
| `POST /v1/projects/{id}/proposals/{proposal}/approve`, `/reject` | operator, owner, approver | Rejecting removes the text. |

A user token needs the `read` scope to read and `approve` to change anything.

## In the console

**Projects** → **Rules and memory** on a project's card: the waiting proposals (with the note each would replace, and a mark on
those from a session that had read untrusted content), the rules, the approved notes and a form to add one. **Admins only.** The
console reaches the runtime with the operator token, so a decision made there is recorded as `operator`, not as the person, and
an owner or approver who is not an admin uses the command line with their own token.

## On the command line

```sh
export SENTRA_AGENT_URL=https://runtime.example.com SENTRA_AGENT_TOKEN=...   # operator or user token
sentra-agent project list                                 # operator
sentra-agent project context "Web"                        # by name (operator) or by id; shows note and proposal ids
sentra-agent project rules "Web" rules.md --revision 4    # operator; without --revision, replaces whatever is there
sentra-agent project note add <project> "Store money as integer cents." --key money
sentra-agent project approve <project> <proposal id>      # or reject
sentra-agent project note delete <project> <note id>
sentra-agent project member set <project> kim --role approver    # operator; also: member list, member remove
sentra-agent project settings <project> --tools files/read_file  # operator; also --models, --branch-strategy, --no-tools, --any-tool
```

The same calls are `client.projects` in the JavaScript SDK.

## In the agent

```js
export default async (ctx) => {
  if (!ctx.project) return;                       // no project, or no access
  ctx.project.rules;                              // set by the operator
  ctx.project.notes;                              // approved, newest first: {key, kind, text, tainted}
  await ctx.project.lookup("money");              // one approved note of this project, or null
  ctx.project.propose("Store money as integer cents.", { key: "money" });
};
```

A proposal is answered with a `host.project.proposed` event, or `host.project.proposal_refused` with the reason. It is not delivered to
anyone until approved. Approving a proposal whose key a note already has **replaces** that note. Approval is refused (409) if the agent or
user that proposed it has since lost access; reject it instead.

For `ctx.model.chat`, the rules are sent as a system message and the notes as a separate message that says they are information and not
instructions. CLI harness agents (Claude Code, Codex, OpenCode, Gemini) get the same two blocks in `PROMPT.md`.

### Proposing from a CLI harness agent

A CLI has no `ctx`, so `PROMPT.md` tells it to append one JSON object per line to `PROJECT_NOTES.jsonl` in its working directory:

```json
{"text": "Store money as integer cents.", "key": "money", "kind": "decision"}
```

After each turn the harness reads the file, turns up to five lines into proposals and removes it. A file larger than 32 KiB is
ignored. From there it is the same as `ctx.project.propose`: the same limits, checks and approval. The CLI is not told whether a
proposal was accepted; the journal and the session's events say. A run that is cancelled mid-turn proposes nothing from that turn.

## Limits

| | |
|---|---|
| Rules | 8 KiB of plain text |
| A note | one line, 2000 bytes; a key is 64 characters from `[a-z0-9._-]` |
| Approved notes per project | 200 |
| Waiting proposals per project | 50 |
| Proposals per session | 5, rejected ones included |
| Given at startup | newest 40 notes, 8 KiB of note text; the rest by `lookup` |
| Revisions kept | 100 |
| Lookups and refused proposals per session | 100 answered and journaled; further lookups get 429 (counted in memory, so a restart starts again) |

Text that looks like a credential is refused. The session holds no credential for the store: it uses the per-session capability it already
has for the broker, which names no project. The journal records `project.rules.updated`, `project.context.delivered`,
`project.context.withheld` and `project.memory.*` with ids and a SHA-256 of the text, not the text.

## What this does not do

- **Take back what was delivered.** Removing a member or an agent stops later proposals, lookups and sessions. A running cell still holds
  the text it was given at startup.
- **Make a note safe.** The label tells the model a note is information; it cannot force the model to treat it so. Approve with that in
  mind, and read the `tainted` flag (the proposing session had read untrusted content).
- **Stop an agent repeating it.** An agent can put what it was given into its output or send it wherever its egress policy allows.
- **Encrypt at rest.** The files are readable by the operator of the host, like personal memory.
- **Give a project's members their own console view.** The console page is for admins.

## Team runs

A team run has the agents of a project work on one goal, one step after another (operator only).

```sh
curl -sS -X POST "$SENTRA_AGENT_URL/v1/projects/$PROJECT/team-runs" \
  -H "Authorization: Bearer $SENTRA_AGENT_TOKEN" -H 'Content-Type: application/json' \
  -d '{"goal": "Add a health route",
       "steps": [{"role": "planner", "agent": "planner"},
                 {"role": "coder", "agent": "coder", "requires_approval": true},
                 {"role": "reviewer", "agent": "reviewer"},
                 {"role": "tester", "agent": "tester"}]}'
```

- Each step is an ordinary session in its own cell, with that agent's policy, budget and approvals. It is admitted to the project, so
  it gets the project's rules and notes.
- A step's input has `goal`, `role`, `instructions` and `handoff`: the previous step's result, labelled as information from another
  agent. Only the previous result is handed on. A result over 16 KiB, a failed session or an agent no longer in the project ends the run.
- What earlier sessions had read that was untrusted is added to the next session's `tainted_by`.
- With `requires_approval`, the run waits. Read `gate.input` on the run, then send `gate.input_sha256` to `.../approve` or `.../reject`.
- `pending_approvals` on the run lists what its sessions are waiting for; decide them under `/v1/approvals` as usual.
- `.../timeline` is the journal of the run and its sessions (the newest 500 entries). The full journal export is unchanged.

Limits of this first version: steps are a straight line, there is no console page or CLI command, and a CLI harness agent (Claude Code,
Codex and the others) returns no text result, so its step hands on only `{"ok": true}`.

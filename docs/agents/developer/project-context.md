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
instructions. CLI harness agents (Claude Code, Codex, OpenCode) get the same two blocks in `PROMPT.md`.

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
- CLI harness agents receive the context but cannot propose yet. There is no console page, CLI command or gateway route for the context yet.

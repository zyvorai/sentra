---
title: Agent runtime API reference
sidebar_position: 1
---

<!-- GENERATED FILE. Do not edit. Run `python3 scripts/docs/agent_routes.py` to regenerate. -->

# Agent runtime API reference

This page is generated from the source. Do not edit it by hand: change the code (or `scripts/docs/agent_routes.descriptions.json` for the one-line descriptions) and regenerate.

```sh
python3 scripts/docs/agent_routes.py          # write this page
python3 scripts/docs/agent_routes.py --check  # exit 1 if this page is out of date
```

263 routes in all: 257 on the runtime API, 6 on the broker port, and 123 in the console gateway table. Not yet described: 179 of 263 runtime and broker routes.

## How callers are told apart

- **Operator token.** The bearer token set in `ZYVOR_AGENT_API_TOKEN`. It may call every route in the first table. When the runtime is started with `ZYVOR_AGENT_ALLOW_NO_AUTH` and no token, every caller is the operator.
- **User token.** A token that starts with `kut1.`, minted with `POST /v1/user-tokens`. It may call only the routes the **Callers** column marks as reachable with one; every other route answers 403. The column is derived from `user_route` in `agent-runtime/src/authz.rs` (its match arms are parsed and evaluated for each route when this page is generated). `own only` means the runtime also checks that the object (session, thread, goal, approval, artifact or user) belongs to the token's user, and answers 404 otherwise. The scope is what the token must carry: `read`, `run` or `approve`.
- **No bearer token.** The routes in the last table of the runtime section are registered outside the auth middleware. Each one has its own credential, shown in the **Auth** column.

## Runtime API

Served on `ZYVOR_AGENT_LISTEN` (default `127.0.0.1:9096`).

### a2a

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| POST | `/v1/a2a/{name}` | `a2a::rpc` | operator only | One JSON-RPC 2.0 request to the agent over A2A. Always answers HTTP 200; failures are in the body. Answers an error in the body when `ZYVOR_AGENT_A2A_URL` is not set. |

### a2a-remotes

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/a2a-remotes` | `a2a_client::list_remotes` | operator only | Lists the remote A2A agents sessions may call. |
| GET | `/v1/a2a-remotes/{name}` | `a2a_client::get_remote` | operator only |  |
| PUT | `/v1/a2a-remotes/{name}` | `a2a_client::put_remote` | operator only | Registers or replaces a remote A2A agent (endpoint URL and timeout). The change is journaled. |
| DELETE | `/v1/a2a-remotes/{name}` | `a2a_client::delete_remote` | operator only |  |

### agents

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/agents` | `list_agents` | operator only | Lists the deployed agents as `{items: [...]}`. |
| POST | `/v1/agents` | `deploy_agent` | operator only | Deploys an agent from a manifest and bundle and answers 201 with the agent record. In Merion mode the request must carry a valid `x-merion-manifest-signature` header. |
| GET | `/v1/agents/{name}` | `get_agent` | operator only | Returns one agent record, or 404. |
| DELETE | `/v1/agents/{name}` | `retire_agent` | operator only | Retires an agent: it starts no new sessions, and its versions, past runs and audit stay. Refused with 409 while any of its sessions is still running. |
| GET | `/v1/agents/{name}/.well-known/agent-card.json` | `a2a::card` | operator only | Returns the agent's A2A agent card. |
| GET | `/v1/agents/{name}/binary-pins` | `list_binary_pins` | operator only |  |
| DELETE | `/v1/agents/{name}/binary-pins` | `clear_binary_pins` | operator only |  |
| GET | `/v1/agents/{name}/canary` | `canary::get_canary` | operator only |  |
| POST | `/v1/agents/{name}/canary` | `canary::start_canary` | operator only |  |
| DELETE | `/v1/agents/{name}/canary` | `canary::end_canary` | operator only |  |
| GET | `/v1/agents/{name}/identity-key` | `identity::identity_key` | operator only |  |
| POST | `/v1/agents/{name}/identity-token` | `identity::issue_token` | operator only |  |
| GET | `/v1/agents/{name}/pack` | `pack_agent` | operator only |  |
| POST | `/v1/agents/{name}/pause` | `halt::pause_agent` | operator only |  |
| DELETE | `/v1/agents/{name}/pause` | `halt::resume_agent` | operator only |  |
| GET | `/v1/agents/{name}/policy` | `get_agent_policy` | operator only |  |
| PUT | `/v1/agents/{name}/policy` | `put_agent_policy` | operator only |  |
| GET | `/v1/agents/{name}/policy-suggestions` | `get_policy_suggestions` | operator only |  |
| POST | `/v1/agents/{name}/promote` | `promote_agent` | operator only | Makes an existing version the live one; rolling back is promoting an older version. Sessions already running keep their version. A version a golden set did not release needs `override_gate`. |
| POST | `/v1/agents/{name}/redteam` | `redteam::start_redteam` | operator only |  |
| PUT | `/v1/agents/{name}/redteam-schedule` | `redteam::set_schedule` | operator only |  |
| GET | `/v1/agents/{name}/release` | `release::get_release` | operator only | Returns the latest gated release of the agent: its state and its scores against the golden sets, or 404. |
| POST | `/v1/agents/{name}/shadow` | `shadow::start_shadow` | operator only |  |
| GET | `/v1/agents/{name}/versions` | `list_agent_versions` | operator only | Lists every deployed version of the agent, newest first, and which one is live. |
| GET | `/v1/agents/{name}/versions/{version}/bom` | `bom::get_bom` | operator only |  |
| GET | `/v1/agents/{name}/warm-pool` | `get_warm_pool` | operator only |  |
| POST | `/v1/agents/{name}/warm-pool` | `reconcile_warm_pool` | operator only |  |

### agui

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| POST | `/v1/agui` | `agui::agui_run` | also user token, scope `run` |  |

### alert-rules

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/alert-rules` | `alerts::get_rules` | operator only | Returns the alert rules. |
| PUT | `/v1/alert-rules` | `alerts::put_rules` | operator only | Replaces the whole set of alert rules. |

### alerts

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/alerts` | `alerts::list_alerts` | operator only | Returns the last 100 alerts, newest first. |

### approvals

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/approvals` | `list_approvals` | also user token, scope `read` | Lists approvals. A user token sees only approvals of its own sessions. |
| POST | `/v1/approvals` | `create_approval` | operator only | Creates a pending approval for an active session. `prompt` is required. |
| POST | `/v1/approvals/{id}` | `decide_approval` | also user token, scope `approve` (own only) | Decides a pending approval as `approved` or `denied`. Answers 409 when it is already decided or its changeset has expired. |
| POST | `/v1/approvals/{id}/retry-apply` | `retry_apply` | operator only |  |
| GET | `/v1/approvals/{id}/second-opinion` | `second_opinion::get_opinion` | also user token, scope `read` (own only) |  |
| POST | `/v1/approvals/{id}/second-opinion` | `second_opinion::ask_opinion` | operator only |  |

### artifacts

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/artifacts` | `goals::list_artifacts` | also user token, scope `read` |  |
| POST | `/v1/artifacts` | `goals::create_artifact` | operator only |  |
| GET | `/v1/artifacts/{a}/diff/{b}` | `goals::diff_artifacts` | also user token, scope `read` (own only) |  |
| GET | `/v1/artifacts/{id}` | `goals::get_artifact` | also user token, scope `read` (own only) |  |

### audit

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/audit` | `list_audit` | also user token, scope `read` | Returns recent audit journal rows (at most 500) and the chain verification result. A user token sees only rows of its own sessions. |

### connections

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/connections` | `connections::list_connections` | also user token, scope `read` |  |
| PUT | `/v1/connections/{name}` | `connections::put_connection` | also user token, scope `run` |  |
| DELETE | `/v1/connections/{name}` | `connections::delete_connection` | also user token, scope `run` |  |

### controls

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/controls` | `controls::get_controls` | operator only |  |

### data-policy

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/data-policy` | `data_policy::overview` | operator only | Returns the data-sensitivity rules in force and the latest decisions about classified data (`?session_id=`, `?limit=`). Operator only. |

### demos

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/demos` | `demos::demo_list` | also user token, scope `read` |  |
| POST | `/v1/demos` | `demos::demo_save` | operator only |  |
| POST | `/v1/demos/{id}` | `demos::demo_run` | also user token, scope `run` |  |
| DELETE | `/v1/demos/{id}` | `demos::demo_delete` | operator only |  |

### eval-runs

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/eval-runs` | `evals::list_eval_runs` | operator only | Lists eval runs, optionally for one eval with `?eval_id=`. |

### evals

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/evals` | `evals::list_evals` | operator only |  |
| POST | `/v1/evals` | `evals::create_eval` | operator only | Creates an eval set `{name, agent, cases}`. Answers 404 for an unknown agent and 400 when validation fails. |
| PATCH | `/v1/evals/{id}` | `evals::patch_eval` | operator only | Sets `nightly` or the `gate`, or replaces `cases` (with the current `revision`; 409 otherwise). |
| DELETE | `/v1/evals/{id}` | `evals::delete_eval` | operator only |  |
| GET | `/v1/evals/{id}/revisions` | `evals::list_revisions` | operator only | Lists the cases the eval set had before each change, newest first (the last 20). |
| POST | `/v1/evals/{id}/run` | `evals::start_eval_run` | operator only | Starts a run of the eval set against the agent's live version and answers 202 at once; the cases run in the background. Answers 429 when that eval is already running. |

### evidence

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/evidence` | `evidence::get_evidence` | operator only | Returns the signed evidence pack for `?from=&to=`. Answers 404 unless a recording key is set. |

### export

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/export/audit` | `export_audit` | operator only | Full audit export as `json` or `ocsf` (`?format=`). Needs a valid `x-merion-export-token` for the audit export. |

### export-tokens

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| POST | `/v1/export-tokens` | `mint_export_token` | operator only | Mints a scoped export token. Without one nothing leaves through the export routes. |

### feedback

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/feedback` | `feedback::list_feedback` | operator only |  |

### goals

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/goals` | `goals::list_goals` | also user token, scope `read` |  |
| POST | `/v1/goals` | `goals::create_goal_route` | also user token, scope `run` |  |
| GET | `/v1/goals/{id}` | `goals::get_goal_route` | also user token, scope `read` (own only) |  |
| PATCH | `/v1/goals/{id}` | `goals::patch_goal_route` | also user token, scope `run` (own only) |  |
| POST | `/v1/goals/{id}/advance` | `goals::advance_step` | operator only |  |
| POST | `/v1/goals/{id}/browse` | `goals::goal_browse` | operator only |  |
| POST | `/v1/goals/{id}/plan` | `goal_plan::start_planning` | also user token, scope `run` (own only) |  |
| POST | `/v1/goals/{id}/plan/accept` | `goal_plan::accept_plan` | also user token, scope `run` (own only) |  |
| POST | `/v1/goals/{id}/plan/reject` | `goal_plan::reject_plan` | also user token, scope `run` (own only) |  |

### halt

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/halt` | `halt::get_halt` | operator only | Returns the kill-switch state. |
| POST | `/v1/halt` | `halt::set_halt` | operator only | Sets the kill switch: no new session starts (423). With a JSON body, `cancel_running` defaults to true and running sessions are cancelled; with no body they are left to finish. |
| DELETE | `/v1/halt` | `halt::clear_halt` | operator only | Clears the kill switch. Clearing is a separate, explicit step. |

### inbox

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/inbox` | `inbox` | also user token, scope `read` | What a phone shows on open: the user's pending approvals and latest runs. The operator passes `?user_id=`. |

### judge

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/judge` | `eval_judge::status` | operator only |  |
| POST | `/v1/judge/test` | `eval_judge::self_test` | operator only |  |

### keep

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/keep/status` | `demos::merion_status` | operator only |  |

### knowledge

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/knowledge/graph` | `knowledge::get_graph` | also user token, scope `read` |  |
| GET | `/v1/knowledge/note` | `knowledge::get_note` | also user token, scope `read` |  |
| PUT | `/v1/knowledge/note` | `knowledge::put_note` | also user token, scope `run` |  |
| DELETE | `/v1/knowledge/note` | `knowledge::delete_note` | also user token, scope `run` |  |
| GET | `/v1/knowledge/notes` | `knowledge::list_notes` | also user token, scope `read` |  |
| GET | `/v1/knowledge/search` | `knowledge::search_notes` | also user token, scope `read` |  |

### loops

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/loops` | `schedules::list_loops` | operator only |  |
| POST | `/v1/loops` | `schedules::create_loop` | operator only |  |
| DELETE | `/v1/loops/{id}` | `schedules::delete_loop` | operator only |  |

### mcp

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| POST | `/mcp` | `mcp::handle` | operator only | JSON-RPC 2.0 MCP server over the agent API: `initialize`, `tools/list`, `tools/call` and `ping`. |
| GET | `/v1/mcp/servers` | `mcp_gateway::list_servers` | operator only | Lists the registered MCP tool servers. |
| GET | `/v1/mcp/servers/{name}` | `mcp_gateway::get_server` | operator only |  |
| PUT | `/v1/mcp/servers/{name}` | `mcp_gateway::put_server` | operator only | Registers or replaces a tool server from the request body. The change is journaled. |
| DELETE | `/v1/mcp/servers/{name}` | `mcp_gateway::delete_server` | operator only |  |
| GET | `/v1/mcp/servers/{name}/dry-run` | `mcp_gateway::dry_run_report` | operator only | Lists calls the server's rules would have refused while `dry_run` was on, newest first, with a count per tool. |
| GET | `/v1/mcp/servers/{name}/pins` | `mcp_gateway::list_pins` | operator only |  |
| POST | `/v1/mcp/servers/{name}/pins/{tool}/approve` | `mcp_gateway::approve_pin` | operator only |  |

### memory

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/memory` | `memory::get_memory` | also user token, scope `read` |  |
| POST | `/v1/memory` | `memory::add_memory` | also user token, scope `run` |  |
| DELETE | `/v1/memory` | `memory::forget_all` | also user token, scope `run` |  |
| GET | `/v1/memory/history` | `memory::get_history` | also user token, scope `read` |  |
| DELETE | `/v1/memory/history` | `memory::clear_history` | also user token, scope `run` |  |
| POST | `/v1/memory/history/{seq}/undo` | `memory::undo_change` | also user token, scope `run` |  |
| PUT | `/v1/memory/settings` | `memory::put_settings` | also user token, scope `run` |  |
| PATCH | `/v1/memory/{id}` | `memory::patch_memory` | also user token, scope `run` |  |
| DELETE | `/v1/memory/{id}` | `memory::delete_memory` | also user token, scope `run` |  |
| POST | `/v1/memory/{id}/accept` | `memory::accept_memory` | also user token, scope `run` |  |
| POST | `/v1/memory/{id}/reject` | `memory::reject_memory` | also user token, scope `run` |  |

### merion

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/merion/status` | `demos::merion_status` | operator only |  |

### model-budgets

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/model-budgets` | `model_call::budgets` | operator only |  |

### model-grants

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/model-grants` | `model_call::list_grants` | operator only |  |
| DELETE | `/v1/model-grants/{key}` | `model_call::revoke_grant` | operator only |  |

### model-usage

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/model-usage` | `model_call::usage` | operator only | Returns calls, failures, tokens and latency per endpoint, from the journal. |

### org

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/org` | `org::org` | operator only |  |

### project-memberships

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/project-memberships` | `project_runs::memberships` | also user token, scope `read` | With a user token: the projects that user belongs to and their role in each. |

### projects

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/projects` | `projects::list_projects` | operator only |  |
| POST | `/v1/projects` | `projects::create_project` | operator only |  |
| GET | `/v1/projects/{id}` | `projects::get_project` | operator only |  |
| PUT | `/v1/projects/{id}` | `projects::replace_project` | operator only |  |
| PATCH | `/v1/projects/{id}` | `projects::patch_project` | operator only | Operator only. Sets preferred models, branch strategy and the tool limit; a field left out stays as it is. |
| DELETE | `/v1/projects/{id}` | `projects::delete_project` | operator only |  |
| GET | `/v1/projects/{id}/context` | `project_context::get_context` | also user token, scope `read` | A project's rules, approved notes, waiting proposals and revisions. For a user token, only its own projects. |
| PUT | `/v1/projects/{id}/context` | `project_context::put_rules` | operator only | Replaces the project's rules. `revision` must be the current one. |
| PUT | `/v1/projects/{id}/members/{user}` | `projects::put_member` | operator only | Operator only. Adds a member or changes their role. |
| DELETE | `/v1/projects/{id}/members/{user}` | `projects::delete_member` | operator only | Operator only. Removes a member. |
| POST | `/v1/projects/{id}/notes` | `project_context::add_note` | also user token, scope `approve` | A person writes a note into the project's memory. Owner, approver or operator. |
| DELETE | `/v1/projects/{id}/notes/{note}` | `project_context::delete_note` | also user token, scope `approve` | Deletes an approved note. Owner, approver or operator. |
| POST | `/v1/projects/{id}/proposals/{proposal}/approve` | `project_context::approve_proposal` | also user token, scope `approve` | Approves what a session proposed. Owner, approver or operator; 409 if the proposer has since lost access. |
| POST | `/v1/projects/{id}/proposals/{proposal}/reject` | `project_context::reject_proposal` | also user token, scope `approve` | Rejects a proposal and removes its text. Owner, approver or operator. |
| GET | `/v1/projects/{id}/runs` | `project_runs::list_runs` | also user token, scope `read` | A project's sessions with their conversations, newest first. A user token sees its own, in its own projects. |
| POST | `/v1/projects/{id}/runs/import` | `project_runs::import_runs` | operator only | Operator only. Adds ended runs of the project's agents that belong to no project; `dry_run` changes nothing. |
| GET | `/v1/projects/{id}/team-runs` | `team_runs::list_runs` | operator only | A project's team runs, newest first. Operator only. |
| POST | `/v1/projects/{id}/team-runs` | `team_runs::create_run` | operator only | Starts a team run: a goal and up to 8 steps, each a session of one of the project's agents, in order. Operator only. |
| GET | `/v1/projects/{id}/team-runs/{run}` | `team_runs::get_run` | operator only | A team run: its steps, the exact input waiting at a gate (`gate`) and the pending approvals of its sessions. Operator only. |
| POST | `/v1/projects/{id}/team-runs/{run}/approve` | `team_runs::approve_gate` | operator only | Lets the step waiting at a gate start. `input_sha256` must be that of `gate.input`. Operator only. |
| POST | `/v1/projects/{id}/team-runs/{run}/cancel` | `team_runs::cancel_run` | operator only | Cancels a team run and the session of its current step. Operator only. |
| POST | `/v1/projects/{id}/team-runs/{run}/reject` | `team_runs::reject_gate` | operator only | Ends a team run at the step waiting at a gate. Operator only. |
| GET | `/v1/projects/{id}/team-runs/{run}/timeline` | `team_runs::timeline` | operator only | The journal entries of a team run and of its sessions, delegated ones included, with the chain verdict. Operator only. |

### receipts

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/receipts` | `receipts::list_receipts` | also user token, scope `read` |  |

### recordings

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| POST | `/v1/recordings/verify` | `verify_recording` | operator only |  |

### redteam-runs

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/redteam-runs` | `redteam::list_redteam` | operator only |  |
| GET | `/v1/redteam-runs/{id}` | `redteam::get_redteam` | operator only |  |

### redteam-schedule

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/redteam-schedule` | `redteam::list_schedule` | operator only |  |

### schedules

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/schedules` | `schedules::list_schedules` | operator only | Lists schedules. |
| POST | `/v1/schedules` | `schedules::create_schedule` | operator only | Creates a cron schedule that starts sessions of an agent. Answers 404 for an unknown agent and 400 for a bad cron expression. |
| DELETE | `/v1/schedules/{id}` | `schedules::delete_schedule` | operator only | Deletes a schedule, or answers 404. |

### sessions

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/sessions` | `list_sessions` | also user token, scope `read` | Lists sessions. A user token sees only its own; the operator can filter with `?user_id=`. |
| POST | `/v1/sessions` | `create_session_route` | also user token, scope `run` | Starts a session. A user token can only start a session for itself. |
| POST | `/v1/sessions/verified` | `create_verified_session` | also user token, scope `run` | Starts a session from `{expected_digest_sha256, request}`, where `request` is the normal create request and the digest is 64 lowercase hex characters. A separate route so an older runtime cannot silently ignore the digest. |
| GET | `/v1/sessions/{id}` | `get_session` | also user token, scope `read` (own only) | Returns one session, or 404. |
| DELETE | `/v1/sessions/{id}` | `delete_session` | also user token, scope `run` (own only) |  |
| POST | `/v1/sessions/{id}/agent-pause` | `browser::agent_pause` | also user token, scope `run` (own only) |  |
| POST | `/v1/sessions/{id}/agent-resume` | `browser::agent_resume` | also user token, scope `run` (own only) |  |
| GET | `/v1/sessions/{id}/browser/checkout` | `browser::browse_checkout` | also user token, scope `read` (own only) |  |
| GET | `/v1/sessions/{id}/browser/doctor` | `browser::browser_doctor` | also user token, scope `read` (own only) |  |
| POST | `/v1/sessions/{id}/browser/fill-secret` | `browser::browser_fill_secret` | also user token, scope `run` (own only) |  |
| GET | `/v1/sessions/{id}/browser/profile` | `browser::profile_inspect` | also user token, scope `read` (own only) |  |
| GET | `/v1/sessions/{id}/browser/screencast` | `browser::browser_screencast` | also user token, scope `read` (own only) |  |
| GET | `/v1/sessions/{id}/browser/screenshot` | `browser::browser_screenshot` | also user token, scope `read` (own only) |  |
| GET | `/v1/sessions/{id}/browser/script` | `browser::browse_script` | also user token, scope `read` (own only) |  |
| POST | `/v1/sessions/{id}/browser/tool` | `browser::browser_tool` | also user token, scope `run` (own only) |  |
| GET | `/v1/sessions/{id}/browser/view` | `browser::browser_view` | also user token, scope `read` (own only) |  |
| GET | `/v1/sessions/{id}/browser/{*path}` | `browser::devtools` | also user token, scope `read` (own only) |  |
| POST | `/v1/sessions/{id}/cancel` | `cancel_session` | also user token, scope `run` (own only) | Cancels a session that has not ended. Answers 409 when it is already terminal. |
| GET | `/v1/sessions/{id}/changesets` | `git_publish::list_publishable` | operator only | Operator only. The session's approved and applied changesets, their Git publications, and the name, base branch and repository of each remote its agent may publish to. |
| POST | `/v1/sessions/{id}/changesets/{cs}/publish` | `git_publish::publish_changeset` | operator only | Operator only. Prepares a publication of an applied changeset to a configured Git remote and opens a `git-publish` approval showing the diff. Nothing is written to the remote until that approval is approved. |
| POST | `/v1/sessions/{id}/changesets/{cs}/restore` | `restore_changeset` | operator only |  |
| GET | `/v1/sessions/{id}/cockpit` | `session_cockpit` | also user token, scope `read` (own only) |  |
| POST | `/v1/sessions/{id}/delegate` | `delegate_session` | also user token, scope `run` (own only) |  |
| POST | `/v1/sessions/{id}/ephemeral` | `ephemeral::spawn` | operator only |  |
| GET | `/v1/sessions/{id}/events` | `stream_events` | also user token, scope `read` (own only) | Server-sent event stream of the session's events, starting after `?after=`, until the session ends. |
| GET | `/v1/sessions/{id}/feedback` | `feedback::get_feedback` | also user token, scope `read` (own only) |  |
| POST | `/v1/sessions/{id}/feedback` | `feedback::post_feedback` | also user token, scope `run` (own only) |  |
| POST | `/v1/sessions/{id}/fork` | `fork_session` | operator only |  |
| GET | `/v1/sessions/{id}/grants` | `list_session_grants` | also user token, scope `read` (own only) |  |
| POST | `/v1/sessions/{id}/grants` | `create_session_grant` | also user token, scope `run` (own only) |  |
| DELETE | `/v1/sessions/{id}/grants` | `revoke_session_grants` | also user token, scope `run` (own only) |  |
| DELETE | `/v1/sessions/{id}/grants/{grant_id}` | `revoke_session_grant` | also user token, scope `run` (own only) |  |
| POST | `/v1/sessions/{id}/hibernate` | `hibernate_session` | also user token, scope `run` (own only) |  |
| POST | `/v1/sessions/{id}/host-recover` | `host_recover_session` | operator only |  |
| POST | `/v1/sessions/{id}/purge` | `purge_session` | operator only |  |
| GET | `/v1/sessions/{id}/recording` | `session_recording` | also user token, scope `read` (own only) |  |
| GET | `/v1/sessions/{id}/report` | `session_report` | also user token, scope `read` (own only) |  |
| POST | `/v1/sessions/{id}/resume` | `resume_session` | also user token, scope `run` (own only) |  |
| POST | `/v1/sessions/{id}/save-as-eval` | `feedback::save_as_eval` | operator only |  |
| POST | `/v1/sessions/{id}/speculate` | `speculate_session` | also user token, scope `run` (own only) |  |
| POST | `/v1/sessions/{id}/steer` | `steer_session` | also user token, scope `run` (own only) | Sends a message to a running session through the guest's steer endpoint. Answers 202, or 409 when the session is not running. |
| GET | `/v1/sessions/{id}/terminal` | `terminal::session_terminal` | also user token, scope `read` (own only) |  |
| POST | `/v1/sessions/{id}/untaint` | `untaint_session` | also user token, scope `run` (own only) |  |

### shadow-runs

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/shadow-runs` | `shadow::list_shadow` | operator only |  |
| GET | `/v1/shadow-runs/{id}` | `shadow::get_shadow` | operator only |  |

### skill-libraries

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/skill-libraries` | `skill_library::list_libraries` | operator only |  |
| POST | `/v1/skill-libraries/import` | `skill_library::import_library` | operator only |  |

### skill-sets

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/skill-sets` | `skill_library::list_sets` | operator only |  |
| GET | `/v1/skill-sets/{name}` | `skill_library::get_set` | operator only |  |
| PUT | `/v1/skill-sets/{name}` | `skill_library::put_set` | operator only |  |
| DELETE | `/v1/skill-sets/{name}` | `skill_library::delete_set` | operator only |  |
| GET | `/v1/skill-sets/{name}/drift` | `skill_library::drift` | operator only |  |

### skills

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/skills` | `list_skills` | operator only |  |
| POST | `/v1/skills` | `skill_gate::publish_skill` | operator only | Publishes a skill version. 201 when it is current; 202 with `gate` when golden sets of agents that use the skill are scoring it first. |
| GET | `/v1/skills/{name}` | `get_skill` | operator only |  |
| DELETE | `/v1/skills/{name}` | `delete_skill` | operator only |  |
| GET | `/v1/skills/{name}/gate` | `skill_gate::get_gates` | operator only | The current version and the golden-set state and scores of each gated version, newest first. |
| POST | `/v1/skills/{name}/versions/{version}/promote` | `skill_gate::promote_skill` | operator only | Makes a stored skill version current whatever its golden sets said. Signature verification still applies; audited. |

### suggestions

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/suggestions` | `suggestions::list` | also user token, scope `read` |  |
| PUT | `/v1/suggestions/settings` | `suggestions::put_settings` | also user token, scope `run` |  |
| POST | `/v1/suggestions/{id}/accept` | `suggestions::accept` | also user token, scope `run` |  |
| POST | `/v1/suggestions/{id}/dismiss` | `suggestions::dismiss` | also user token, scope `run` |  |

### systems

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| POST | `/v1/systems/deploy` | `systems::deploy_system` | operator only |  |

### templates

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| POST | `/v1/templates/deploy` | `templates::deploy_template` | operator only |  |

### threads

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/threads` | `threads::list_threads` | also user token, scope `read` |  |
| POST | `/v1/threads` | `threads::create_thread` | also user token, scope `run` |  |
| GET | `/v1/threads/{id}` | `threads::get_thread` | also user token, scope `read` (own only) |  |
| DELETE | `/v1/threads/{id}` | `threads::delete_thread` | also user token, scope `run` (own only) |  |
| GET | `/v1/threads/{id}/messages` | `threads::thread_messages` | also user token, scope `read` (own only) |  |

### triggers

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/triggers` | `triggers::list_triggers` | operator only |  |
| POST | `/v1/triggers` | `triggers::create_trigger` | operator only |  |
| DELETE | `/v1/triggers/{id}` | `triggers::delete_trigger` | operator only |  |

### usage

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/usage` | `usage_route` | also user token, scope `read` | Returns what one user has used (`?user_id=&since=`). A user token always reads its own. |

### user-tokens

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| POST | `/v1/user-tokens` | `mint_user_token` | operator only | Mints a user token for one user id. Scopes default to read, run and approve; `ttl_seconds` sets the lifetime. |

### users

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/users/{id}/changeset-policies` | `list_changeset_policies` | also user token, scope `read` (own only) |  |
| GET | `/v1/users/{id}/changeset-policies/{agent}` | `get_changeset_policy` | operator only |  |
| PUT | `/v1/users/{id}/changeset-policies/{agent}` | `put_changeset_policy` | operator only |  |
| DELETE | `/v1/users/{id}/changeset-policies/{agent}` | `delete_changeset_policy` | operator only |  |
| GET | `/v1/users/{id}/devices` | `list_devices` | also user token, scope `read` (own only) |  |
| POST | `/v1/users/{id}/devices` | `enroll_device` | operator only |  |
| DELETE | `/v1/users/{id}/devices/{device}` | `remove_device` | operator only |  |
| POST | `/v1/users/{id}/revoke-tokens` | `revoke_user_tokens` | operator only | Revokes every token issued to the user up to now. Tokens minted after a second from now work again. |

### vault

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/vault/status` | `vault_status` | operator only |  |
| POST | `/v1/vault/unwrap` | `unlock_vault` | operator only |  |
| POST | `/v1/vault/unwrap-tokens` | `mint_unwrap_token` | operator only |  |
| POST | `/v1/vault/user-held/challenge` | `user_held_challenge` | operator only |  |
| POST | `/v1/vault/user-held/complete` | `user_held_complete` | operator only |  |

### webhooks

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/webhooks` | `schedules::list_webhooks` | operator only | Lists inbound webhooks. |
| POST | `/v1/webhooks` | `schedules::create_webhook` | operator only | Creates an inbound webhook for an agent. The response carries the signing secret once. |
| DELETE | `/v1/webhooks/{id}` | `schedules::delete_webhook` | operator only |  |

### whoami

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/whoami` | `whoami` | also user token, scope `read` | Says who the caller is: `{"role": "operator"}` or `{"role": "user", "user_id": ..., "scopes": [...]}`. |

### workstations

| Method | Path | Handler | Callers | Description |
|---|---|---|---|---|
| GET | `/v1/workstations` | `workstations::list_workstations` | operator only |  |
| GET | `/v1/workstations/{agent}/{user_id}` | `workstations::get_workstation` | operator only |  |
| PUT | `/v1/workstations/{agent}/{user_id}` | `workstations::put_workstation` | operator only |  |
| DELETE | `/v1/workstations/{agent}/{user_id}` | `workstations::delete_workstation` | operator only |  |

### Routes without a bearer token

| Method | Path | Handler | Auth | Description |
|---|---|---|---|---|
| GET | `/.well-known/jwks.json` | `identity::jwks` | none (public keys) |  |
| GET | `/.well-known/openid-configuration` | `identity::openid_configuration` | none (public discovery document) |  |
| GET | `/healthz` | `(inline closure)` | none (liveness probe) | Liveness probe. Answers `{"ok": true}`. |
| GET | `/keep/browser` | `browser::browser_page` | none for the HTML page; its API calls need the token |  |
| GET | `/keep/cockpit` | `cockpit_page` | none for the HTML page; its API calls need the token |  |
| GET | `/merion/browser` | `browser::browser_page` | none for the HTML page; its API calls need the token |  |
| GET | `/merion/cockpit` | `cockpit_page` | none for the HTML page; its API calls need the token |  |
| POST | `/v1/chatops/slack/interact` | `chatops::slack_interact` | signed: Slack request signature |  |
| POST | `/v1/chatops/telegram/webhook` | `chatops::telegram_webhook` | Telegram secret token |  |
| GET | `/v1/chatops/whatsapp/webhook` | `chatops::whatsapp_verify` | WhatsApp verify token (one-time handshake) |  |
| POST | `/v1/chatops/whatsapp/webhook` | `chatops::whatsapp_webhook` | signed: Meta HMAC of the body |  |
| POST | `/v1/hooks/{id}` | `schedules::webhook_ingress` | signed: HMAC of the body is the credential | Signed ingress for a webhook. The HMAC is the credential; the body is the session input, merged with the webhook's static input under `webhook`. |
| POST | `/v1/triggers/{id}/hook` | `triggers::trigger_hook` | signed: `x-zyvor-signature` header with the trigger's secret |  |

## Broker routes (called by the agent's sandbox)

These routes are on the egress broker port (`ZYVOR_AGENT_EGRESS_LISTEN`, default `0.0.0.0:18082`), which is the only port the sandbox can reach. They are not for end users or operators. Each call carries the session's egress capability, not the operator token, and the operator routes above are not served on this port.

| Method | Path | Handler | Description |
|---|---|---|---|
| POST | `/v1/a2a-remote/{remote}` | `a2a_client::call` | Calls a registered remote A2A agent: `{"message": "<text>"}` sends a task, `{"task_id": "<id>"}` reads one back. The call goes through the egress broker, so its controls apply. |
| POST | `/v1/egress` | `proxy` | Brokers one outbound HTTP request for a session. The caller proves it owns the session with the `x-zyvor-egress-capability` header; the agent's host rules and approval mode apply. |
| POST | `/v1/git/review` | `git_review::propose` | Proposes review comments on a pull request of a remote with `review_comments`. Opens a `git-review` approval; nothing is posted until the operator approves it. |
| POST | `/v1/mcp/{server}` | `mcp_gateway::relay` | Relays a call to a registered tool server (see `/v1/mcp/servers`). The session authenticates with its egress capability. |
| GET | `/v1/project/notes/{key}` | `project_context::lookup` | A running session reads one approved note of its own project by key, with its session id and capability. |
| POST | `/v1/tool-gate` | `tool_gate::gate` | Used by the tool hooks of a Claude Code session (`tool_hooks`): records a tool call and answers allow or deny, holding it for a person when a rule asks. The content is the guest's own report. |

## Console gateway

The console daemon (`sentrad`) forwards a fixed set of runtime routes at `/api/agent/<rest>` (also under `/api/v1/agent/<rest>`). Only the routes below are forwarded; anything else answers 404. The table is parsed from `classify` in `backend/sentrad/src/api/agent_gateway.rs`. The gateway calls the runtime with the operator token, so the access level is checked in the gateway, against the console user's role: `Read` is any signed-in user, `Write` needs a role that can write, `Admin` needs the admin role. Sessions and approvals are served by a separate module (`agent_runtime.rs`) and are not in this table.

| Method | Gateway path | Upstream runtime path | Access | Scoping |
|---|---|---|---|---|
| GET | `/api/agent/a2a-remotes` | `/v1/a2a-remotes` | Admin |  |
| GET | `/api/agent/a2a-remotes/{name}` | `/v1/a2a-remotes/{name}` | Admin |  |
| PUT | `/api/agent/a2a-remotes/{name}` | `/v1/a2a-remotes/{name}` | Admin |  |
| DELETE | `/api/agent/a2a-remotes/{name}` | `/v1/a2a-remotes/{name}` | Admin |  |
| POST | `/api/agent/a2a/{name}` | `/v1/a2a/{name}` | Admin |  |
| DELETE | `/api/agent/agents/{name}` | `/v1/agents/{name}` | Admin |  |
| GET | `/api/agent/agents/{name}/.well-known/agent-card.json` | `/v1/agents/{name}/.well-known/agent-card.json` | Read |  |
| GET | `/api/agent/agents/{name}/canary` | `/v1/agents/{name}/canary` | Read |  |
| POST | `/api/agent/agents/{name}/canary` | `/v1/agents/{name}/canary` | Admin |  |
| DELETE | `/api/agent/agents/{name}/canary` | `/v1/agents/{name}/canary` | Admin |  |
| GET | `/api/agent/agents/{name}/identity-key` | `/v1/agents/{name}/identity-key` | Read |  |
| POST | `/api/agent/agents/{name}/identity-token` | `/v1/agents/{name}/identity-token` | Admin |  |
| POST | `/api/agent/agents/{name}/pause` | `/v1/agents/{name}/pause` | Admin |  |
| DELETE | `/api/agent/agents/{name}/pause` | `/v1/agents/{name}/pause` | Admin |  |
| POST | `/api/agent/agents/{name}/promote` | `/v1/agents/{name}/promote` | Admin |  |
| POST | `/api/agent/agents/{name}/redteam` | `/v1/agents/{name}/redteam` | Admin |  |
| PUT | `/api/agent/agents/{name}/redteam-schedule` | `/v1/agents/{name}/redteam-schedule` | Admin |  |
| GET | `/api/agent/agents/{name}/release` | `/v1/agents/{name}/release` | Admin |  |
| POST | `/api/agent/agents/{name}/shadow` | `/v1/agents/{name}/shadow` | Admin |  |
| GET | `/api/agent/agents/{name}/versions` | `/v1/agents/{name}/versions` | Read |  |
| GET | `/api/agent/agents/{name}/versions/{version}/bom` | `/v1/agents/{name}/versions/{version}/bom` | Admin |  |
| GET | `/api/agent/agents/{name}/warm-pool` | `/v1/agents/{name}/warm-pool` | Admin |  |
| GET | `/api/agent/alert-rules` | `/v1/alert-rules` | Admin |  |
| PUT | `/api/agent/alert-rules` | `/v1/alert-rules` | Admin |  |
| GET | `/api/agent/alerts` | `/v1/alerts` | Admin |  |
| GET | `/api/agent/controls` | `/v1/controls` | Admin |  |
| GET | `/api/agent/data-policy` | `/v1/data-policy` | Admin |  |
| GET | `/api/agent/eval-runs` | `/v1/eval-runs` | Admin |  |
| GET | `/api/agent/evals` | `/v1/evals` | Admin |  |
| POST | `/api/agent/evals` | `/v1/evals` | Admin |  |
| PATCH | `/api/agent/evals/{id}` | `/v1/evals/{id}` | Admin |  |
| DELETE | `/api/agent/evals/{id}` | `/v1/evals/{id}` | Admin |  |
| GET | `/api/agent/evals/{id}/revisions` | `/v1/evals/{id}/revisions` | Admin |  |
| POST | `/api/agent/evals/{id}/run` | `/v1/evals/{id}/run` | Admin |  |
| GET | `/api/agent/evidence` | `/v1/evidence` | Admin |  |
| GET | `/api/agent/feedback` | `/v1/feedback` | Admin |  |
| GET | `/api/agent/goals` | `/v1/goals` | Read | per user; list filtered (GoalAgents) |
| POST | `/api/agent/goals` | `/v1/goals` | Write | per user; agent scoped to tenant |
| GET | `/api/agent/goals/{id}` | `/v1/goals/{id}` | Read | per user; goal ownership checked |
| PATCH | `/api/agent/goals/{id}` | `/v1/goals/{id}` | Write | per user; goal ownership checked |
| POST | `/api/agent/goals/{id}/advance` | `/v1/goals/{id}/advance` | Write | per user; goal ownership checked |
| POST | `/api/agent/goals/{id}/plan` | `/v1/goals/{id}/plan` | Write | per user; goal ownership checked |
| POST | `/api/agent/goals/{id}/plan/accept` | `/v1/goals/{id}/plan/accept` | Write | per user; goal ownership checked |
| POST | `/api/agent/goals/{id}/plan/reject` | `/v1/goals/{id}/plan/reject` | Write | per user; goal ownership checked |
| GET | `/api/agent/halt` | `/v1/halt` | Read |  |
| POST | `/api/agent/halt` | `/v1/halt` | Admin |  |
| DELETE | `/api/agent/halt` | `/v1/halt` | Admin |  |
| GET | `/api/agent/judge` | `/v1/judge` | Admin |  |
| POST | `/api/agent/judge/test` | `/v1/judge/test` | Admin |  |
| GET | `/api/agent/knowledge/graph` | `/v1/knowledge/graph` | Read | per user |
| GET | `/api/agent/knowledge/note` | `/v1/knowledge/note` | Read | per user |
| PUT | `/api/agent/knowledge/note` | `/v1/knowledge/note` | Write | per user |
| DELETE | `/api/agent/knowledge/note` | `/v1/knowledge/note` | Write | per user |
| GET | `/api/agent/knowledge/notes` | `/v1/knowledge/notes` | Read | per user |
| GET | `/api/agent/knowledge/search` | `/v1/knowledge/search` | Read | per user |
| GET | `/api/agent/memory` | `/v1/memory` | Read | per user |
| POST | `/api/agent/memory` | `/v1/memory` | Write | per user |
| DELETE | `/api/agent/memory` | `/v1/memory` | Write | per user |
| GET | `/api/agent/memory/history` | `/v1/memory/history` | Read | per user |
| DELETE | `/api/agent/memory/history` | `/v1/memory/history` | Write | per user |
| POST | `/api/agent/memory/history/{seq}/undo` | `/v1/memory/history/{seq}/undo` | Write | per user |
| PUT | `/api/agent/memory/settings` | `/v1/memory/settings` | Write | per user |
| PATCH | `/api/agent/memory/{id}` | `/v1/memory/{id}` | Write | per user |
| DELETE | `/api/agent/memory/{id}` | `/v1/memory/{id}` | Write | per user |
| POST | `/api/agent/memory/{id}/accept` | `/v1/memory/{id}/accept` | Write | per user |
| POST | `/api/agent/memory/{id}/reject` | `/v1/memory/{id}/reject` | Write | per user |
| GET | `/api/agent/model-budgets` | `/v1/model-budgets` | Admin |  |
| GET | `/api/agent/model-grants` | `/v1/model-grants` | Admin |  |
| DELETE | `/api/agent/model-grants/{key}` | `/v1/model-grants/{key}` | Admin |  |
| GET | `/api/agent/model-usage` | `/v1/model-usage` | Admin |  |
| GET | `/api/agent/my/projects` | `/v1/project-memberships` | Read | called as the user, not the operator |
| GET | `/api/agent/my/projects/{id}/context` | `/v1/projects/{id}/context` | Read | called as the user, not the operator |
| POST | `/api/agent/my/projects/{id}/notes` | `/v1/projects/{id}/notes` | Write | called as the user, not the operator |
| DELETE | `/api/agent/my/projects/{id}/notes/{note}` | `/v1/projects/{id}/notes/{note}` | Write | called as the user, not the operator |
| POST | `/api/agent/my/projects/{id}/proposals/{proposal}/approve` | `/v1/projects/{id}/proposals/{proposal}/approve` | Write | called as the user, not the operator |
| POST | `/api/agent/my/projects/{id}/proposals/{proposal}/reject` | `/v1/projects/{id}/proposals/{proposal}/reject` | Write | called as the user, not the operator |
| GET | `/api/agent/my/projects/{id}/runs` | `/v1/projects/{id}/runs` | Read | called as the user, not the operator |
| GET | `/api/agent/org` | `/v1/org` | Read |  |
| GET | `/api/agent/projects` | `/v1/projects` | Read |  |
| POST | `/api/agent/projects` | `/v1/projects` | Admin |  |
| GET | `/api/agent/projects/{id}` | `/v1/projects/{id}` | Read |  |
| PUT | `/api/agent/projects/{id}` | `/v1/projects/{id}` | Admin |  |
| DELETE | `/api/agent/projects/{id}` | `/v1/projects/{id}` | Admin |  |
| GET | `/api/agent/projects/{id}/context` | `/v1/projects/{id}/context` | Admin |  |
| PUT | `/api/agent/projects/{id}/context` | `/v1/projects/{id}/context` | Admin |  |
| POST | `/api/agent/projects/{id}/notes` | `/v1/projects/{id}/notes` | Admin |  |
| DELETE | `/api/agent/projects/{id}/notes/{note}` | `/v1/projects/{id}/notes/{note}` | Admin |  |
| POST | `/api/agent/projects/{id}/proposals/{proposal}/approve` | `/v1/projects/{id}/proposals/{proposal}/approve` | Admin |  |
| POST | `/api/agent/projects/{id}/proposals/{proposal}/reject` | `/v1/projects/{id}/proposals/{proposal}/reject` | Admin |  |
| GET | `/api/agent/projects/{id}/runs` | `/v1/projects/{id}/runs` | Admin |  |
| GET | `/api/agent/redteam-runs` | `/v1/redteam-runs` | Admin |  |
| GET | `/api/agent/redteam-runs/{id}` | `/v1/redteam-runs/{id}` | Admin |  |
| GET | `/api/agent/redteam-schedule` | `/v1/redteam-schedule` | Admin |  |
| GET | `/api/agent/schedules` | `/v1/schedules` | Read | list filtered (ScheduleUsers) |
| POST | `/api/agent/schedules` | `/v1/schedules` | Admin |  |
| DELETE | `/api/agent/schedules/{id}` | `/v1/schedules/{id}` | Admin |  |
| GET | `/api/agent/shadow-runs` | `/v1/shadow-runs` | Admin |  |
| GET | `/api/agent/shadow-runs/{id}` | `/v1/shadow-runs/{id}` | Admin |  |
| GET | `/api/agent/skill-libraries` | `/v1/skill-libraries` | Read |  |
| POST | `/api/agent/skill-libraries/import` | `/v1/skill-libraries/import` | Admin |  |
| GET | `/api/agent/skill-sets` | `/v1/skill-sets` | Read |  |
| GET | `/api/agent/skill-sets/{name}` | `/v1/skill-sets/{name}` | Read |  |
| PUT | `/api/agent/skill-sets/{name}` | `/v1/skill-sets/{name}` | Admin |  |
| DELETE | `/api/agent/skill-sets/{name}` | `/v1/skill-sets/{name}` | Admin |  |
| GET | `/api/agent/skill-sets/{name}/drift` | `/v1/skill-sets/{name}/drift` | Read |  |
| POST | `/api/agent/systems/deploy` | `/v1/systems/deploy` | Admin |  |
| POST | `/api/agent/templates/deploy` | `/v1/templates/deploy` | Admin |  |
| GET | `/api/agent/threads` | `/v1/threads` | Read | per user |
| POST | `/api/agent/threads` | `/v1/threads` | Write | per user; agent scoped to tenant |
| GET | `/api/agent/threads/{id}` | `/v1/threads/{id}` | Read | per user; thread ownership checked |
| DELETE | `/api/agent/threads/{id}` | `/v1/threads/{id}` | Write | per user; thread ownership checked |
| GET | `/api/agent/threads/{id}/messages` | `/v1/threads/{id}/messages` | Read | per user; thread ownership checked |
| GET | `/api/agent/tool-servers` | `/v1/mcp/servers` | Admin |  |
| GET | `/api/agent/tool-servers/{name}` | `/v1/mcp/servers/{name}` | Admin |  |
| PUT | `/api/agent/tool-servers/{name}` | `/v1/mcp/servers/{name}` | Admin |  |
| DELETE | `/api/agent/tool-servers/{name}` | `/v1/mcp/servers/{name}` | Admin |  |
| GET | `/api/agent/tool-servers/{name}/dry-run` | `/v1/mcp/servers/{name}/dry-run` | Admin |  |
| GET | `/api/agent/tool-servers/{name}/pins` | `/v1/mcp/servers/{name}/pins` | Admin |  |
| POST | `/api/agent/tool-servers/{name}/pins/{tool}/approve` | `/v1/mcp/servers/{name}/pins/{tool}/approve` | Admin |  |
| GET | `/api/agent/usage` | `/v1/usage` | Read | per user |
| GET | `/api/agent/webhooks` | `/v1/webhooks` | Admin |  |
| POST | `/api/agent/webhooks` | `/v1/webhooks` | Admin |  |
| DELETE | `/api/agent/webhooks/{id}` | `/v1/webhooks/{id}` | Admin |  |

// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Gateway for the agent-runtime APIs the console uses beyond sessions: goals, threads, memory,
//! schedules, tool (MCP) servers and usage.
//!
//! sentrad reaches the runtime with its operator token, and the runtime trusts an operator to name any
//! user. So this module is where the per-user rules live:
//! - only the routes listed in [`classify`] are forwarded, each with the lowest role that may call it;
//! - a non-admin's `user_id` is always their own (query and body), whatever the client sent;
//! - a non-admin's agent names are scoped to their tenant, as for sessions;
//! - id-based goal and thread routes check the owner first, because the runtime does not for an operator;
//! - fleet-wide data (model usage, grants, tool servers) is admin only;
//! - `my/projects/...` is called with a short-lived runtime token for the caller instead of the operator token, so the
//!   runtime itself checks project membership and roles.

use axum::{
    extract::{Path, Query, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use security::{Claims, RequireRead, Role};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

use super::agent_runtime::{
    agent_visible, json_response, proxy, proxy_as, proxy_json, scope_agent_name, session_user_id,
    valid_skill_name,
};
use crate::server::AppState;

/// Lowest role that may call a route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    Read,
    Write,
    Admin,
}

/// Whose record an id-based route touches, so ownership is checked before forwarding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Owned {
    No,
    Goal,
    Thread,
}

/// What to drop from a list response for a non-admin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Filter {
    None,
    /// Goals of agents outside the caller's tenant.
    GoalAgents,
    /// Schedules that belong to someone else.
    ScheduleUsers,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Rule {
    pub upstream: String,
    pub access: Access,
    /// The record is a person's own: stamp `user_id`.
    pub per_user: bool,
    pub owned: Owned,
    pub filter: Filter,
    /// The body names an agent that must be scoped to the caller's tenant.
    pub scope_agent: bool,
    /// Call the runtime as the caller, not as the operator.
    pub as_person: bool,
}

fn is_uuid(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok()
}

fn is_grant_key(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn rule(upstream: String, access: Access) -> Rule {
    Rule {
        upstream,
        access,
        per_user: false,
        owned: Owned::No,
        filter: Filter::None,
        scope_agent: false,
        as_person: false,
    }
}

/// A route the runtime is to decide on for the person calling, under `/v1/`.
fn personal(upstream: String, access: Access) -> Rule {
    Rule {
        as_person: true,
        ..rule(upstream, access)
    }
}

/// The runtime user id a project's member list would name this caller by. `None` if the account name does not carry over
/// to a runtime user id as it is (an account id in UUID form is the exception: it is always shortened the same way).
pub(crate) fn member_id(claims: &Claims) -> Option<String> {
    // The claims used when authentication is off name nobody.
    if claims.jti.is_empty() && claims.sub == "anonymous" {
        return None;
    }
    let uid = session_user_id(claims);
    (claims.sub == uid || uuid::Uuid::parse_str(&claims.sub).is_ok()).then_some(uid)
}

/// Map a console request (`GET goals/{id}`) to the runtime route it may reach, or `None`.
/// An agent name as the runtime accepts it: ASCII letters, digits, `.`, `_` and `-`, at most 80.
/// A deployed version id: the lowercase hex prefix of its digest.
fn is_version_id(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 64
        && version
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_agent_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 80
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub(crate) fn classify(method: &Method, rest: &str) -> Option<Rule> {
    let segs: Vec<&str> = rest.split('/').collect();
    if segs.iter().any(|s| s.is_empty()) {
        return None;
    }
    let m = method.as_str();
    match (segs.as_slice(), m) {
        // Goals
        (["goals"], "GET") => Some(Rule {
            per_user: true,
            filter: Filter::GoalAgents,
            ..rule("/v1/goals".into(), Access::Read)
        }),
        (["goals"], "POST") => Some(Rule {
            per_user: true,
            scope_agent: true,
            ..rule("/v1/goals".into(), Access::Write)
        }),
        (["goals", id], "GET") if is_uuid(id) => Some(Rule {
            per_user: true,
            owned: Owned::Goal,
            ..rule(format!("/v1/goals/{id}"), Access::Read)
        }),
        (["goals", id], "PATCH") if is_uuid(id) => Some(Rule {
            per_user: true,
            owned: Owned::Goal,
            ..rule(format!("/v1/goals/{id}"), Access::Write)
        }),
        (["goals", id, "advance"], "POST") if is_uuid(id) => Some(Rule {
            per_user: true,
            owned: Owned::Goal,
            ..rule(format!("/v1/goals/{id}/advance"), Access::Write)
        }),
        (["goals", id, "plan"], "POST") if is_uuid(id) => Some(Rule {
            per_user: true,
            owned: Owned::Goal,
            ..rule(format!("/v1/goals/{id}/plan"), Access::Write)
        }),
        (["goals", id, "plan", verb @ ("accept" | "reject")], "POST") if is_uuid(id) => {
            Some(Rule {
                per_user: true,
                owned: Owned::Goal,
                ..rule(format!("/v1/goals/{id}/plan/{verb}"), Access::Write)
            })
        }
        // Threads
        (["threads"], "GET") => Some(Rule {
            per_user: true,
            ..rule("/v1/threads".into(), Access::Read)
        }),
        (["threads"], "POST") => Some(Rule {
            per_user: true,
            scope_agent: true,
            ..rule("/v1/threads".into(), Access::Write)
        }),
        (["threads", id], "GET") if is_uuid(id) => Some(Rule {
            per_user: true,
            owned: Owned::Thread,
            ..rule(format!("/v1/threads/{id}"), Access::Read)
        }),
        (["threads", id], "DELETE") if is_uuid(id) => Some(Rule {
            per_user: true,
            owned: Owned::Thread,
            ..rule(format!("/v1/threads/{id}"), Access::Write)
        }),
        (["threads", id, "messages"], "GET") if is_uuid(id) => Some(Rule {
            per_user: true,
            owned: Owned::Thread,
            ..rule(format!("/v1/threads/{id}/messages"), Access::Read)
        }),
        // Memory: the runtime keys it by user, so another person's entry is unreachable once `user_id` is stamped.
        // Linked notes: per user like memory. Read, search and walk the graph, or write and delete a note.
        (["knowledge", leaf @ ("notes" | "graph" | "search")], "GET") => Some(Rule {
            per_user: true,
            ..rule(format!("/v1/knowledge/{leaf}"), Access::Read)
        }),
        (["knowledge", "note"], "GET") => Some(Rule {
            per_user: true,
            ..rule("/v1/knowledge/note".into(), Access::Read)
        }),
        (["knowledge", "note"], "PUT" | "DELETE") => Some(Rule {
            per_user: true,
            ..rule("/v1/knowledge/note".into(), Access::Write)
        }),
        (["memory"], "GET") => Some(Rule {
            per_user: true,
            ..rule("/v1/memory".into(), Access::Read)
        }),
        (["memory"], "POST" | "DELETE") => Some(Rule {
            per_user: true,
            ..rule("/v1/memory".into(), Access::Write)
        }),
        (["memory", "settings"], "PUT") => Some(Rule {
            per_user: true,
            ..rule("/v1/memory/settings".into(), Access::Write)
        }),
        // The history of those changes: read it, undo one, or clear it. All of it is the caller's own.
        (["memory", "history"], "GET") => Some(Rule {
            per_user: true,
            ..rule("/v1/memory/history".into(), Access::Read)
        }),
        (["memory", "history"], "DELETE") => Some(Rule {
            per_user: true,
            ..rule("/v1/memory/history".into(), Access::Write)
        }),
        (["memory", "history", seq, "undo"], "POST") if seq.parse::<u64>().is_ok() => Some(Rule {
            per_user: true,
            ..rule(format!("/v1/memory/history/{seq}/undo"), Access::Write)
        }),
        (["memory", id], "PATCH" | "DELETE") if is_uuid(id) => Some(Rule {
            per_user: true,
            ..rule(format!("/v1/memory/{id}"), Access::Write)
        }),
        (["memory", id, verb @ ("accept" | "reject")], "POST") if is_uuid(id) => Some(Rule {
            per_user: true,
            ..rule(format!("/v1/memory/{id}/{verb}"), Access::Write)
        }),
        // Schedules start agents on a clock, so changing them is an admin action (like triggers).
        (["schedules"], "GET") => Some(Rule {
            filter: Filter::ScheduleUsers,
            ..rule("/v1/schedules".into(), Access::Read)
        }),
        (["schedules"], "POST") => Some(rule("/v1/schedules".into(), Access::Admin)),
        // Projects group agents under one owner and a shared budget; anyone signed in may read them, changing one is an admin action.
        (["projects"], "GET") => Some(rule("/v1/projects".into(), Access::Read)),
        (["projects"], "POST") => Some(rule("/v1/projects".into(), Access::Admin)),
        (["projects", id], "GET") if is_uuid(id) => {
            Some(rule(format!("/v1/projects/{id}"), Access::Read))
        }
        (["projects", id], "PUT" | "DELETE") if is_uuid(id) => {
            Some(rule(format!("/v1/projects/{id}"), Access::Admin))
        }
        // A project's rules and memory. sentrad calls the runtime as the operator, which skips the runtime's own member
        // checks, so every route here is admin only, reads included. A member or approver who is not an admin uses the
        // runtime with their own token.
        (["projects", id, "context"], "GET" | "PUT") if is_uuid(id) => {
            Some(rule(format!("/v1/projects/{id}/context"), Access::Admin))
        }
        (["projects", id, "runs"], "GET") if is_uuid(id) => {
            Some(rule(format!("/v1/projects/{id}/runs"), Access::Admin))
        }
        (["projects", id, "notes"], "POST") if is_uuid(id) => {
            Some(rule(format!("/v1/projects/{id}/notes"), Access::Admin))
        }
        (["projects", id, "notes", note], "DELETE") if is_uuid(id) && is_uuid(note) => Some(rule(
            format!("/v1/projects/{id}/notes/{note}"),
            Access::Admin,
        )),
        (["projects", id, "proposals", proposal, verb @ ("approve" | "reject")], "POST")
            if is_uuid(id) && is_uuid(proposal) =>
        {
            Some(rule(
                format!("/v1/projects/{id}/proposals/{proposal}/{verb}"),
                Access::Admin,
            ))
        }
        (["schedules", id], "DELETE") if is_uuid(id) => {
            Some(rule(format!("/v1/schedules/{id}"), Access::Admin))
        }
        // Inbound webhooks (email triggers are one kind). Listing, creating and deleting are admin only: creating returns
        // the signing secret once. The public ingress `/v1/hooks/{id}` is signature-gated and deliberately not a console route.
        (["webhooks"], "GET" | "POST") => Some(rule("/v1/webhooks".into(), Access::Admin)),
        (["webhooks", id], "DELETE") if is_uuid(id) => {
            Some(rule(format!("/v1/webhooks/{id}"), Access::Admin))
        }
        // Tool servers can carry credentials: admin only, reads included.
        (["tool-servers"], "GET") => Some(rule("/v1/mcp/servers".into(), Access::Admin)),
        (["tool-servers", name], "GET") if valid_skill_name(name) => {
            Some(rule(format!("/v1/mcp/servers/{name}"), Access::Admin))
        }
        (["tool-servers", name, "dry-run"], "GET") if valid_skill_name(name) => Some(rule(
            format!("/v1/mcp/servers/{name}/dry-run"),
            Access::Admin,
        )),
        (["tool-servers", name, "pins"], "GET") if valid_skill_name(name) => {
            Some(rule(format!("/v1/mcp/servers/{name}/pins"), Access::Admin))
        }
        (["tool-servers", name, "pins", tool, "approve"], "POST")
            if valid_skill_name(name) && valid_skill_name(tool) =>
        {
            Some(rule(
                format!("/v1/mcp/servers/{name}/pins/{tool}/approve"),
                Access::Admin,
            ))
        }
        (["tool-servers", name], "PUT" | "DELETE") if valid_skill_name(name) => {
            Some(rule(format!("/v1/mcp/servers/{name}"), Access::Admin))
        }
        // Shadow runs replay past inputs on a stored version: they start real sessions, so admin only.
        (["agents", name, "shadow"], "POST") if is_agent_name(name) => {
            Some(rule(format!("/v1/agents/{name}/shadow"), Access::Admin))
        }
        // A2A: the card describes an agent (read); the JSON-RPC endpoint starts and cancels runs (admin).
        (["agents", name, ".well-known", "agent-card.json"], "GET") if is_agent_name(name) => {
            Some(rule(
                format!("/v1/agents/{name}/.well-known/agent-card.json"),
                Access::Read,
            ))
        }
        (["a2a", name], "POST") if is_agent_name(name) => {
            Some(rule(format!("/v1/a2a/{name}"), Access::Admin))
        }
        // External A2A agents sessions may call (through the egress broker): the registry is admin only,
        // reads included. Calling one is a sandbox-side request on the broker port, never a console route.
        (["a2a-remotes"], "GET") => Some(rule("/v1/a2a-remotes".into(), Access::Admin)),
        (["a2a-remotes", name], "GET" | "PUT" | "DELETE") if valid_skill_name(name) => {
            Some(rule(format!("/v1/a2a-remotes/{name}"), Access::Admin))
        }
        // A token makes the agent speak for itself to others: minting is admin. The public key is for checking.
        (["agents", name, "identity-token"], "POST") if is_agent_name(name) => Some(rule(
            format!("/v1/agents/{name}/identity-token"),
            Access::Admin,
        )),
        (["agents", name, "identity-key"], "GET") if is_agent_name(name) => Some(rule(
            format!("/v1/agents/{name}/identity-key"),
            Access::Read,
        )),
        (["agents", name, "redteam"], "POST") if is_agent_name(name) => {
            Some(rule(format!("/v1/agents/{name}/redteam"), Access::Admin))
        }
        (["agents", name, "redteam-schedule"], "PUT") if is_agent_name(name) => Some(rule(
            format!("/v1/agents/{name}/redteam-schedule"),
            Access::Admin,
        )),
        (["redteam-schedule"], "GET") => Some(rule("/v1/redteam-schedule".into(), Access::Admin)),
        (["redteam-runs"], "GET") => Some(rule("/v1/redteam-runs".into(), Access::Admin)),
        (["redteam-runs", id], "GET") if is_uuid(id) => {
            Some(rule(format!("/v1/redteam-runs/{id}"), Access::Admin))
        }
        (["shadow-runs"], "GET") => Some(rule("/v1/shadow-runs".into(), Access::Admin)),
        (["shadow-runs", id], "GET") if is_uuid(id) => {
            Some(rule(format!("/v1/shadow-runs/{id}"), Access::Admin))
        }
        // The signed evidence pack covers every user's activity: admin only.
        (["evidence"], "GET") => Some(rule("/v1/evidence".into(), Access::Admin)),
        // Controls map: every deployed agent's controls and the risks they map to. Admin only, like the pack it is part of.
        (["controls"], "GET") => Some(rule("/v1/controls".into(), Access::Admin)),
        // Kill switch: stopping or resuming agents is admin only; anyone signed in can read the state.
        (["halt"], "GET") => Some(rule("/v1/halt".into(), Access::Read)),
        (["halt"], "POST" | "DELETE") => Some(rule("/v1/halt".into(), Access::Admin)),
        (["agents", name, "pause"], "POST" | "DELETE") if is_agent_name(name) => {
            Some(rule(format!("/v1/agents/{name}/pause"), Access::Admin))
        }
        // The org view (departments, reporting lines, allowed calls) is read-only and as visible as the agent list.
        (["org"], "GET") => Some(rule("/v1/org".into(), Access::Read)),
        // A system deploys several agents and their schedules at once, so it is as admin-only as one deploy.
        // Skill sets and imported libraries: anyone signed in can read; changing a set or importing runs admin only,
        // because skills can carry scripts that run in agent sandboxes.
        (["skill-sets"], "GET") => Some(rule("/v1/skill-sets".into(), Access::Read)),
        (["skill-sets", name], "GET") if is_agent_name(name) => {
            Some(rule(format!("/v1/skill-sets/{name}"), Access::Read))
        }
        (["skill-sets", name], "PUT" | "DELETE") if is_agent_name(name) => {
            Some(rule(format!("/v1/skill-sets/{name}"), Access::Admin))
        }
        (["skill-sets", name, "drift"], "GET") if is_agent_name(name) => {
            Some(rule(format!("/v1/skill-sets/{name}/drift"), Access::Read))
        }
        (["skill-libraries"], "GET") => Some(rule("/v1/skill-libraries".into(), Access::Read)),
        (["skill-libraries", "import"], "POST") => {
            Some(rule("/v1/skill-libraries/import".into(), Access::Admin))
        }
        // A template from a repository grants whatever its manifest asks for once confirmed: admin only.
        (["templates", "deploy"], "POST") => {
            Some(rule("/v1/templates/deploy".into(), Access::Admin))
        }
        (["systems", "deploy"], "POST") => Some(rule("/v1/systems/deploy".into(), Access::Admin)),
        // Evals start real sessions that spend model budget, so every route is admin only.
        (["evals"], "GET" | "POST") => Some(rule("/v1/evals".into(), Access::Admin)),
        (["evals", id], "DELETE") if is_uuid(id) => {
            Some(rule(format!("/v1/evals/{id}"), Access::Admin))
        }
        (["evals", id], "PATCH") if is_uuid(id) => {
            Some(rule(format!("/v1/evals/{id}"), Access::Admin))
        }
        // Every rating of every run, across users: admin only.
        (["feedback"], "GET") => Some(rule("/v1/feedback".into(), Access::Admin)),
        (["evals", id, "run"], "POST") if is_uuid(id) => {
            Some(rule(format!("/v1/evals/{id}/run"), Access::Admin))
        }
        (["eval-runs"], "GET") => Some(rule("/v1/eval-runs".into(), Access::Admin)),
        // Earlier cases hold the same inputs as evals do.
        (["evals", id, "revisions"], "GET") if is_uuid(id) => {
            Some(rule(format!("/v1/evals/{id}/revisions"), Access::Admin))
        }
        // Pool snapshots include sandbox and session IDs. Keep reconciliation internal.
        (["agents", name, "warm-pool"], "GET") if is_agent_name(name) => {
            Some(rule(format!("/v1/agents/{name}/warm-pool"), Access::Admin))
        }
        // Agent versions: anyone signed in can see them; moving the live pointer (a promote or a
        // rollback) changes what every new session runs, so it is admin only.
        (["agents", name, "versions"], "GET") if is_agent_name(name) => {
            Some(rule(format!("/v1/agents/{name}/versions"), Access::Read))
        }
        // The bill of materials lists an agent version's hosts, credential names and settings: admin only.
        (["agents", name, "versions", version, "bom"], "GET")
            if is_agent_name(name) && is_version_id(version) =>
        {
            Some(rule(
                format!("/v1/agents/{name}/versions/{version}/bom"),
                Access::Admin,
            ))
        }
        // Retiring an agent removes it from every new session; admin only.
        (["agents", name], "DELETE") if is_agent_name(name) => {
            Some(rule(format!("/v1/agents/{name}"), Access::Admin))
        }
        // Alert rules and the alerts fired carry spend and latency figures: admin only, like model usage.
        (["alert-rules"], "GET" | "PUT") => Some(rule("/v1/alert-rules".into(), Access::Admin)),
        (["alerts"], "GET") => Some(rule("/v1/alerts".into(), Access::Admin)),
        // A canary sends a share of new sessions to another version: seeing it is read, changing it is admin.
        (["agents", name, "canary"], "GET") if is_agent_name(name) => {
            Some(rule(format!("/v1/agents/{name}/canary"), Access::Read))
        }
        (["agents", name, "canary"], "POST" | "DELETE") if is_agent_name(name) => {
            Some(rule(format!("/v1/agents/{name}/canary"), Access::Admin))
        }
        // A gated release carries eval scores and failure text, so it is admin only, like evals.
        (["agents", name, "release"], "GET") if is_agent_name(name) => {
            Some(rule(format!("/v1/agents/{name}/release"), Access::Admin))
        }
        (["agents", name, "promote"], "POST") if is_agent_name(name) => {
            Some(rule(format!("/v1/agents/{name}/promote"), Access::Admin))
        }
        // A person's own view of their projects. Membership and roles are the runtime's to check (see [`gateway`]).
        (["my", "projects"], "GET") => {
            Some(personal("/v1/project-memberships".into(), Access::Read))
        }
        (["my", "projects", id, view @ ("context" | "runs")], "GET") if is_uuid(id) => {
            Some(personal(format!("/v1/projects/{id}/{view}"), Access::Read))
        }
        (["my", "projects", id, "notes"], "POST") if is_uuid(id) => {
            Some(personal(format!("/v1/projects/{id}/notes"), Access::Write))
        }
        (["my", "projects", id, "notes", note], "DELETE") if is_uuid(id) && is_uuid(note) => Some(
            personal(format!("/v1/projects/{id}/notes/{note}"), Access::Write),
        ),
        (["my", "projects", id, "proposals", proposal, verb @ ("approve" | "reject")], "POST")
            if is_uuid(id) && is_uuid(proposal) =>
        {
            Some(personal(
                format!("/v1/projects/{id}/proposals/{proposal}/{verb}"),
                Access::Write,
            ))
        }
        // Usage: a person's own counts, or any person's for an admin.
        (["usage"], "GET") => Some(Rule {
            per_user: true,
            ..rule("/v1/usage".into(), Access::Read)
        }),
        // Fleet-wide model spend and the grants behind it.
        (["model-usage"], "GET") => Some(rule("/v1/model-usage".into(), Access::Admin)),
        (["model-budgets"], "GET") => Some(rule("/v1/model-budgets".into(), Access::Admin)),
        // Data-sensitivity rules and the decisions about classified data, across every person's runs.
        (["data-policy"], "GET") => Some(rule("/v1/data-policy".into(), Access::Admin)),
        // Check the eval grader: its set-up, and one fixed sample graded.
        (["judge"], "GET") => Some(rule("/v1/judge".into(), Access::Admin)),
        (["judge", "test"], "POST") => Some(rule("/v1/judge/test".into(), Access::Admin)),
        (["model-grants"], "GET") => Some(rule("/v1/model-grants".into(), Access::Admin)),
        (["model-grants", key], "DELETE") if is_grant_key(key) => {
            Some(rule(format!("/v1/model-grants/{key}"), Access::Admin))
        }
        _ => None,
    }
}

/// Query to send upstream: a non-admin always names themselves; an admin may name someone else.
pub(crate) fn upstream_query(
    claims: &Claims,
    rule: &Rule,
    mut query: HashMap<String, String>,
) -> HashMap<String, String> {
    if rule.per_user {
        if claims.role != Role::Admin || !query.contains_key("user_id") {
            query.insert("user_id".into(), session_user_id(claims));
        }
    } else {
        query.remove("user_id");
    }
    query
}

/// Body to send upstream, with the owner stamped and the agent scoped to the caller's tenant.
pub(crate) fn upstream_body(claims: &Claims, rule: &Rule, body: Option<Value>) -> Option<Value> {
    let mut body = body?;
    if let Some(obj) = body.as_object_mut() {
        if rule.per_user && claims.role != Role::Admin {
            obj.insert("user_id".into(), Value::String(session_user_id(claims)));
        }
        if rule.scope_agent {
            if let Some(agent) = obj.get("agent").and_then(|v| v.as_str()) {
                let scoped = scope_agent_name(claims, agent);
                obj.insert("agent".into(), Value::String(scoped));
            }
        }
    }
    Some(body)
}

/// Remove list items the caller may not see.
pub(crate) fn filter_items(claims: &Claims, filter: Filter, value: &mut Value) {
    if claims.role == Role::Admin || filter == Filter::None {
        return;
    }
    let uid = session_user_id(claims);
    if let Some(items) = value.get_mut("items").and_then(|v| v.as_array_mut()) {
        items.retain(|item| match filter {
            Filter::GoalAgents => item
                .get("agent")
                .and_then(|n| n.as_str())
                .is_none_or(|n| agent_visible(claims, n)),
            Filter::ScheduleUsers => item
                .get("user_id")
                .and_then(|u| u.as_str())
                .is_none_or(|u| u == uid),
            Filter::None => true,
        });
    }
}

fn error(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "error": msg }))).into_response()
}

/// `ANY /api/agent/{rest}`: see the module docs.
pub async fn gateway(
    RequireRead(claims): RequireRead,
    State(state): State<Arc<AppState>>,
    method: Method,
    Path(rest): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    body: Option<Json<Value>>,
) -> Response {
    let Some(rule) = classify(&method, &rest) else {
        return error(StatusCode::NOT_FOUND, "no such agent route");
    };
    match rule.access {
        Access::Read => {}
        Access::Write => {
            if !claims.role.can_write() {
                return error(StatusCode::FORBIDDEN, "write access required");
            }
            if security::trial::is_expired() {
                return error(StatusCode::PAYMENT_REQUIRED, "evaluation trial has expired");
            }
        }
        Access::Admin => {
            if claims.role != Role::Admin {
                return error(StatusCode::FORBIDDEN, "admin access required");
            }
        }
    }

    // The runtime does not check the owner of an id for an operator, so do it here.
    if claims.role != Role::Admin && rule.owned != Owned::No {
        let id = rest.split('/').nth(1).unwrap_or_default();
        let (kind, path) = match rule.owned {
            Owned::Goal => ("goal", format!("/v1/goals/{id}")),
            _ => ("thread", format!("/v1/threads/{id}")),
        };
        match proxy_json(&state, Method::GET, &path, None, None).await {
            Ok((status, value)) if status.is_success() => {
                let uid = session_user_id(&claims);
                let mine = value.get("user_id").and_then(|u| u.as_str()) == Some(uid.as_str());
                let visible = value
                    .get("agent")
                    .and_then(|a| a.as_str())
                    .is_none_or(|a| agent_visible(&claims, a));
                if !mine || !visible {
                    return error(StatusCode::NOT_FOUND, &format!("{kind} not found"));
                }
            }
            Ok((status, value)) => return json_response(status, value),
            Err(resp) => return resp,
        }
    }

    let q = upstream_query(&claims, &rule, query);
    let body = upstream_body(&claims, &rule, body.map(|Json(v)| v));

    if rule.as_person {
        return call_as_person(&state, &claims, method, &rule.upstream, &q, body).await;
    }

    if rule.filter == Filter::None {
        return proxy(&state, method, &rule.upstream, Some(&q), body, None).await;
    }
    match proxy_json(&state, method, &rule.upstream, Some(&q), body).await {
        Ok((status, mut value)) => {
            filter_items(&claims, rule.filter, &mut value);
            json_response(status, value)
        }
        Err(resp) => resp,
    }
}

/// Forward one request with a runtime token for the caller, good for a minute and for this kind of request only. The
/// token is not returned to the client.
async fn call_as_person(
    state: &AppState,
    claims: &Claims,
    method: Method,
    path: &str,
    query: &HashMap<String, String>,
    body: Option<Value>,
) -> Response {
    let Some(user) = member_id(claims) else {
        return error(
            StatusCode::FORBIDDEN,
            "this account cannot be matched to a project member",
        );
    };
    let scope = if method == Method::GET {
        "read"
    } else {
        "approve"
    };
    let req = json!({ "user_id": user, "scopes": [scope], "ttl_seconds": 60 });
    let token = match proxy_json(state, Method::POST, "/v1/user-tokens", None, Some(req)).await {
        Ok((status, value)) if status.is_success() => value
            .get("token")
            .and_then(Value::as_str)
            .map(str::to_string),
        Ok((status, value)) => return json_response(status, value),
        Err(resp) => return resp,
    };
    // Without a token of the person's own, nothing is forwarded: the operator token must not stand in for it.
    let Some(token) = token else {
        return error(StatusCode::BAD_GATEWAY, "the runtime issued no user token");
    };
    proxy_as(state, method, path, Some(query), body, None, Some(token)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "8bb0203c-1798-4884-8602-b80ca2c02fe9";

    fn claims(role: Role, sub: &str, tenant: Option<&str>) -> Claims {
        Claims {
            sub: sub.into(),
            role,
            exp: usize::MAX,
            jti: "t".into(),
            tenant: tenant.map(str::to_string),
        }
    }

    fn get(rest: &str) -> Option<Rule> {
        classify(&Method::GET, rest)
    }

    #[test]
    fn a_persons_project_routes_are_forwarded_as_them() {
        for (method, path, upstream, access) in [
            (
                Method::GET,
                "my/projects".to_string(),
                "/v1/project-memberships".to_string(),
                Access::Read,
            ),
            (
                Method::GET,
                format!("my/projects/{ID}/context"),
                format!("/v1/projects/{ID}/context"),
                Access::Read,
            ),
            (
                Method::GET,
                format!("my/projects/{ID}/runs"),
                format!("/v1/projects/{ID}/runs"),
                Access::Read,
            ),
            (
                Method::POST,
                format!("my/projects/{ID}/notes"),
                format!("/v1/projects/{ID}/notes"),
                Access::Write,
            ),
            (
                Method::DELETE,
                format!("my/projects/{ID}/notes/{ID}"),
                format!("/v1/projects/{ID}/notes/{ID}"),
                Access::Write,
            ),
            (
                Method::POST,
                format!("my/projects/{ID}/proposals/{ID}/approve"),
                format!("/v1/projects/{ID}/proposals/{ID}/approve"),
                Access::Write,
            ),
        ] {
            let r = classify(&method, &path).unwrap_or_else(|| panic!("{method} {path}"));
            assert_eq!(
                (r.upstream, r.access, r.as_person),
                (upstream, access, true),
                "{path}"
            );
        }
        // Rules and the project itself stay with admins, and admin routes are never forwarded as a person.
        assert!(classify(&Method::PUT, &format!("my/projects/{ID}/context")).is_none());
        assert!(classify(&Method::PUT, &format!("my/projects/{ID}")).is_none());
        assert!(classify(&Method::POST, "my/projects").is_none());
        let admin = get(&format!("projects/{ID}/runs")).unwrap();
        assert_eq!((admin.access, admin.as_person), (Access::Admin, false));
    }

    #[test]
    fn only_an_account_name_that_is_a_runtime_user_id_names_a_member() {
        let id = |sub: &str| member_id(&claims(Role::User, sub, None));
        assert_eq!(id("alice").as_deref(), Some("alice"));
        assert_eq!(
            id("8bb0203c-1798-4884-8602-b80ca2c02fe9").as_deref(),
            Some("8bb0203c-1798-4884-8602-b80ca2c0")
        );
        assert_eq!(id("Alice"), None);
        assert_eq!(id("alice@example.com"), None);
        let mut nobody = claims(Role::Viewer, "anonymous", None);
        nobody.jti.clear();
        assert_eq!(member_id(&nobody), None);
    }

    #[test]
    fn agent_warm_pool_is_admin_read_only() {
        let path = "agents/build.agent-1/warm-pool";
        let view = get(path).unwrap();
        assert_eq!(view.access, Access::Admin);
        assert_eq!(view.upstream, "/v1/agents/build.agent-1/warm-pool");
        for method in [Method::POST, Method::PUT, Method::PATCH, Method::DELETE] {
            assert!(classify(&method, path).is_none());
        }
        assert!(get("agents/../warm-pool").is_none());
        assert!(get("agents//warm-pool").is_none());
        assert!(get("agents/a/warm-pool/reconcile").is_none());
    }

    #[test]
    fn the_org_view_is_read_only_and_maps_to_the_runtime() {
        let view = get("org").unwrap();
        assert_eq!(view.access, Access::Read);
        assert_eq!(view.upstream, "/v1/org");
        for method in [Method::POST, Method::PUT, Method::PATCH, Method::DELETE] {
            assert!(classify(&method, "org").is_none(), "{method}");
        }
        assert!(get("org/x").is_none());
    }

    #[test]
    fn a_systems_deploy_is_admin_only_and_post_only() {
        let rule = classify(&Method::POST, "systems/deploy").unwrap();
        assert_eq!(rule.access, Access::Admin);
        assert_eq!(rule.upstream, "/v1/systems/deploy");
        for method in [Method::GET, Method::PUT, Method::PATCH, Method::DELETE] {
            assert!(classify(&method, "systems/deploy").is_none(), "{method}");
        }
        assert!(classify(&Method::POST, "systems").is_none());
    }

    #[test]
    fn a_template_deploy_is_admin_only_and_post_only() {
        let rule = classify(&Method::POST, "templates/deploy").unwrap();
        assert_eq!(rule.access, Access::Admin);
        assert_eq!(rule.upstream, "/v1/templates/deploy");
        for method in [Method::GET, Method::PUT, Method::PATCH, Method::DELETE] {
            assert!(classify(&method, "templates/deploy").is_none(), "{method}");
        }
        assert!(classify(&Method::POST, "templates/x").is_none());
    }

    #[test]
    fn skill_sets_read_for_everyone_and_changes_and_imports_for_admins() {
        let read = |p: &str| classify(&Method::GET, p).unwrap();
        for (p, up) in [
            ("skill-sets", "/v1/skill-sets"),
            ("skill-sets/core", "/v1/skill-sets/core"),
            ("skill-sets/core/drift", "/v1/skill-sets/core/drift"),
            ("skill-libraries", "/v1/skill-libraries"),
        ] {
            let r = read(p);
            assert_eq!((r.access, r.upstream.as_str()), (Access::Read, up), "{p}");
        }
        for m in [Method::PUT, Method::DELETE] {
            assert_eq!(
                classify(&m, "skill-sets/core").unwrap().access,
                Access::Admin
            );
        }
        let import = classify(&Method::POST, "skill-libraries/import").unwrap();
        assert_eq!(import.access, Access::Admin);
        assert_eq!(import.upstream, "/v1/skill-libraries/import");
        assert!(classify(&Method::POST, "skill-sets/core").is_none());
        assert!(classify(&Method::PUT, "skill-sets/core/drift").is_none());
        assert!(classify(&Method::GET, "skill-sets/a%2Fb").is_none());
        assert!(classify(&Method::GET, "skill-libraries/import").is_none());
    }

    #[test]
    fn evals_are_admin_only_and_map_to_the_runtime() {
        for (m, path, upstream) in [
            (Method::GET, "evals".to_string(), "/v1/evals".to_string()),
            (Method::POST, "evals".to_string(), "/v1/evals".to_string()),
            (
                Method::GET,
                "eval-runs".to_string(),
                "/v1/eval-runs".to_string(),
            ),
            (
                Method::DELETE,
                format!("evals/{ID}"),
                format!("/v1/evals/{ID}"),
            ),
            (
                Method::POST,
                format!("evals/{ID}/run"),
                format!("/v1/evals/{ID}/run"),
            ),
        ] {
            let r = classify(&m, &path).unwrap_or_else(|| panic!("{m} {path}"));
            assert_eq!(r.access, Access::Admin);
            assert_eq!(r.upstream, upstream);
        }
        let revisions = get(&format!("evals/{ID}/revisions")).unwrap();
        assert_eq!(
            (revisions.access, revisions.upstream.as_str()),
            (Access::Admin, format!("/v1/evals/{ID}/revisions").as_str())
        );
        assert!(get("evals/not-an-id/revisions").is_none());
        assert!(classify(&Method::POST, "evals/not-an-id/run").is_none());
        let patch = classify(&Method::PATCH, &format!("evals/{ID}")).unwrap();
        assert_eq!(
            (patch.access, patch.upstream.as_str()),
            (Access::Admin, format!("/v1/evals/{ID}").as_str())
        );
        assert_eq!(get("feedback").unwrap().access, Access::Admin);
        assert_eq!(get("evidence").unwrap().access, Access::Admin);
        assert_eq!(get("controls").unwrap().access, Access::Admin);
        let bom = get("agents/reader/versions/15ab785375eb/bom").unwrap();
        assert_eq!(
            (bom.access, bom.upstream.as_str()),
            (Access::Admin, "/v1/agents/reader/versions/15ab785375eb/bom")
        );
        assert!(get("agents/reader/versions/../bom").is_none());
        assert!(get("agents/reader/versions/NOT-HEX/bom").is_none());
        assert_eq!(get("agents/reader/canary").unwrap().access, Access::Read);
        for m in [Method::POST, Method::DELETE] {
            let c = classify(&m, "agents/reader/canary").unwrap();
            assert_eq!(
                (c.access, c.upstream.as_str()),
                (Access::Admin, "/v1/agents/reader/canary")
            );
        }
        assert!(classify(&Method::POST, "agents/../canary").is_none());
        assert!(classify(&Method::PUT, "agents/reader/canary").is_none());
        let shadow = classify(&Method::POST, "agents/code-fixer/shadow").unwrap();
        assert_eq!(shadow.access, Access::Admin);
        assert_eq!(shadow.upstream, "/v1/agents/code-fixer/shadow");
        assert_eq!(get("shadow-runs").unwrap().upstream, "/v1/shadow-runs");
        let red = classify(&Method::POST, "agents/code-fixer/redteam").unwrap();
        assert_eq!(red.access, Access::Admin);
        assert_eq!(red.upstream, "/v1/agents/code-fixer/redteam");
        assert_eq!(get("redteam-runs").unwrap().upstream, "/v1/redteam-runs");
        let sched = classify(&Method::PUT, "agents/code-fixer/redteam-schedule").unwrap();
        assert_eq!(sched.access, Access::Admin);
        assert_eq!(sched.upstream, "/v1/agents/code-fixer/redteam-schedule");
        assert_eq!(get("redteam-schedule").unwrap().access, Access::Admin);
        assert!(get("agents/code-fixer/redteam-schedule").is_none());
        let card = get("agents/code-fixer/.well-known/agent-card.json").unwrap();
        assert_eq!(card.access, Access::Read);
        assert_eq!(
            card.upstream,
            "/v1/agents/code-fixer/.well-known/agent-card.json"
        );
        let rpc = classify(&Method::POST, "a2a/code-fixer").unwrap();
        assert_eq!(rpc.access, Access::Admin);
        assert_eq!(rpc.upstream, "/v1/a2a/code-fixer");
        assert!(get("a2a/code-fixer").is_none());
        assert!(classify(&Method::POST, "a2a/Bad Name").is_none());
        // The remote registry is admin only (reads too); there is no console route that makes a call.
        for (m, path) in [
            (Method::GET, "a2a-remotes"),
            (Method::GET, "a2a-remotes/peer"),
            (Method::PUT, "a2a-remotes/peer"),
            (Method::DELETE, "a2a-remotes/peer"),
        ] {
            let r = classify(&m, path).unwrap();
            assert_eq!(r.access, Access::Admin, "{m} {path}");
            assert_eq!(r.upstream, format!("/v1/{path}"));
        }
        assert!(classify(&Method::POST, "a2a-remotes").is_none());
        assert!(classify(&Method::POST, "a2a-remotes/peer").is_none());
        assert!(classify(&Method::POST, "a2a-remote/peer").is_none());
        assert!(classify(&Method::GET, "a2a-remotes/.hidden").is_none());
        let tok = classify(&Method::POST, "agents/code-fixer/identity-token").unwrap();
        assert_eq!(tok.access, Access::Admin);
        assert_eq!(tok.upstream, "/v1/agents/code-fixer/identity-token");
        let key = get("agents/code-fixer/identity-key").unwrap();
        assert_eq!(key.access, Access::Read);
        assert!(classify(&Method::POST, "agents/code-fixer/identity-key").is_none());
        assert!(get("agents/code-fixer/identity-token").is_none());
        assert_eq!(
            get(&format!("redteam-runs/{ID}")).unwrap().access,
            Access::Admin
        );
        assert!(get("agents/code-fixer/redteam").is_none());
        assert_eq!(
            get(&format!("shadow-runs/{ID}")).unwrap().access,
            Access::Admin
        );
        assert!(get("agents/code-fixer/shadow").is_none());
        assert!(classify(&Method::PUT, "evals").is_none());
        assert!(classify(&Method::GET, &format!("evals/{ID}/run")).is_none());
    }

    #[test]
    fn the_kill_switch_is_admin_only_to_change_and_readable_by_everyone() {
        assert_eq!(get("halt").unwrap().access, Access::Read);
        for (m, path, upstream) in [
            (Method::POST, "halt".to_string(), "/v1/halt".to_string()),
            (Method::DELETE, "halt".to_string(), "/v1/halt".to_string()),
            (
                Method::POST,
                "agents/code-fixer/pause".to_string(),
                "/v1/agents/code-fixer/pause".to_string(),
            ),
            (
                Method::DELETE,
                "agents/code-fixer/pause".to_string(),
                "/v1/agents/code-fixer/pause".to_string(),
            ),
        ] {
            let r = classify(&m, &path).unwrap_or_else(|| panic!("{m} {path}"));
            assert_eq!(r.access, Access::Admin);
            assert_eq!(r.upstream, upstream);
        }
        assert!(classify(&Method::PUT, "halt").is_none());
        assert!(classify(&Method::GET, "agents/code-fixer/pause").is_none());
    }

    #[test]
    fn agent_versions_are_readable_and_promote_is_admin_only() {
        let v = classify(&Method::GET, "agents/code-fixer/versions").unwrap();
        assert_eq!(v.upstream, "/v1/agents/code-fixer/versions");
        assert_eq!(v.access, Access::Read);
        let p = classify(&Method::POST, "agents/code-fixer/promote").unwrap();
        assert_eq!(p.upstream, "/v1/agents/code-fixer/promote");
        assert_eq!(p.access, Access::Admin);
        assert!(classify(&Method::GET, "agents/code-fixer/promote").is_none());
        let d = classify(&Method::DELETE, "agents/code-fixer").unwrap();
        assert_eq!(d.upstream, "/v1/agents/code-fixer");
        assert_eq!(d.access, Access::Admin);
        assert!(classify(&Method::DELETE, "agents/a%2fb").is_none());
        assert!(classify(&Method::POST, "agents/code-fixer/versions").is_none());
        assert!(classify(&Method::GET, "agents/../versions").is_none());
        assert!(classify(&Method::POST, "agents/a%2fb/promote").is_none());
    }

    #[test]
    fn a_gated_release_is_admin_read_only() {
        let r = get("agents/code-fixer/release").unwrap();
        assert_eq!(r.upstream, "/v1/agents/code-fixer/release");
        assert_eq!(r.access, Access::Admin);
        for method in [Method::POST, Method::PUT, Method::PATCH, Method::DELETE] {
            assert!(classify(&method, "agents/code-fixer/release").is_none());
        }
        assert!(get("agents/../release").is_none());
    }

    #[test]
    fn maps_each_resource_to_its_runtime_route() {
        assert_eq!(get("goals").unwrap().upstream, "/v1/goals");
        assert_eq!(
            get(&format!("goals/{ID}")).unwrap().upstream,
            format!("/v1/goals/{ID}")
        );
        assert_eq!(get("threads").unwrap().upstream, "/v1/threads");
        assert_eq!(get("memory").unwrap().upstream, "/v1/memory");
        assert_eq!(get("schedules").unwrap().upstream, "/v1/schedules");
        assert_eq!(get("usage").unwrap().upstream, "/v1/usage");
        assert_eq!(get("tool-servers").unwrap().upstream, "/v1/mcp/servers");
        assert_eq!(
            classify(&Method::POST, &format!("goals/{ID}/plan/accept"))
                .unwrap()
                .upstream,
            format!("/v1/goals/{ID}/plan/accept")
        );
        assert_eq!(
            classify(&Method::PUT, "memory/settings").unwrap().upstream,
            "/v1/memory/settings"
        );
    }

    #[test]
    fn unknown_routes_wrong_methods_and_bad_ids_are_refused() {
        assert!(get("sessions").is_none());
        assert!(get("goals/not-a-uuid").is_none());
        assert!(get("goals/../sessions").is_none());
        assert!(get("goals//x").is_none());
        assert!(get("").is_none());
        assert!(classify(&Method::DELETE, "goals").is_none());
        assert!(classify(&Method::POST, "usage").is_none());
        assert!(classify(&Method::DELETE, "model-grants/short").is_none());
        assert!(get("tool-servers/a%2fb").is_none());
        // A path hidden behind an id cannot smuggle another route.
        assert!(get(&format!("goals/{ID}/advance")).is_none());
    }

    #[test]
    fn roles_match_the_risk_of_each_route() {
        assert_eq!(get("goals").unwrap().access, Access::Read);
        assert_eq!(
            classify(&Method::POST, "goals").unwrap().access,
            Access::Write
        );
        assert_eq!(
            classify(&Method::POST, "schedules").unwrap().access,
            Access::Admin
        );
        assert_eq!(
            get("tool-servers/files/pins").unwrap().upstream,
            "/v1/mcp/servers/files/pins"
        );
        let approve = classify(&Method::POST, "tool-servers/files/pins/add/approve").unwrap();
        assert_eq!(approve.upstream, "/v1/mcp/servers/files/pins/add/approve");
        assert_eq!(approve.access, Access::Admin);
        assert!(classify(&Method::POST, "tool-servers/files/pins/a%2fb/approve").is_none());
        assert_eq!(get("tool-servers").unwrap().access, Access::Admin);
        assert_eq!(
            get("tool-servers/files/dry-run").unwrap().upstream,
            "/v1/mcp/servers/files/dry-run"
        );
        assert_eq!(get("model-usage").unwrap().access, Access::Admin);
        assert_eq!(get("model-budgets").unwrap().access, Access::Admin);
        assert_eq!(get("judge").unwrap().access, Access::Admin);
        assert_eq!(get("data-policy").unwrap().access, Access::Admin);
        let t = classify(&Method::POST, "judge/test").unwrap();
        assert_eq!(t.access, Access::Admin);
        assert_eq!(
            classify(&Method::PUT, "tool-servers/x").unwrap().access,
            Access::Admin
        );
        let key = "a".repeat(64);
        assert_eq!(
            classify(&Method::DELETE, &format!("model-grants/{key}"))
                .unwrap()
                .access,
            Access::Admin
        );
    }

    #[test]
    fn id_routes_for_goals_and_threads_check_the_owner() {
        assert_eq!(get(&format!("goals/{ID}")).unwrap().owned, Owned::Goal);
        assert_eq!(
            get(&format!("threads/{ID}/messages")).unwrap().owned,
            Owned::Thread
        );
        assert_eq!(get("goals").unwrap().owned, Owned::No);
    }

    #[test]
    fn memory_history_is_per_user_and_undo_takes_only_a_number() {
        let h = get("memory/history").unwrap();
        assert_eq!(
            (h.access, h.per_user, h.upstream.as_str()),
            (Access::Read, true, "/v1/memory/history")
        );
        let clear = classify(&Method::DELETE, "memory/history").unwrap();
        assert_eq!((clear.access, clear.per_user), (Access::Write, true));
        let undo = classify(&Method::POST, "memory/history/12/undo").unwrap();
        assert_eq!((undo.access, undo.per_user), (Access::Write, true));
        assert_eq!(undo.upstream, "/v1/memory/history/12/undo");
        for bad in [
            "memory/history/x/undo",
            "memory/history/-1/undo",
            "memory/history/1/redo",
            "memory/history/1",
        ] {
            assert!(classify(&Method::POST, bad).is_none(), "{bad}");
        }
        assert!(classify(&Method::POST, "memory/history").is_none());
        let q = HashMap::from([("user_id".to_string(), "bob".to_string())]);
        assert_eq!(
            upstream_query(&claims(Role::User, "Alice", None), &h, q)["user_id"],
            "alice"
        );
    }

    #[test]
    fn alert_rules_and_alerts_are_admin_only_and_nothing_else_passes() {
        for (m, path) in [
            (Method::GET, "alert-rules"),
            (Method::PUT, "alert-rules"),
            (Method::GET, "alerts"),
        ] {
            let c = classify(&m, path).unwrap();
            assert_eq!(c.access, Access::Admin, "{m} {path}");
            assert_eq!(c.upstream, format!("/v1/{path}"));
        }
        assert!(classify(&Method::POST, "alert-rules").is_none());
        assert!(classify(&Method::DELETE, "alerts").is_none());
        assert!(classify(&Method::GET, "alerts/x").is_none());
    }

    #[test]
    fn webhooks_are_admin_only_and_the_public_ingress_is_not_reachable() {
        for (m, path) in [
            (Method::GET, "webhooks".to_string()),
            (Method::POST, "webhooks".to_string()),
            (Method::DELETE, format!("webhooks/{ID}")),
        ] {
            let c = classify(&m, &path).unwrap_or_else(|| panic!("{m} {path}"));
            assert_eq!(c.access, Access::Admin, "{m} {path}");
            assert_eq!(c.upstream, format!("/v1/{path}"));
        }
        assert!(classify(&Method::POST, "hooks/x").is_none());
        assert!(classify(&Method::POST, &format!("hooks/{ID}")).is_none());
        assert!(classify(&Method::GET, &format!("webhooks/{ID}")).is_none());
        assert!(classify(&Method::PUT, &format!("webhooks/{ID}")).is_none());
        assert!(classify(&Method::PUT, "webhooks").is_none());
        assert!(classify(&Method::DELETE, "webhooks").is_none());
        assert!(classify(&Method::DELETE, "webhooks/not-a-uuid").is_none());
        assert!(classify(&Method::POST, &format!("webhooks/{ID}")).is_none());
    }

    #[test]
    fn project_rules_and_memory_are_admin_only_and_map_to_the_runtime() {
        let project = format!("projects/{ID}");
        for (method, path) in [
            (Method::GET, format!("{project}/context")),
            (Method::PUT, format!("{project}/context")),
            (Method::POST, format!("{project}/notes")),
            (Method::DELETE, format!("{project}/notes/{ID}")),
            (Method::POST, format!("{project}/proposals/{ID}/approve")),
            (Method::POST, format!("{project}/proposals/{ID}/reject")),
        ] {
            let r = classify(&method, &path).unwrap_or_else(|| panic!("{method} {path}"));
            assert_eq!(r.access, Access::Admin, "{method} {path}");
            assert_eq!(r.upstream, format!("/v1/{path}"));
        }
        for (method, path) in [
            (Method::POST, format!("{project}/context")),
            (Method::GET, format!("{project}/notes")),
            (Method::DELETE, format!("{project}/notes/money")),
            (Method::DELETE, format!("{project}/notes/..")),
            (Method::GET, "projects/not-a-uuid/context".to_string()),
            (Method::POST, format!("{project}/proposals/x/approve")),
            (Method::POST, format!("{project}/proposals/{ID}/delete")),
        ] {
            assert!(classify(&method, &path).is_none(), "{method} {path}");
        }
    }

    #[test]
    fn projects_are_readable_and_only_an_admin_changes_them() {
        for (m, p, access) in [
            (Method::GET, "projects".to_string(), Access::Read),
            (Method::POST, "projects".to_string(), Access::Admin),
            (Method::GET, format!("projects/{ID}"), Access::Read),
            (Method::PUT, format!("projects/{ID}"), Access::Admin),
            (Method::DELETE, format!("projects/{ID}"), Access::Admin),
        ] {
            let r = classify(&m, &p).unwrap_or_else(|| panic!("{m} {p}"));
            assert_eq!(r.access, access, "{m} {p}");
            assert!(!r.per_user);
        }
        assert!(classify(&Method::GET, "projects/not-a-uuid").is_none());
        assert!(classify(&Method::PATCH, &format!("projects/{ID}")).is_none());
    }

    #[test]
    fn knowledge_routes_are_per_user_and_only_the_listed_ones_exist() {
        for (m, p, access) in [
            (Method::GET, "knowledge/notes", Access::Read),
            (Method::GET, "knowledge/note", Access::Read),
            (Method::GET, "knowledge/graph", Access::Read),
            (Method::GET, "knowledge/search", Access::Read),
            (Method::PUT, "knowledge/note", Access::Write),
            (Method::DELETE, "knowledge/note", Access::Write),
        ] {
            let r = classify(&m, p).unwrap_or_else(|| panic!("{m} {p}"));
            assert_eq!((r.access, r.per_user), (access, true), "{m} {p}");
            assert_eq!(r.upstream, format!("/v1/{p}"));
        }
        assert!(classify(&Method::POST, "knowledge/note").is_none());
        assert!(classify(&Method::GET, "knowledge/other").is_none());
        assert!(classify(&Method::PUT, "knowledge/graph").is_none());
    }

    #[test]
    fn a_non_admin_cannot_name_another_user() {
        let r = get("memory").unwrap();
        let q = HashMap::from([("user_id".to_string(), "bob".to_string())]);
        let out = upstream_query(&claims(Role::User, "Alice", None), &r, q);
        assert_eq!(out["user_id"], "alice");
    }

    #[test]
    fn an_admin_may_name_a_user_and_defaults_to_themselves() {
        let r = get("memory").unwrap();
        let a = claims(Role::Admin, "root", None);
        let named = upstream_query(&a, &r, HashMap::from([("user_id".into(), "bob".into())]));
        assert_eq!(named["user_id"], "bob");
        let own = upstream_query(&a, &r, HashMap::new());
        assert_eq!(own["user_id"], "root");
    }

    #[test]
    fn user_id_is_dropped_on_routes_that_are_not_per_user() {
        let r = get("model-usage").unwrap();
        let q = HashMap::from([("user_id".to_string(), "bob".to_string())]);
        assert!(!upstream_query(&claims(Role::Admin, "root", None), &r, q).contains_key("user_id"));
    }

    #[test]
    fn body_owner_and_tenant_agent_are_stamped_for_a_user() {
        let r = classify(&Method::POST, "goals").unwrap();
        let c = claims(Role::User, "Alice", Some("acme"));
        let out = upstream_body(
            &c,
            &r,
            Some(json!({ "title": "t", "agent": "summarize", "user_id": "bob" })),
        )
        .unwrap();
        assert_eq!(out["user_id"], "alice");
        assert_eq!(out["agent"], "t.acme.summarize");
    }

    #[test]
    fn an_admin_body_is_left_alone() {
        let r = classify(&Method::POST, "goals").unwrap();
        let c = claims(Role::Admin, "root", Some("acme"));
        let out = upstream_body(
            &c,
            &r,
            Some(json!({ "agent": "summarize", "user_id": "bob" })),
        )
        .unwrap();
        assert_eq!(out["agent"], "summarize");
        assert_eq!(out["user_id"], "bob");
    }

    #[test]
    fn list_filters_hide_other_tenants_and_other_users() {
        let c = claims(Role::User, "alice", Some("acme"));
        let mut goals = json!({ "items": [
            { "agent": "t.acme.a" }, { "agent": "t.other.b" }
        ]});
        filter_items(&c, Filter::GoalAgents, &mut goals);
        assert_eq!(goals["items"].as_array().unwrap().len(), 1);

        let mut schedules = json!({ "items": [
            { "user_id": "alice" }, { "user_id": "bob" }, {}
        ]});
        filter_items(&c, Filter::ScheduleUsers, &mut schedules);
        assert_eq!(schedules["items"].as_array().unwrap().len(), 2);

        let mut all = json!({ "items": [{ "user_id": "bob" }] });
        filter_items(
            &claims(Role::Admin, "root", None),
            Filter::ScheduleUsers,
            &mut all,
        );
        assert_eq!(all["items"].as_array().unwrap().len(), 1);
    }
}

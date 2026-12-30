// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! A [project](crate::projects)'s runs: the conversation of each session that belongs to it, the projects a person belongs to,
//! and the import of runs that ended without being pinned to one.
//!
//! * **Read from what the runtime already keeps.** A conversation is the session's input, the steering messages the host
//!   recorded and what the agent reported back. Nothing is copied into a second store, so purging a session removes it here too.
//! * **For people, not for cells.** None of it is given to a session.
//! * **A person sees their own.** Being in a project does not open other people's sessions. The operator sees all of them.
//! * **Importing is explicit** and only ever touches runs that have ended, so it changes what is listed and nothing that runs.

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    authz::Principal,
    model::{SessionEvent, SessionRecord},
    projects::{Project, Role},
    AppState,
};
use axum::{
    extract::{Path, Query, State},
    Extension, Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
};
use uuid::Uuid;

pub const DEFAULT_PAGE: usize = 20;
pub const MAX_PAGE: usize = 50;
/// Characters of one turn that are returned.
pub const MAX_TURN_CHARS: usize = 4000;
/// Turns returned per session: the first (its input) and the newest after it.
pub const MAX_TURNS: usize = 20;

#[derive(Debug, Deserialize)]
pub(crate) struct Page {
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ImportRequest {
    /// Say what would be imported and change nothing.
    #[serde(default)]
    dry_run: bool,
}

fn turn(role: &str, value: &Value) -> Value {
    let text = match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let short: String = text.chars().take(MAX_TURN_CHARS).collect();
    let truncated = short.len() < text.len();
    json!({ "role": role, "text": short, "truncated": truncated })
}

/// The conversation of one session, and how many turns were left out of it.
fn conversation(input: &Value, events: &[SessionEvent]) -> (Vec<Value>, usize) {
    let mut later: Vec<Value> = events
        .iter()
        .filter_map(|e| match e.kind.as_str() {
            // Recorded by the host when someone steers; the cell's own echo of it is not used.
            "session.steer.requested" => Some(turn("user", &e.data)),
            "session.result" => Some(turn("agent", &e.data)),
            "session.failed" => Some(turn("error", e.data.get("error").unwrap_or(&e.data))),
            _ => None,
        })
        .collect();
    let omitted = later.len().saturating_sub(MAX_TURNS - 1);
    later.drain(..omitted);
    let mut turns = vec![turn("user", input)];
    turns.append(&mut later);
    (turns, omitted)
}

/// The project, if `viewer` (`None` is the operator) may know of it. Membership is read now, not from the session.
async fn visible(state: &AppState, id: Uuid, viewer: Option<&str>) -> ApiResult<Project> {
    state
        .store
        .projects
        .get(id)
        .await
        .filter(|p| viewer.is_none_or(|u| p.has_user(u)))
        .ok_or_else(|| ApiError::not_found("project not found"))
}

/// `GET /v1/projects/{id}/runs`: the project's sessions, newest first, with their conversations.
pub(crate) async fn list_runs(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<Uuid>,
    Query(page): Query<Page>,
) -> ApiResult<Json<Value>> {
    let viewer = principal.user();
    visible(&state, id, viewer).await?;
    let sessions: Vec<SessionRecord> = state
        .store
        .list_sessions()
        .await
        .into_iter()
        .filter(|s| s.project_id == Some(id))
        .filter(|s| viewer.is_none_or(|u| s.user_id.as_deref() == Some(u)))
        .collect();
    let total = sessions.len();
    let limit = page.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
    let mut items = Vec::new();
    for s in sessions.into_iter().skip(page.offset).take(limit) {
        // One unreadable log must not hide the rest of the list.
        let (events, unreadable) = match state.store.events_after(s.id, 0).await {
            Ok(events) => (events, false),
            Err(error) => {
                tracing::warn!(session = %s.id, %error, "a session's events could not be read");
                (Vec::new(), true)
            }
        };
        let (turns, omitted) = conversation(&s.input, &events);
        items.push(json!({
            "session_id": s.id,
            "agent": s.agent,
            "user_id": s.user_id,
            "status": s.status,
            "created_at": s.created_at,
            "updated_at": s.updated_at,
            "parent_session_id": s.parent_session_id,
            "tainted": !s.tainted_by.is_empty(),
            "turns": turns,
            "omitted_turns": omitted,
            "unreadable": unreadable,
        }));
    }
    Ok(Json(
        json!({ "project_id": id, "total": total, "offset": page.offset, "items": items }),
    ))
}

/// Why an ended run of one of the project's agents is left out of it, or `None` to import it. The same rules as at admission.
fn skip_reason(
    project: &Project,
    s: &SessionRecord,
    inside: &HashSet<Uuid>,
) -> Option<&'static str> {
    if !s.status.is_terminal() || !s.sandbox_released {
        Some("not_ended")
    } else if s.shadow {
        Some("shadow")
    } else if s.user_id.as_deref().is_some_and(|u| !project.has_user(u)) {
        Some("user_not_member")
    } else if s.parent_session_id.is_some_and(|p| !inside.contains(&p)) {
        Some("delegated_from_outside")
    } else {
        None
    }
}

/// `POST /v1/projects/{id}/runs/import` (operator): pin the ended runs of the project's agents that belong to no project, such
/// as those from before it existed. Safe to repeat.
pub(crate) async fn import_runs(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Json(req): Json<ImportRequest>,
) -> ApiResult<Json<Value>> {
    let project = visible(&state, id, None).await?;
    let mut sessions = state.store.list_sessions().await;
    // Oldest first, so a parent is decided before its children.
    sessions.reverse();
    let mut inside: HashSet<Uuid> = sessions
        .iter()
        .filter(|s| s.project_id == Some(id))
        .map(|s| s.id)
        .collect();
    let mut imported = Vec::new();
    let mut skipped: BTreeMap<&str, usize> = BTreeMap::new();
    for s in &sessions {
        if s.project_id.is_some() || !project.agents.contains(&s.agent) {
            continue;
        }
        if let Some(why) = skip_reason(&project, s, &inside) {
            *skipped.entry(why).or_default() += 1;
            continue;
        }
        if !req.dry_run {
            // Journal first: an import that cannot be recorded does not happen.
            state
                .store
                .audit
                .append(
                    Some(s.id),
                    AuditPhase::Performed,
                    "project.run.imported",
                    Some(project.name.clone()),
                    json!({ "project_id": id, "agent": s.agent, "user_id": s.user_id }),
                )
                .await
                .map_err(ApiError::internal)?;
            state
                .store
                .set_session_project(s.id, id)
                .await
                .map_err(ApiError::internal)?;
        }
        inside.insert(s.id);
        imported.push(s.id);
    }
    Ok(Json(
        json!({ "dry_run": req.dry_run, "imported": imported, "skipped": skipped }),
    ))
}

/// `GET /v1/project-memberships` (user token): the projects the caller belongs to now, and what they may do in each.
pub(crate) async fn memberships(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
) -> ApiResult<Json<Value>> {
    let Some(user) = principal.user() else {
        return Err(ApiError::bad_request(
            "this lists one person's projects; use a user token, or GET /v1/projects",
        ));
    };
    let items: Vec<Value> = state
        .store
        .projects
        .list()
        .await
        .into_iter()
        .filter(|p| p.has_user(user))
        .map(|p| {
            let role = if p.owner == user {
                "owner"
            } else if p
                .members
                .iter()
                .any(|m| m.user_id == user && m.role == Role::Approver)
            {
                "approver"
            } else {
                "member"
            };
            json!({ "id": p.id, "name": p.name, "description": p.description, "owner": p.owner, "role": role })
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

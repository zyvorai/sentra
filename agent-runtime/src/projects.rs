// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Projects: a named group of agents with an owner, an optional steward and a shared tool-call budget.
//!
//! - A project names the agents in it. An agent is in **at most one** project, so "its project's budget" is never ambiguous.
//! - The **steward** is one of the member agents, named as the one that looks after the project. It is a label for people and
//!   for the console; it gets no extra power.
//! - The **budget** is `max_tool_calls` brokered requests across every session of every member agent (the same unit as
//!   `sequence.max_tool_calls`, which still applies to each session on its own). Past it, each further request is refused with
//!   429 and audited as `egress.project_budget`. It can reset daily (UTC) or never. An ephemeral agent spawned from a member's
//!   session is paid for from the project when it is spawned, so a project cannot be outspent by spawning children.
//! - Usage is written to disk on every charge, so a restart does not give the budget back.
//! - Managing projects is an operator action (`/v1/projects`); there is no user-token access.

use crate::{
    app::{ApiError, ApiResult},
    store::atomic_write,
    AppState,
};
use anyhow::Result;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};
use tokio::{fs, sync::Mutex};
use uuid::Uuid;

pub const MAX_PROJECTS: usize = 200;
pub const MAX_AGENTS: usize = 64;
pub const MAX_BUDGET: u64 = 10_000_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Resets {
    #[default]
    Never,
    Daily,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Budget {
    pub max_tool_calls: u64,
    #[serde(default)]
    pub resets: Resets,
}

/// What a person supplies to create or replace a project.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectSpec {
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub owner: String,
    #[serde(default)]
    pub agents: Vec<String>,
    #[serde(default)]
    pub steward: Option<String>,
    #[serde(default)]
    pub budget: Option<Budget>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Project {
    pub id: Uuid,
    pub name: String,
    pub description: String,
    pub owner: String,
    pub agents: Vec<String>,
    pub steward: Option<String>,
    pub budget: Option<Budget>,
    /// Calls charged in the current window.
    pub used_tool_calls: u64,
    pub window_start: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Refused {
    pub project: String,
    pub limit: u64,
    pub used: u64,
}

impl Project {
    fn roll(&mut self, now: DateTime<Utc>) {
        if self
            .budget
            .as_ref()
            .is_some_and(|b| b.resets == Resets::Daily)
            && now.date_naive() != self.window_start.date_naive()
        {
            self.used_tool_calls = 0;
            self.window_start = now;
        }
    }

    pub fn view(&self, now: DateTime<Utc>) -> Value {
        let mut p = self.clone();
        p.roll(now);
        let remaining = p
            .budget
            .as_ref()
            .map(|b| b.max_tool_calls.saturating_sub(p.used_tool_calls));
        let mut v = json!(p);
        v["remaining_tool_calls"] = json!(remaining);
        v
    }
}

fn clean_text(what: &str, text: &str, max: usize) -> Result<String, String> {
    let t = text.trim();
    if t.chars().count() > max || t.chars().any(|c| c.is_control() && c != '\n') {
        return Err(format!(
            "{what} must be at most {max} characters, without control characters"
        ));
    }
    Ok(t.to_string())
}

/// Shape checks that need no store. Whether the agents exist is checked by the handler.
pub fn validate(spec: &ProjectSpec) -> Result<ProjectSpec, String> {
    let mut s = spec.clone();
    s.name = clean_text("name", &spec.name, 80)?;
    if s.name.is_empty()
        || !s
            .name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-'))
    {
        return Err("name must be 1 to 80 letters, digits, spaces, '.', '_' or '-'".into());
    }
    s.description = clean_text("description", &spec.description, 500)?;
    crate::model::validate_user_id(&spec.owner).map_err(|e| format!("owner: {e}"))?;
    if s.agents.len() > MAX_AGENTS {
        return Err(format!("a project has at most {MAX_AGENTS} agents"));
    }
    let mut seen = Vec::new();
    for a in &s.agents {
        crate::store::validate_name(a).map_err(|e| format!("agent '{a}': {e}"))?;
        if crate::ephemeral::is_ephemeral(a) {
            return Err(format!(
                "'{a}' is an ephemeral agent and cannot join a project"
            ));
        }
        if seen.contains(a) {
            return Err(format!("agent '{a}' is listed twice"));
        }
        seen.push(a.clone());
    }
    if let Some(st) = &s.steward {
        if !s.agents.contains(st) {
            return Err(format!(
                "the steward '{st}' must be one of the project's agents"
            ));
        }
    }
    if let Some(b) = &s.budget {
        if !(1..=MAX_BUDGET).contains(&b.max_tool_calls) {
            return Err(format!(
                "budget.max_tool_calls must be between 1 and {MAX_BUDGET}"
            ));
        }
    }
    Ok(s)
}

pub struct ProjectStore {
    path: PathBuf,
    items: Mutex<Vec<Project>>,
}

impl ProjectStore {
    pub async fn open(root: impl Into<PathBuf>) -> Result<Self> {
        let root = root.into();
        fs::create_dir_all(&root).await?;
        let path = root.join("projects.json");
        let items = match fs::read(&path).await {
            Ok(raw) => serde_json::from_slice(&raw)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        Ok(Self {
            path,
            items: Mutex::new(items),
        })
    }

    async fn save(&self, items: &[Project]) -> Result<()> {
        atomic_write(&self.path, &serde_json::to_vec(items)?).await
    }

    pub async fn list(&self) -> Vec<Project> {
        let mut v = self.items.lock().await.clone();
        v.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        v
    }

    pub async fn get(&self, id: Uuid) -> Option<Project> {
        self.items.lock().await.iter().find(|p| p.id == id).cloned()
    }

    pub async fn project_of(&self, agent: &str) -> Option<Project> {
        self.items
            .lock()
            .await
            .iter()
            .find(|p| p.agents.iter().any(|a| a == agent))
            .cloned()
    }

    /// Another project that already has one of these agents or this name.
    fn clash(items: &[Project], spec: &ProjectSpec, except: Option<Uuid>) -> Option<String> {
        for p in items.iter().filter(|p| Some(p.id) != except) {
            if p.name.eq_ignore_ascii_case(&spec.name) {
                return Some(format!("a project named '{}' already exists", p.name));
            }
            if let Some(a) = spec.agents.iter().find(|a| p.agents.contains(a)) {
                return Some(format!("agent '{a}' is already in project '{}'", p.name));
            }
        }
        None
    }

    /// Create a project from an already validated spec. Errors are for the caller to show.
    pub async fn create(&self, spec: ProjectSpec, now: DateTime<Utc>) -> Result<Project, String> {
        let mut items = self.items.lock().await;
        if items.len() >= MAX_PROJECTS {
            return Err(format!("at most {MAX_PROJECTS} projects"));
        }
        if let Some(why) = Self::clash(&items, &spec, None) {
            return Err(why);
        }
        let p = Project {
            id: Uuid::new_v4(),
            name: spec.name,
            description: spec.description,
            owner: spec.owner,
            agents: spec.agents,
            steward: spec.steward,
            budget: spec.budget,
            used_tool_calls: 0,
            window_start: now,
            created_at: now,
            updated_at: now,
        };
        items.push(p.clone());
        self.save(&items).await.map_err(|e| e.to_string())?;
        Ok(p)
    }

    /// Replace a project's definition. Usage is kept unless the budget's size or reset rule changed.
    pub async fn replace(
        &self,
        id: Uuid,
        spec: ProjectSpec,
        now: DateTime<Utc>,
    ) -> Result<Option<Project>, String> {
        let mut items = self.items.lock().await;
        if let Some(why) = Self::clash(&items, &spec, Some(id)) {
            return Err(why);
        }
        let Some(p) = items.iter_mut().find(|p| p.id == id) else {
            return Ok(None);
        };
        let budget_changed = p.budget != spec.budget;
        p.name = spec.name;
        p.description = spec.description;
        p.owner = spec.owner;
        p.agents = spec.agents;
        p.steward = spec.steward;
        p.budget = spec.budget;
        p.updated_at = now;
        if budget_changed {
            p.used_tool_calls = 0;
            p.window_start = now;
        }
        let out = p.clone();
        self.save(&items).await.map_err(|e| e.to_string())?;
        Ok(Some(out))
    }

    pub async fn delete(&self, id: Uuid) -> Result<bool> {
        let mut items = self.items.lock().await;
        let before = items.len();
        items.retain(|p| p.id != id);
        let removed = items.len() != before;
        if removed {
            self.save(&items).await?;
        }
        Ok(removed)
    }

    /// Charge `n` calls to the agent's project. An agent with no project, or a project with no budget, is never refused.
    pub async fn charge(&self, agent: &str, n: u64, now: DateTime<Utc>) -> Result<(), Refused> {
        let mut items = self.items.lock().await;
        let Some(p) = items
            .iter_mut()
            .find(|p| p.agents.iter().any(|a| a == agent))
        else {
            return Ok(());
        };
        p.roll(now);
        let Some(limit) = p.budget.as_ref().map(|b| b.max_tool_calls) else {
            return Ok(());
        };
        if p.used_tool_calls.saturating_add(n) > limit {
            return Err(Refused {
                project: p.name.clone(),
                limit,
                used: p.used_tool_calls,
            });
        }
        p.used_tool_calls += n;
        if let Err(error) = self.save(&items).await {
            // The charge stands in memory; failing to write must not let calls through unmetered, nor stop the agent.
            tracing::error!(%error, "project usage was not saved");
        }
        Ok(())
    }

    pub async fn refund(&self, agent: &str, n: u64) {
        let mut items = self.items.lock().await;
        if let Some(p) = items
            .iter_mut()
            .find(|p| p.agents.iter().any(|a| a == agent))
        {
            if p.budget.is_some() {
                p.used_tool_calls = p.used_tool_calls.saturating_sub(n);
                let _ = self.save(&items).await;
            }
        }
    }
}

async fn check_agents(state: &AppState, spec: &ProjectSpec) -> ApiResult<()> {
    for a in &spec.agents {
        if state.store.get_agent(a).await.is_none() {
            return Err(ApiError::bad_request(format!(
                "agent '{a}' is not deployed"
            )));
        }
    }
    Ok(())
}

async fn journal(state: &AppState, op: &str, p: &Project) {
    let _ = state
        .store
        .audit
        .append(
            None,
            crate::audit::AuditPhase::Performed,
            format!("project.{op}"),
            Some(p.name.clone()),
            json!({"project_id": p.id, "owner": p.owner, "agents": p.agents, "steward": p.steward, "budget": p.budget}),
        )
        .await;
}

/// `GET /v1/projects`.
pub(crate) async fn list_projects(State(state): State<Arc<AppState>>) -> Json<Value> {
    let now = Utc::now();
    let items: Vec<Value> = state
        .store
        .projects
        .list()
        .await
        .iter()
        .map(|p| p.view(now))
        .collect();
    Json(json!({ "items": items }))
}

/// `GET /v1/projects/{id}`.
pub(crate) async fn get_project(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Value>> {
    let p = state
        .store
        .projects
        .get(id)
        .await
        .ok_or_else(|| ApiError::not_found("project not found"))?;
    Ok(Json(p.view(Utc::now())))
}

/// `POST /v1/projects`.
pub(crate) async fn create_project(
    State(state): State<Arc<AppState>>,
    Json(spec): Json<ProjectSpec>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let spec = validate(&spec).map_err(ApiError::bad_request)?;
    check_agents(&state, &spec).await?;
    let now = Utc::now();
    let p = state
        .store
        .projects
        .create(spec, now)
        .await
        .map_err(ApiError::conflict)?;
    journal(&state, "created", &p).await;
    Ok((StatusCode::CREATED, Json(p.view(now))))
}

/// `PUT /v1/projects/{id}`: replace the definition.
pub(crate) async fn replace_project(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Json(spec): Json<ProjectSpec>,
) -> ApiResult<Json<Value>> {
    let spec = validate(&spec).map_err(ApiError::bad_request)?;
    check_agents(&state, &spec).await?;
    let now = Utc::now();
    let p = state
        .store
        .projects
        .replace(id, spec, now)
        .await
        .map_err(ApiError::conflict)?
        .ok_or_else(|| ApiError::not_found("project not found"))?;
    journal(&state, "updated", &p).await;
    Ok(Json(p.view(now)))
}

/// `DELETE /v1/projects/{id}`: the agents and their sessions are untouched.
pub(crate) async fn delete_project(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let Some(p) = state.store.projects.get(id).await else {
        return Err(ApiError::not_found("project not found"));
    };
    state
        .store
        .projects
        .delete(id)
        .await
        .map_err(ApiError::internal)?;
    journal(&state, "deleted", &p).await;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(v: Value) -> ProjectSpec {
        let mut base = json!({"name": "Support", "owner": "ana", "agents": ["triage", "writer"], "steward": "triage",
                              "budget": {"max_tool_calls": 10, "resets": "never"}});
        base.as_object_mut()
            .unwrap()
            .extend(v.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    async fn store() -> (ProjectStore, tempfile::TempDir) {
        let d = tempfile::tempdir().unwrap();
        (ProjectStore::open(d.path()).await.unwrap(), d)
    }

    #[test]
    fn validation_catches_bad_shapes() {
        assert!(validate(&spec(json!({}))).is_ok());
        for (case, why) in [
            (json!({"name": ""}), "name"),
            (json!({"name": "a/b"}), "name"),
            (json!({"name": "x".repeat(81)}), "at most 80"),
            (json!({"owner": "Bad Owner!"}), "owner"),
            (json!({"agents": ["a", "a"], "steward": null}), "twice"),
            (
                json!({"agents": ["eph-abc123"], "steward": null}),
                "ephemeral",
            ),
            (json!({"agents": ["../x"], "steward": null}), "agent"),
            (json!({"steward": "stranger"}), "steward"),
            (json!({"budget": {"max_tool_calls": 0}}), "between"),
            (json!({"budget": {"max_tool_calls": 10_000_001}}), "between"),
            (json!({"description": "a".repeat(501)}), "at most 500"),
        ] {
            let err = validate(&spec(case.clone())).unwrap_err();
            assert!(err.contains(why), "{case}: {err}");
        }
        let too_many: Vec<String> = (0..65).map(|i| format!("a{i}")).collect();
        assert!(validate(&spec(json!({"agents": too_many, "steward": null}))).is_err());
        assert!(serde_json::from_value::<ProjectSpec>(
            json!({"name": "x", "owner": "a", "surprise": 1})
        )
        .is_err());
    }

    #[tokio::test]
    async fn an_agent_is_in_one_project_and_names_are_unique() {
        let (s, _d) = store().await;
        let now = Utc::now();
        let p = s.create(spec(json!({})), now).await.unwrap();
        assert!(s
            .create(spec(json!({"name": "support"})), now)
            .await
            .unwrap_err()
            .contains("already exists"));
        let err = s
            .create(
                spec(json!({"name": "Other", "agents": ["writer"], "steward": null})),
                now,
            )
            .await
            .unwrap_err();
        assert!(err.contains("already in project 'Support'"), "{err}");
        s.create(
            spec(json!({"name": "Other", "agents": ["editor"], "steward": null})),
            now,
        )
        .await
        .unwrap();
        // Replacing a project with its own agents is not a clash; taking another's is.
        assert!(s
            .replace(p.id, spec(json!({})), now)
            .await
            .unwrap()
            .is_some());
        let err = s
            .replace(
                p.id,
                spec(json!({"agents": ["editor"], "steward": null})),
                now,
            )
            .await
            .unwrap_err();
        assert!(err.contains("already in project 'Other'"), "{err}");
        assert_eq!(
            s.replace(
                Uuid::new_v4(),
                spec(json!({"name": "Zed", "agents": ["solo"], "steward": null})),
                now
            )
            .await
            .unwrap(),
            None
        );
        assert_eq!(s.project_of("writer").await.unwrap().name, "Support");
        assert!(s.project_of("nobody").await.is_none());
    }

    #[tokio::test]
    async fn the_budget_is_shared_by_every_member_and_refuses_at_the_limit() {
        let (s, _d) = store().await;
        let now = Utc::now();
        s.create(spec(json!({"budget": {"max_tool_calls": 3}})), now)
            .await
            .unwrap();
        s.charge("triage", 1, now).await.unwrap();
        s.charge("writer", 2, now).await.unwrap();
        let r = s.charge("triage", 1, now).await.unwrap_err();
        assert_eq!(
            r,
            Refused {
                project: "Support".into(),
                limit: 3,
                used: 3
            }
        );
        s.charge("outsider", 1_000, now).await.unwrap();
        s.refund("writer", 2).await;
        s.charge("triage", 2, now).await.unwrap();
        assert!(s.charge("triage", 1, now).await.is_err());
        // A multi-call charge that does not fit is refused whole, not partly taken.
        s.refund("triage", 3).await;
        assert!(s.charge("triage", 4, now).await.is_err());
        assert_eq!(s.project_of("triage").await.unwrap().used_tool_calls, 0);
    }

    #[tokio::test]
    async fn a_project_without_a_budget_never_refuses_and_a_daily_one_resets() {
        let (s, _d) = store().await;
        let now = Utc::now();
        s.create(spec(json!({"budget": null})), now).await.unwrap();
        s.charge("triage", 1_000_000, now).await.unwrap();
        let p = s.list().await.remove(0);
        s.replace(
            p.id,
            spec(json!({"budget": {"max_tool_calls": 2, "resets": "daily"}})),
            now,
        )
        .await
        .unwrap();
        s.charge("triage", 2, now).await.unwrap();
        assert!(s.charge("triage", 1, now).await.is_err());
        let tomorrow = now + chrono::Duration::days(1);
        s.charge("triage", 2, tomorrow).await.unwrap();
        assert_eq!(s.get(p.id).await.unwrap().used_tool_calls, 2);
        let v = s
            .get(p.id)
            .await
            .unwrap()
            .view(tomorrow + chrono::Duration::days(1));
        assert_eq!(
            v["remaining_tool_calls"], 2,
            "the view shows the reset without charging"
        );
    }

    #[tokio::test]
    async fn usage_and_definitions_survive_a_restart_and_changing_the_budget_starts_afresh() {
        let d = tempfile::tempdir().unwrap();
        let now = Utc::now();
        let id = {
            let s = ProjectStore::open(d.path()).await.unwrap();
            let p = s.create(spec(json!({})), now).await.unwrap();
            s.charge("triage", 4, now).await.unwrap();
            p.id
        };
        let s = ProjectStore::open(d.path()).await.unwrap();
        assert_eq!(s.get(id).await.unwrap().used_tool_calls, 4);
        s.replace(id, spec(json!({"description": "new text"})), now)
            .await
            .unwrap();
        assert_eq!(
            s.get(id).await.unwrap().used_tool_calls,
            4,
            "same budget, usage kept"
        );
        s.replace(id, spec(json!({"budget": {"max_tool_calls": 20}})), now)
            .await
            .unwrap();
        assert_eq!(s.get(id).await.unwrap().used_tool_calls, 0);
        assert!(s.delete(id).await.unwrap());
        assert!(!s.delete(id).await.unwrap());
        assert!(ProjectStore::open(d.path())
            .await
            .unwrap()
            .list()
            .await
            .is_empty());
    }
}

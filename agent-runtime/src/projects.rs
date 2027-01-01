// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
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
//! - **Members** are the people of the project (the owner always is one). An `approver` may also decide what goes into its
//!   memory. See [`crate::project_context`] for the rules and memory themselves.
//! - Managing projects is an operator action (`/v1/projects`); a user token reaches only the context routes of its own projects.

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
pub const MAX_MEMBERS: usize = 200;
pub const MAX_BUDGET: u64 = 10_000_000;
pub const MAX_MODELS: usize = 16;
pub const MAX_ALLOWED_TOOLS: usize = 200;
const MAX_STRATEGY_CHARS: usize = 500;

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

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    #[default]
    Member,
    /// May also write notes and approve or reject what sessions propose.
    Approver,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Member {
    pub user_id: String,
    #[serde(default)]
    pub role: Role,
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
    /// Left out when replacing a project, the members stay as they are.
    #[serde(default)]
    pub members: Option<Vec<Member>>,
    /// The next three are [`Settings`]; left out, they stay as they are.
    #[serde(default)]
    pub preferred_models: Option<Vec<String>>,
    #[serde(default)]
    pub branch_strategy: Option<String>,
    #[serde(default, deserialize_with = "given")]
    pub allowed_tools: Option<Option<Vec<String>>>,
}

impl ProjectSpec {
    fn settings(&self) -> Settings {
        Settings {
            preferred_models: self.preferred_models.clone(),
            branch_strategy: self.branch_strategy.clone(),
            allowed_tools: self.allowed_tools.clone(),
        }
    }
}

/// A project's preferences and tool limit. In a request, a field left out stays as it is.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    /// Models the project prefers, in order. Told to its sessions; it does not restrict what they may call.
    #[serde(default)]
    pub preferred_models: Option<Vec<String>>,
    /// How the project works with branches. Told to its sessions.
    #[serde(default)]
    pub branch_strategy: Option<String>,
    /// The tools its sessions may call through the tool gateway, as `server` or `server/tool`. `null` lifts the limit;
    /// an empty list allows none.
    #[serde(default, deserialize_with = "given")]
    pub allowed_tools: Option<Option<Vec<String>>>,
}

/// Tells a field that is `null` from one that is left out.
fn given<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d).map(Some)
}

fn tool_word(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && s.chars().all(|c| !c.is_whitespace() && !c.is_control())
}

pub fn validate_settings(spec: &Settings) -> Result<Settings, String> {
    let mut s = spec.clone();
    if let Some(models) = &s.preferred_models {
        if models.len() > MAX_MODELS || !models.iter().all(|m| tool_word(m)) {
            return Err(format!(
                "preferred_models is at most {MAX_MODELS} names of up to 128 characters, without spaces"
            ));
        }
    }
    if let Some(text) = &spec.branch_strategy {
        let text = clean_text("branch_strategy", text, MAX_STRATEGY_CHARS)?;
        if !crate::l7::scan(&text).is_empty() {
            return Err("branch_strategy looks like it holds a secret".into());
        }
        s.branch_strategy = Some(text);
    }
    if let Some(Some(tools)) = &s.allowed_tools {
        let ok = |t: &String| match t.split_once('/') {
            Some((server, tool)) => tool_word(server) && tool_word(tool),
            None => tool_word(t),
        };
        if tools.len() > MAX_ALLOWED_TOOLS || !tools.iter().all(ok) {
            return Err(format!(
                "allowed_tools is at most {MAX_ALLOWED_TOOLS} entries, each 'server' or 'server/tool'"
            ));
        }
    }
    Ok(s)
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
    #[serde(default)]
    pub members: Vec<Member>,
    #[serde(default)]
    pub preferred_models: Vec<String>,
    #[serde(default)]
    pub branch_strategy: String,
    /// `None`: no project limit on tools.
    #[serde(default)]
    pub allowed_tools: Option<Vec<String>>,
    /// Calls charged in the current window.
    pub used_tool_calls: u64,
    pub window_start: DateTime<Utc>,
    /// The highest budget alert already sent in this window: 0, 80 or 100 (percent of the budget used).
    #[serde(default)]
    pub alerted: u8,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// The budget share at which an alert goes out the first time it is passed in a window.
pub const ALERT_LEVELS: [u8; 2] = [80, 100];

/// A project's budget just passed an alert level. The caller sends the alert; it is never sent twice in one window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Crossed {
    pub project: String,
    pub project_id: Uuid,
    pub owner: String,
    pub level: u8,
    pub used: u64,
    pub limit: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Refused {
    pub project: String,
    pub limit: u64,
    pub used: u64,
    /// Set the first time the limit refuses a call in this window, so the 100% alert still goes out when the last call never fit exactly.
    pub crossed: Option<Box<Crossed>>,
}

impl Project {
    /// Whether this user is one of the project's people.
    pub fn has_user(&self, user: &str) -> bool {
        self.owner == user || self.members.iter().any(|m| m.user_id == user)
    }

    /// Whether the project's tool limit lets `tool` of the tool server `server` be called.
    pub fn allows_tool(&self, server: &str, tool: &str) -> bool {
        self.allowed_tools.as_ref().is_none_or(|list| {
            list.iter().any(|entry| match entry.split_once('/') {
                Some((s, t)) => s == server && t == tool,
                None => entry == server,
            })
        })
    }

    fn apply(&mut self, s: Settings) {
        if let Some(models) = s.preferred_models {
            self.preferred_models = models;
        }
        if let Some(text) = s.branch_strategy {
            self.branch_strategy = text;
        }
        if let Some(tools) = s.allowed_tools {
            self.allowed_tools = tools;
        }
    }

    fn roll(&mut self, now: DateTime<Utc>) {
        if self
            .budget
            .as_ref()
            .is_some_and(|b| b.resets == Resets::Daily)
            && now.date_naive() != self.window_start.date_naive()
        {
            self.used_tool_calls = 0;
            self.alerted = 0;
            self.window_start = now;
        }
    }

    /// The alert level now reached, if it is higher than the last one sent. Marks it sent.
    fn crossing(&mut self) -> Option<Crossed> {
        let limit = self.budget.as_ref()?.max_tool_calls;
        let share =
            (u128::from(self.used_tool_calls) * 100 / u128::from(limit.max(1))).min(100) as u8;
        let level = ALERT_LEVELS.iter().copied().filter(|l| share >= *l).max()?;
        if level <= self.alerted {
            return None;
        }
        self.alerted = level;
        Some(Crossed {
            project: self.name.clone(),
            project_id: self.id,
            owner: self.owner.clone(),
            level,
            used: self.used_tool_calls,
            limit,
        })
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
    let settings = validate_settings(&spec.settings())?;
    s.branch_strategy = settings.branch_strategy;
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
    if let Some(members) = &s.members {
        if members.len() > MAX_MEMBERS {
            return Err(format!("a project has at most {MAX_MEMBERS} members"));
        }
        let mut seen = std::collections::HashSet::new();
        for m in members {
            crate::model::validate_user_id(&m.user_id).map_err(|e| format!("member: {e}"))?;
            if !seen.insert(&m.user_id) {
                return Err("a member is listed twice".into());
            }
        }
    }
    Ok(s)
}

pub struct ProjectStore {
    pub(crate) dir: PathBuf,
    path: PathBuf,
    pub(crate) items: Mutex<Vec<Project>>,
    /// Lookups and refused proposals per session, so a looping agent cannot grow the journal without end.
    pub(crate) session_requests: std::sync::Mutex<std::collections::HashMap<Uuid, u16>>,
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
            dir: root,
            path,
            items: Mutex::new(items),
            session_requests: Default::default(),
        })
    }

    async fn save(&self, items: &[Project]) -> Result<()> {
        atomic_write(&self.path, &serde_json::to_vec(items)?).await
    }

    pub async fn list(&self) -> Vec<Project> {
        let mut v = self.items.lock().await.clone();
        v.sort_by_key(|p| p.name.to_lowercase());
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
        let settings = spec.settings();
        let mut p = Project {
            id: Uuid::new_v4(),
            name: spec.name,
            description: spec.description,
            owner: spec.owner,
            agents: spec.agents,
            steward: spec.steward,
            budget: spec.budget,
            members: spec.members.unwrap_or_default(),
            preferred_models: Vec::new(),
            branch_strategy: String::new(),
            allowed_tools: None,
            used_tool_calls: 0,
            window_start: now,
            alerted: 0,
            created_at: now,
            updated_at: now,
        };
        p.apply(settings);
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
        let settings = spec.settings();
        let budget_changed = p.budget != spec.budget;
        p.name = spec.name;
        p.description = spec.description;
        p.owner = spec.owner;
        p.agents = spec.agents;
        p.steward = spec.steward;
        p.budget = spec.budget;
        if let Some(members) = spec.members {
            p.members = members;
        }
        p.apply(settings);
        p.updated_at = now;
        if budget_changed {
            p.used_tool_calls = 0;
            p.alerted = 0;
            p.window_start = now;
        }
        let out = p.clone();
        self.save(&items).await.map_err(|e| e.to_string())?;
        Ok(Some(out))
    }

    /// Change one project under the lock, so two changes cannot overwrite each other. `Ok(None)`: no such project.
    async fn change(
        &self,
        id: Uuid,
        now: DateTime<Utc>,
        edit: impl FnOnce(&mut Project) -> Result<(), String>,
    ) -> Result<Option<Project>, String> {
        let mut items = self.items.lock().await;
        let Some(at) = items.iter().position(|p| p.id == id) else {
            return Ok(None);
        };
        let mut changed = items[at].clone();
        edit(&mut changed)?;
        changed.updated_at = now;
        items[at] = changed.clone();
        self.save(&items).await.map_err(|e| e.to_string())?;
        Ok(Some(changed))
    }

    /// Add a member or change their role.
    pub async fn set_member(
        &self,
        id: Uuid,
        member: Member,
        now: DateTime<Utc>,
    ) -> Result<Option<Project>, String> {
        self.change(id, now, |p| {
            if p.owner == member.user_id {
                return Err("the owner is always a member".into());
            }
            let full = p.members.len() >= MAX_MEMBERS;
            match p.members.iter_mut().find(|m| m.user_id == member.user_id) {
                Some(m) => m.role = member.role,
                None if full => return Err(format!("a project has at most {MAX_MEMBERS} members")),
                None => p.members.push(member),
            }
            Ok(())
        })
        .await
    }

    pub async fn remove_member(
        &self,
        id: Uuid,
        user: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<Project>, String> {
        self.change(id, now, |p| {
            let before = p.members.len();
            p.members.retain(|m| m.user_id != user);
            if p.members.len() == before {
                return Err(format!("'{user}' is not a member of this project"));
            }
            Ok(())
        })
        .await
    }

    pub async fn set_settings(
        &self,
        id: Uuid,
        settings: Settings,
        now: DateTime<Utc>,
    ) -> Result<Option<Project>, String> {
        self.change(id, now, |p| {
            p.apply(settings);
            Ok(())
        })
        .await
    }

    /// The projects whose tool limit binds a session: those recorded at admission and the agent's own now.
    pub async fn tool_refusal(
        &self,
        recorded: &[Uuid],
        agent: &str,
        server: &str,
        tool: &str,
    ) -> Option<String> {
        self.items
            .lock()
            .await
            .iter()
            .filter(|p| recorded.contains(&p.id) || p.agents.iter().any(|a| a == agent))
            .find(|p| !p.allows_tool(server, tool))
            .map(|p| {
                format!(
                    "project '{}' does not allow the tool {server}/{tool}",
                    p.name
                )
            })
    }

    pub async fn delete(&self, id: Uuid) -> Result<bool> {
        let mut items = self.items.lock().await;
        let before = items.len();
        items.retain(|p| p.id != id);
        let removed = items.len() != before;
        if removed {
            self.save(&items).await?;
            self.delete_context(id).await?;
        }
        Ok(removed)
    }

    /// Charge `n` calls to the agent's project. An agent with no project, or a project with no budget, is never refused.
    /// `Ok(Some(..))` means this charge took the budget past an alert level (80% or 100%) for the first time in the window.
    pub async fn charge(
        &self,
        agent: &str,
        n: u64,
        now: DateTime<Utc>,
    ) -> Result<Option<Crossed>, Refused> {
        let mut items = self.items.lock().await;
        let Some(p) = items
            .iter_mut()
            .find(|p| p.agents.iter().any(|a| a == agent))
        else {
            return Ok(None);
        };
        p.roll(now);
        let Some(limit) = p.budget.as_ref().map(|b| b.max_tool_calls) else {
            return Ok(None);
        };
        if p.used_tool_calls.saturating_add(n) > limit {
            let crossed = (p.alerted < 100).then(|| {
                p.alerted = 100;
                Box::new(Crossed {
                    project: p.name.clone(),
                    project_id: p.id,
                    owner: p.owner.clone(),
                    level: 100,
                    used: p.used_tool_calls,
                    limit,
                })
            });
            let refused = Refused {
                project: p.name.clone(),
                limit,
                used: p.used_tool_calls,
                crossed,
            };
            if refused.crossed.is_some() {
                let _ = self.save(&items).await;
            }
            return Err(refused);
        }
        p.used_tool_calls += n;
        let crossed = p.crossing();
        if let Err(error) = self.save(&items).await {
            // The charge stands in memory; failing to write must not let calls through unmetered, nor stop the agent.
            tracing::error!(%error, "project usage was not saved");
        }
        Ok(crossed)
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
            json!({"project_id": p.id, "owner": p.owner, "agents": p.agents, "steward": p.steward, "budget": p.budget, "members": p.members,
                   "preferred_models": p.preferred_models, "branch_strategy": p.branch_strategy, "allowed_tools": p.allowed_tools}),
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

/// `PUT /v1/projects/{id}/members/{user}`: add a member or change their role.
pub(crate) async fn put_member(
    State(state): State<Arc<AppState>>,
    Path((id, user)): Path<(Uuid, String)>,
    Json(req): Json<MemberRequest>,
) -> ApiResult<Json<Value>> {
    crate::model::validate_user_id(&user)
        .map_err(|e| ApiError::bad_request(format!("member: {e}")))?;
    let now = Utc::now();
    let member = Member {
        user_id: user,
        role: req.role,
    };
    let p = state.store.projects.set_member(id, member, now).await;
    changed(&state, p, now).await
}

/// `DELETE /v1/projects/{id}/members/{user}`. A running session keeps what it was given; see [`crate::project_context`].
pub(crate) async fn delete_member(
    State(state): State<Arc<AppState>>,
    Path((id, user)): Path<(Uuid, String)>,
) -> ApiResult<Json<Value>> {
    let now = Utc::now();
    let p = state.store.projects.remove_member(id, &user, now).await;
    changed(&state, p, now).await
}

/// `PATCH /v1/projects/{id}`: preferred models, branch strategy and the tool limit, without replacing the project.
pub(crate) async fn patch_project(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Json(req): Json<Settings>,
) -> ApiResult<Json<Value>> {
    let settings = validate_settings(&req).map_err(ApiError::bad_request)?;
    let now = Utc::now();
    let p = state.store.projects.set_settings(id, settings, now).await;
    changed(&state, p, now).await
}

async fn changed(
    state: &AppState,
    result: Result<Option<Project>, String>,
    now: DateTime<Utc>,
) -> ApiResult<Json<Value>> {
    let p = result
        .map_err(ApiError::conflict)?
        .ok_or_else(|| ApiError::not_found("project not found"))?;
    journal(state, "updated", &p).await;
    Ok(Json(p.view(now)))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemberRequest {
    #[serde(default)]
    role: Role,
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
                used: 3,
                // the third call already took the budget to 100%, so that alert went out then
                crossed: None,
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
    async fn the_budget_alerts_once_at_80_and_once_at_100() {
        let (s, _d) = store().await;
        let now = Utc::now();
        s.create(spec(json!({"budget": {"max_tool_calls": 10}})), now)
            .await
            .unwrap();
        let levels = |c: Option<Crossed>| c.map(|c| (c.level, c.used, c.limit));
        for _ in 0..7 {
            assert_eq!(levels(s.charge("triage", 1, now).await.unwrap()), None);
        }
        assert_eq!(
            levels(s.charge("triage", 1, now).await.unwrap()),
            Some((80, 8, 10))
        );
        assert_eq!(
            levels(s.charge("triage", 1, now).await.unwrap()),
            None,
            "80 is sent once"
        );
        assert_eq!(
            levels(s.charge("triage", 1, now).await.unwrap()),
            Some((100, 10, 10))
        );
        let refused = s.charge("triage", 1, now).await.unwrap_err();
        assert_eq!(refused.crossed, None, "100 is sent once");
    }

    #[tokio::test]
    async fn one_big_charge_alerts_at_the_highest_level_and_a_refusal_alerts_if_100_was_never_hit()
    {
        let (s, _d) = store().await;
        let now = Utc::now();
        s.create(spec(json!({"budget": {"max_tool_calls": 10}})), now)
            .await
            .unwrap();
        let c = s.charge("triage", 9, now).await.unwrap().unwrap();
        assert_eq!(
            (c.level, c.project.as_str(), c.owner.as_str()),
            (80, "Support", "ana")
        );
        // 9 used of 10: asking for 2 does not fit, and 100 was not reached by a charge, so the refusal carries the alert.
        let refused = s.charge("triage", 2, now).await.unwrap_err();
        assert_eq!(refused.crossed.as_ref().map(|c| c.level), Some(100));
        assert!(s
            .charge("triage", 2, now)
            .await
            .unwrap_err()
            .crossed
            .is_none());
    }

    #[tokio::test]
    async fn the_alerts_come_back_after_a_daily_reset_and_a_changed_budget() {
        let (s, _d) = store().await;
        let now = Utc::now();
        s.create(
            spec(json!({"budget": {"max_tool_calls": 5, "resets": "daily"}})),
            now,
        )
        .await
        .unwrap();
        assert_eq!(
            s.charge("triage", 5, now).await.unwrap().map(|c| c.level),
            Some(100)
        );
        let tomorrow = now + chrono::Duration::days(1);
        assert_eq!(
            s.charge("triage", 5, tomorrow)
                .await
                .unwrap()
                .map(|c| c.level),
            Some(100)
        );
        let p = s.list().await.remove(0);
        s.replace(
            p.id,
            spec(json!({"budget": {"max_tool_calls": 100}})),
            tomorrow,
        )
        .await
        .unwrap();
        assert_eq!(s.project_of("triage").await.unwrap().alerted, 0);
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

// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Multi-agent teams.
//!
//! A team is a named set of roles (planner, coder, reviewer, tester, ...) that
//! collaborate on a Project. Each role still runs in its own sealed session;
//! the team coordinates handoffs and shares the project context.

use crate::projects::Project;
use crate::{
    app::{ApiError, ApiResult},
    authz::Principal,
    AppState,
};
use std::sync::Arc;
use axum::{
    extract::{Extension, Path, State},
    http::StatusCode,
    Json,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use tokio::sync::RwLock;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TeamRole {
    Planner,
    Coder,
    Reviewer,
    Tester,
    Custom(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TeamMember {
    pub role: TeamRole,
    pub agent_name: String,
    #[serde(default)]
    pub agent_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Team {
    pub id: Uuid,
    pub name: String,
    pub project_id: Uuid,
    pub members: Vec<TeamMember>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

pub struct TeamStore {
    root: PathBuf,
    teams: Arc<RwLock<HashMap<Uuid, Team>>>,
}

impl TeamStore {
    pub async fn open(root: impl AsRef<std::path::Path>) -> anyhow::Result<Self> {
        let root = root.as_ref().to_path_buf();
        tokio::fs::create_dir_all(&root).await?;
        let mut teams = HashMap::new();
        let mut rd = tokio::fs::read_dir(&root).await?;
        while let Some(entry) = rd.next_entry().await? {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("json") {
                if let Ok(content) = tokio::fs::read_to_string(&path).await {
                    if let Ok(t) = serde_json::from_str::<Team>(&content) {
                        teams.insert(t.id, t);
                    }
                }
            }
        }
        Ok(Self {
            root,
            teams: Arc::new(RwLock::new(teams)),
        })
    }

    async fn persist(&self, team: &Team) -> anyhow::Result<()> {
        let path = self.root.join(format!("{}.json", team.id));
        let content = serde_json::to_string_pretty(team)?;
        tokio::fs::write(path, content).await?;
        Ok(())
    }

    pub async fn create(
        &self,
        name: String,
        project_id: Uuid,
        members: Vec<TeamMember>,
    ) -> anyhow::Result<Team> {
        let now = Utc::now();
        let team = Team {
            id: Uuid::new_v4(),
            name,
            project_id,
            members,
            created_at: now,
            updated_at: now,
        };
        self.persist(&team).await?;
        self.teams.write().await.insert(team.id, team.clone());
        Ok(team)
    }

    pub async fn get(&self, id: Uuid) -> Option<Team> {
        self.teams.read().await.get(&id).cloned()
    }

    pub async fn list_for_project(&self, project_id: Uuid) -> Vec<Team> {
        let guard = self.teams.read().await;
        guard
            .values()
            .filter(|t| t.project_id == project_id)
            .cloned()
            .collect()
    }
}

/// Launch one sealed session per team member for a shared goal.
/// Each session receives the project rules plus a role-specific instruction.
/// Returns the list of created session IDs.
pub async fn start_team_run(
    state: &Arc<AppState>,
    team: &Team,
    project: &Project,
    goal: &str,
) -> anyhow::Result<Vec<Uuid>> {
    use crate::model::{CreateSessionRequest, SessionStartPolicy};
    use serde_json::json;

    let mut session_ids = Vec::new();
    for member in &team.members {
        let role_prompt = match &member.role {
            TeamRole::Planner => format!("You are the Planner. Break the goal into steps and produce a plan. Goal: {goal}"),
            TeamRole::Coder => format!("You are the Coder. Implement the plan for this goal. Goal: {goal}"),
            TeamRole::Reviewer => format!("You are the Reviewer. Review the changes for this goal. Goal: {goal}"),
            TeamRole::Tester => format!("You are the Tester. Write and run tests for this goal. Goal: {goal}"),
            TeamRole::Custom(name) => format!("You are the {name}. Work on this goal: {goal}"),
        };

        let mut input = json!({
            "goal": goal,
            "role": format!("{:?}", member.role),
            "role_prompt": role_prompt,
            "team_id": team.id,
            "project_id": project.id,
        });
        if let Some(rules) = &project.rules {
            if let Some(obj) = input.as_object_mut() {
                obj.insert("project_rules".to_string(), json!(rules));
            }
        }

        let req = CreateSessionRequest {
            agent: member.agent_name.clone(),
            input,
            ttl_seconds: None,
            request_id: Some(format!("team-{}-{}", team.id, member.agent_name)),
            start_policy: SessionStartPolicy::default(),
            parent_session_id: None,
            user_id: None,
            project_id: Some(project.id),
        };

        match crate::app::create_session_for(state.clone(), req, None, false).await {
            Ok((_, view)) => session_ids.push(view.0.id),
            Err(e) => {
                tracing::warn!("failed to start session for role {:?}: {:?}", member.role, e);
                // Continue with other members; caller can inspect the partial result.
            }
        }
    }
    Ok(session_ids)
}


#[derive(Debug, Clone, Deserialize)]
pub struct CreateTeamRequest {
    pub name: String,
    pub project_id: Uuid,
    pub members: Vec<TeamMember>,
}

pub async fn list_teams(
    State(state): State<Arc<AppState>>,
    Extension(_principal): Extension<Principal>,
    Path(project_id): Path<Uuid>,
) -> ApiResult<Json<Vec<Team>>> {
    let teams = state.store.teams.list_for_project(project_id).await;
    Ok(Json(teams))
}

pub async fn create_team(
    State(state): State<Arc<AppState>>,
    Extension(_principal): Extension<Principal>,
    Json(req): Json<CreateTeamRequest>,
) -> ApiResult<(StatusCode, Json<Team>)> {
    if req.name.trim().is_empty() {
        return Err(ApiError::bad_request("name required"));
    }
    // Ensure project exists
    if state.store.projects.get(req.project_id).await.is_none() {
        return Err(ApiError::not_found("project not found"));
    }
    let team = state
        .store
        .teams
        .create(req.name, req.project_id, req.members)
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?;
    Ok((StatusCode::CREATED, Json(team)))
}

pub async fn get_team(
    State(state): State<Arc<AppState>>,
    Extension(_principal): Extension<Principal>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Team>> {
    let team = state
        .store
        .teams
        .get(id)
        .await
        .ok_or_else(|| ApiError::not_found("team not found"))?;
    Ok(Json(team))
}

#[derive(Debug, Clone, Deserialize)]
pub struct StartTeamRunRequest {
    pub goal: String,
}

pub async fn start_team_run_route(
    State(state): State<Arc<AppState>>,
    Extension(_principal): Extension<Principal>,
    Path(id): Path<Uuid>,
    Json(req): Json<StartTeamRunRequest>,
) -> ApiResult<Json<Vec<Uuid>>> {
    let team = state
        .store
        .teams
        .get(id)
        .await
        .ok_or_else(|| ApiError::not_found("team not found"))?;
    let project = state
        .store
        .projects
        .get(team.project_id)
        .await
        .ok_or_else(|| ApiError::not_found("project not found"))?;
    let sessions = start_team_run(&state, &team, &project, &req.goal)
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?;
    Ok(Json(sessions))
}

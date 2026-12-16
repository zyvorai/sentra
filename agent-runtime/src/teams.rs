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

/// Placeholder for future team run orchestration.
/// For now this just records that a team was asked to work on a goal.
pub async fn start_team_run(
    _team: &Team,
    _project: &Project,
    _goal: &str,
) -> anyhow::Result<Uuid> {
    // TODO: create coordinated sessions for each member, share project context,
    // and drive handoffs. Returns a synthetic run id for now.
    Ok(Uuid::new_v4())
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

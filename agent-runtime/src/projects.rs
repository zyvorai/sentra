// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Persistent Project / Workspace context.
//!
//! Long-lived objects that hold rules, memory references, preferred models,
//! budgets, allowed tools and branch strategy across many ephemeral sealed
//! sessions. Project state lives on the host; sessions remain sealed.

use crate::{
    app::{ApiError, ApiResult},
    authz::{self, Principal},
    AppState,
};
use axum::{
    extract::{Extension, Path, State},
    http::StatusCode,
    Json,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::RwLock;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProjectStatus {
    Active,
    Archived,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: Uuid,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub owner: String,
    #[serde(default)]
    pub status: ProjectStatus,
    /// Free-form rules / system prompt fragment injected into sessions.
    #[serde(default)]
    pub rules: Option<String>,
    /// Preferred model or endpoint name.
    #[serde(default)]
    pub preferred_model: Option<String>,
    /// Monthly or per-project budget in micro-dollars (or whatever unit usage uses).
    #[serde(default)]
    pub budget_micros: Option<i64>,
    /// Allowed skill / tool names.
    #[serde(default)]
    pub allowed_skills: Vec<String>,
    /// Git branch strategy hint (e.g. "feature/*", "main").
    #[serde(default)]
    pub branch_strategy: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl Default for ProjectStatus {
    fn default() -> Self {
        ProjectStatus::Active
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateProjectRequest {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub rules: Option<String>,
    #[serde(default)]
    pub preferred_model: Option<String>,
    #[serde(default)]
    pub budget_micros: Option<i64>,
    #[serde(default)]
    pub allowed_skills: Vec<String>,
    #[serde(default)]
    pub branch_strategy: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateProjectRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub status: Option<ProjectStatus>,
    #[serde(default)]
    pub rules: Option<String>,
    #[serde(default)]
    pub preferred_model: Option<String>,
    #[serde(default)]
    pub budget_micros: Option<i64>,
    #[serde(default)]
    pub allowed_skills: Option<Vec<String>>,
    #[serde(default)]
    pub branch_strategy: Option<String>,
}

pub struct ProjectStore {
    root: PathBuf,
    projects: Arc<RwLock<HashMap<Uuid, Project>>>,
}

impl ProjectStore {
    pub async fn open(root: impl AsRef<std::path::Path>) -> anyhow::Result<Self> {
        let root = root.as_ref().to_path_buf();
        tokio::fs::create_dir_all(&root).await?;
        let mut projects = HashMap::new();
        let mut rd = tokio::fs::read_dir(&root).await?;
        while let Some(entry) = rd.next_entry().await? {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("json") {
                if let Ok(content) = tokio::fs::read_to_string(&path).await {
                    if let Ok(p) = serde_json::from_str::<Project>(&content) {
                        projects.insert(p.id, p);
                    }
                }
            }
        }
        Ok(Self {
            root,
            projects: Arc::new(RwLock::new(projects)),
        })
    }

    async fn persist(&self, project: &Project) -> anyhow::Result<()> {
        let path = self.root.join(format!("{}.json", project.id));
        let content = serde_json::to_string_pretty(project)?;
        tokio::fs::write(path, content).await?;
        Ok(())
    }

    pub async fn create(&self, owner: String, req: CreateProjectRequest) -> anyhow::Result<Project> {
        let now = Utc::now();
        let project = Project {
            id: Uuid::new_v4(),
            name: req.name,
            description: req.description,
            owner,
            status: ProjectStatus::Active,
            rules: req.rules,
            preferred_model: req.preferred_model,
            budget_micros: req.budget_micros,
            allowed_skills: req.allowed_skills,
            branch_strategy: req.branch_strategy,
            created_at: now,
            updated_at: now,
        };
        self.persist(&project).await?;
        self.projects.write().await.insert(project.id, project.clone());
        Ok(project)
    }

    pub async fn get(&self, id: Uuid) -> Option<Project> {
        self.projects.read().await.get(&id).cloned()
    }

    pub async fn list(&self) -> Vec<Project> {
        let guard = self.projects.read().await;
        let mut list: Vec<_> = guard.values().cloned().collect();
        list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        list
    }

    pub async fn update(&self, id: Uuid, req: UpdateProjectRequest) -> anyhow::Result<Option<Project>> {
        let mut guard = self.projects.write().await;
        if let Some(p) = guard.get_mut(&id) {
            if let Some(name) = req.name {
                p.name = name;
            }
            if let Some(desc) = req.description {
                p.description = Some(desc);
            }
            if let Some(status) = req.status {
                p.status = status;
            }
            if let Some(rules) = req.rules {
                p.rules = Some(rules);
            }
            if let Some(model) = req.preferred_model {
                p.preferred_model = Some(model);
            }
            if let Some(budget) = req.budget_micros {
                p.budget_micros = Some(budget);
            }
            if let Some(skills) = req.allowed_skills {
                p.allowed_skills = skills;
            }
            if let Some(strategy) = req.branch_strategy {
                p.branch_strategy = Some(strategy);
            }
            p.updated_at = Utc::now();
            let updated = p.clone();
            drop(guard);
            self.persist(&updated).await?;
            Ok(Some(updated))
        } else {
            Ok(None)
        }
    }

    pub async fn delete(&self, id: Uuid) -> anyhow::Result<bool> {
        let mut guard = self.projects.write().await;
        if guard.remove(&id).is_some() {
            drop(guard);
            let path = self.root.join(format!("{}.json", id));
            let _ = tokio::fs::remove_file(path).await;
            Ok(true)
        } else {
            Ok(false)
        }
    }
}

// HTTP handlers

pub async fn list_projects(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
) -> ApiResult<Json<Vec<Project>>> {
    
    let list = state.store.projects.list().await;
    // Simple owner filter for non-admins
    let filtered = if principal.is_operator() {
        list
    } else {
        list.into_iter().filter(|p| p.owner == principal.user().unwrap_or_default()).collect()
    };
    Ok(Json(filtered))
}

pub async fn create_project(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Json(req): Json<CreateProjectRequest>,
) -> ApiResult<(StatusCode, Json<Project>)> {
    
    if req.name.trim().is_empty() {
        return Err(ApiError::bad_request("name required"));
    }
    let project = state
        .store
        .projects
        .create(principal.user().unwrap_or_default().to_string(), req)
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?;
    Ok((StatusCode::CREATED, Json(project)))
}

pub async fn get_project(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Project>> {
    
    let project = state
        .store
        .projects
        .get(id)
        .await
        .ok_or_else(|| ApiError::not_found("project not found"))?;
    if !principal.is_operator() && project.owner != principal.user().unwrap_or_default() {
        return Err(ApiError::forbidden("not owner"));
    }
    Ok(Json(project))
}

pub async fn update_project(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateProjectRequest>,
) -> ApiResult<Json<Project>> {
    
    let existing = state
        .store
        .projects
        .get(id)
        .await
        .ok_or_else(|| ApiError::not_found("project not found"))?;
    if !principal.is_operator() && existing.owner != principal.user().unwrap_or_default() {
        return Err(ApiError::forbidden("not owner"));
    }
    let updated = state
        .store
        .projects
        .update(id, req)
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?
        .ok_or_else(|| ApiError::not_found("project not found"))?;
    Ok(Json(updated))
}

pub async fn delete_project(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    
    let existing = state
        .store
        .projects
        .get(id)
        .await
        .ok_or_else(|| ApiError::not_found("project not found"))?;
    if !principal.is_operator() && existing.owner != principal.user().unwrap_or_default() {
        return Err(ApiError::forbidden("not owner"));
    }
    let deleted = state
        .store
        .projects
        .delete(id)
        .await
        .map_err(|e| ApiError::internal(e.to_string()))?;
    if deleted {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found("project not found"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn project_crud_roundtrip() {
        let dir = tempdir().unwrap();
        let store = ProjectStore::open(dir.path()).await.unwrap();

        let req = CreateProjectRequest {
            name: "demo".into(),
            description: Some("test project".into()),
            rules: Some("be careful".into()),
            preferred_model: Some("claude".into()),
            budget_micros: Some(1_000_000),
            allowed_skills: vec!["git".into()],
            branch_strategy: Some("feature/*".into()),
        };

        let created = store.create("user1".into(), req).await.unwrap();
        assert_eq!(created.name, "demo");
        assert_eq!(created.owner, "user1");

        let fetched = store.get(created.id).await.unwrap();
        assert_eq!(fetched.rules.as_deref(), Some("be careful"));

        let list = store.list().await;
        assert_eq!(list.len(), 1);

        let update = UpdateProjectRequest {
            name: Some("demo-updated".into()),
            description: None,
            status: Some(ProjectStatus::Archived),
            rules: None,
            preferred_model: None,
            budget_micros: None,
            allowed_skills: None,
            branch_strategy: None,
        };
        let updated = store.update(created.id, update).await.unwrap().unwrap();
        assert_eq!(updated.name, "demo-updated");
        assert_eq!(updated.status, ProjectStatus::Archived);

        assert!(store.delete(created.id).await.unwrap());
        assert!(store.get(created.id).await.is_none());
    }
}

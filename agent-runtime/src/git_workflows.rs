// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Git-native agent workflows.
//!
//! Host-side operations that turn approved agent changesets into branches,
//! pull requests, review comments and status checks. The sandbox never holds
//! long-lived Git credentials; the host performs the Git host API calls.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitHostConfig {
    /// "github" | "gitlab" | "generic"
    pub provider: String,
    pub base_url: String,
    pub token_env: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PullRequestDraft {
    pub id: Uuid,
    pub session_id: Uuid,
    pub project_id: Option<Uuid>,
    pub title: String,
    pub body: String,
    pub head_branch: String,
    pub base_branch: String,
    pub status: String, // "draft" | "open" | "merged" | "closed"
    pub remote_url: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Create a pull request from an approved changeset.
/// Currently a stub that records the intent; real Git host calls come next.
pub async fn create_pull_request(
    session_id: Uuid,
    project_id: Option<Uuid>,
    title: String,
    body: String,
    head_branch: String,
    base_branch: String,
) -> anyhow::Result<PullRequestDraft> {
    let draft = PullRequestDraft {
        id: Uuid::new_v4(),
        session_id,
        project_id,
        title,
        body,
        head_branch,
        base_branch,
        status: "draft".into(),
        remote_url: None,
        created_at: Utc::now(),
    };
    // TODO: call GitHub/GitLab API using host credentials, push branch if needed,
    // and store the resulting PR URL in the audit log.
    tracing::info!(
        "recorded PR draft for session {} on {} -> {}",
        session_id,
        draft.head_branch,
        draft.base_branch
    );
    Ok(draft)
}

/// Post a review comment on an existing PR.
pub async fn post_review_comment(
    pr_id: Uuid,
    body: String,
    path: Option<String>,
    line: Option<u32>,
) -> anyhow::Result<()> {
    tracing::info!("recorded review comment on PR {}: {}", pr_id, body);
    let _ = (path, line);
    // TODO: Git host API call
    Ok(())
}

/// Update a status check (pending / success / failure).
pub async fn set_status_check(
    pr_id: Uuid,
    context: String,
    state: String,
    description: String,
) -> anyhow::Result<()> {
    tracing::info!(
        "recorded status check on PR {}: {} = {}",
        pr_id,
        context,
        state
    );
    let _ = description;
    // TODO: Git host API call
    Ok(())
}

use crate::{
    app::{ApiError, ApiResult},
    authz::Principal,
    AppState,
};
use axum::{
    extract::{Extension, State},
    http::StatusCode,
    Json,
};
use std::sync::Arc;

#[derive(Debug, Clone, Deserialize)]
pub struct CreatePrRequest {
    pub session_id: Uuid,
    pub project_id: Option<Uuid>,
    pub title: String,
    pub body: String,
    pub head_branch: String,
    pub base_branch: String,
}

pub async fn create_pr_route(
    State(_state): State<Arc<AppState>>,
    Extension(_principal): Extension<Principal>,
    Json(req): Json<CreatePrRequest>,
) -> ApiResult<(StatusCode, Json<PullRequestDraft>)> {
    let draft = create_pull_request(
        req.session_id,
        req.project_id,
        req.title,
        req.body,
        req.head_branch,
        req.base_branch,
    )
    .await
    .map_err(|e| ApiError::internal(e.to_string()))?;
    Ok((StatusCode::CREATED, Json(draft)))
}

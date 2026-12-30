// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Review comments an agent leaves on a pull request, posted by the host after a person has read them.
//!
//! * **Off by default.** Only a remote with `review_comments` takes them, and only from the agents it lists.
//! * **The agent proposes.** `POST /v1/git/review` on the broker, with the session's own capability, opens a
//!   `git-review` approval that shows every word. The Git token stays on the host.
//! * **A person decides.** Only the operator can approve: the comments are posted under the host's credential.
//! * **Comments only.** The review is always `COMMENT`: it can neither approve a pull request nor request changes.
//! * **What was shown is what is posted,** against the commit the pull request was at when the agent asked.

use crate::{
    app::ApiError,
    audit::AuditPhase,
    egress::MaybePeer,
    git_follow_up,
    git_publish::{self, Remote},
    model::{ApprovalKind, ApprovalRecord, ApprovalStatus},
    AppState,
};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex as StdMutex},
};
use tokio::sync::Mutex;
use uuid::Uuid;

/// Starts the hidden line that marks what this module posted, so a retry and `git_follow_up` can tell.
pub(crate) const MARKER: &str = "<!-- sentra-review:";
pub(crate) const MAX_BODY_BYTES: usize = 256 * 1024;
const MAX_SUMMARY: usize = 8_000;
const MAX_COMMENT: usize = 4_000;
const MAX_COMMENTS: usize = 20;
/// Reviews of one session waiting for a decision.
const MAX_PENDING: usize = 3;
/// Requests one session may make, refused ones included: each can cost a call to the Git host.
const MAX_REQUESTS: u32 = 30;

static RECORD: Mutex<()> = Mutex::const_new(());
static POST: Mutex<()> = Mutex::const_new(());
static REQUESTS: LazyLock<StdMutex<HashMap<Uuid, u32>>> = LazyLock::new(Default::default);

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Comment {
    path: String,
    line: u32,
    /// `RIGHT` (the new file, the default) or `LEFT` (the old one).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    side: Option<String>,
    body: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewRequest {
    remote: String,
    pull_number: u64,
    /// The review's summary.
    body: String,
    #[serde(default)]
    comments: Vec<Comment>,
}

/// What an approval will post, kept on the host.
#[derive(Debug, Serialize, Deserialize)]
struct Plan {
    session_id: Uuid,
    remote: String,
    api_url: String,
    repo: String,
    pull_number: u64,
    commit: String,
    body: String,
    comments: Vec<Comment>,
}

fn text_ok(text: &str, limit: usize) -> bool {
    !text.trim().is_empty()
        && text.len() <= limit
        && !text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\t' | '\r'))
}

fn check(req: &ReviewRequest) -> Result<(), &'static str> {
    if req.pull_number == 0 {
        return Err("pull_number must be a pull request's number");
    }
    if !text_ok(&req.body, MAX_SUMMARY) {
        return Err("body must be 1 to 8000 bytes of text");
    }
    if req.comments.len() > MAX_COMMENTS {
        return Err("at most 20 comments in one review");
    }
    for c in &req.comments {
        if c.path.is_empty()
            || c.path.len() > 500
            || c.path.chars().any(char::is_control)
            || c.path
                .split('/')
                .any(|p| p.is_empty() || p == "." || p == "..")
        {
            return Err("a comment's path must be a file path inside the repository");
        }
        if !(1..=1_000_000).contains(&c.line) {
            return Err("a comment's line must be 1 to 1000000");
        }
        if !matches!(c.side.as_deref(), None | Some("LEFT" | "RIGHT")) {
            return Err("a comment's side is LEFT or RIGHT");
        }
        if !text_ok(&c.body, MAX_COMMENT) {
            return Err("a comment's body must be 1 to 4000 bytes of text");
        }
    }
    let everything = std::iter::once(req.body.as_str())
        .chain(
            req.comments
                .iter()
                .flat_map(|c| [c.path.as_str(), c.body.as_str()]),
        )
        .collect::<Vec<_>>()
        .join("\n");
    if !crate::l7::scan(&everything).is_empty() {
        return Err("the review looks like it holds a secret");
    }
    Ok(())
}

/// The remote, when it takes reviews from `agent`.
async fn remote_for(state: &AppState, name: &str, agent: &str) -> Result<Option<Remote>> {
    Ok(git_publish::load_remote(state, name)
        .await?
        .filter(|r| r.review_comments && r.agents.iter().any(|a| a == agent)))
}

/// The pull request as the Git host has it now, if it is open.
async fn open_pull(state: &AppState, remote: &Remote, token: &str, number: u64) -> Result<Value> {
    let url = git_follow_up::address(remote, &["pulls", &number.to_string()])?;
    let pull = git_follow_up::get_json(state, url, token).await?;
    ensure!(pull["state"] == "open", "the pull request is not open");
    Ok(pull)
}

/// `POST /v1/git/review` on the broker: a running session asks to leave a review on a pull request.
pub(crate) async fn propose(
    State(state): State<Arc<AppState>>,
    MaybePeer(peer): MaybePeer,
    headers: HeaderMap,
    Json(request): Json<ReviewRequest>,
) -> Response {
    match handle(&state, &headers, peer, request).await {
        Ok(id) => (
            StatusCode::CREATED,
            Json(json!({"approval_id": id, "status": "pending"})),
        )
            .into_response(),
        Err((status, message)) => (status, Json(json!({ "error": message }))).into_response(),
    }
}

async fn handle(
    state: &AppState,
    headers: &HeaderMap,
    peer: Option<std::net::SocketAddr>,
    req: ReviewRequest,
) -> Result<Uuid, (StatusCode, String)> {
    let session = crate::egress::authenticate_session(state, headers).await?;
    crate::egress::require_session_source(state, &session, peer).await?;
    let refuse = |status: StatusCode, message: &str| (status, message.to_string());
    if session.agent_paused_reason.is_some()
        || state.store.halt.blocked(&session.agent).await.is_some()
    {
        return Err(refuse(StatusCode::LOCKED, "the agent is stopped"));
    }
    if session.shadow {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "a shadow session cannot post a review",
        ));
    }
    {
        let mut requests = REQUESTS.lock().unwrap_or_else(|e| e.into_inner());
        let count = requests.entry(session.id).or_default();
        if *count >= MAX_REQUESTS {
            return Err(refuse(
                StatusCode::TOO_MANY_REQUESTS,
                "this session has used up its review requests",
            ));
        }
        *count += 1;
    }
    check(&req).map_err(|why| refuse(StatusCode::BAD_REQUEST, why))?;
    // What is wrong on the host is logged there, not told to the agent.
    let unavailable = |error: anyhow::Error| {
        tracing::warn!(error = %format!("{error:#}"), session_id = %session.id, "a review could not be prepared");
        refuse(
            StatusCode::BAD_GATEWAY,
            "the pull request could not be read, or is not open",
        )
    };
    let remote = remote_for(state, &req.remote, &session.agent)
        .await
        .map_err(unavailable)?
        .ok_or_else(|| {
            refuse(
                StatusCode::NOT_FOUND,
                "no such remote takes review comments from this agent",
            )
        })?;
    let target = remote
        .pull_request
        .clone()
        .ok_or_else(|| unavailable(anyhow::anyhow!("no pull request api")))?;
    let token = git_publish::token(&remote)
        .and_then(|t| t.context("review comments need a token"))
        .map_err(unavailable)?;
    let pull = open_pull(state, &remote, &token, req.pull_number)
        .await
        .map_err(unavailable)?;
    let commit = pull["head"]["sha"]
        .as_str()
        .filter(|s| matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| unavailable(anyhow::anyhow!("no head commit")))?
        .to_string();

    let _guard = RECORD.lock().await;
    let waiting = state
        .store
        .approvals_of_session(session.id)
        .await
        .iter()
        .filter(|a| a.kind == ApprovalKind::GitReview && a.status == ApprovalStatus::Pending)
        .count();
    if waiting >= MAX_PENDING {
        return Err(refuse(
            StatusCode::TOO_MANY_REQUESTS,
            "too many reviews of this session are waiting for a person",
        ));
    }
    let plan = Plan {
        session_id: session.id,
        remote: remote.name.clone(),
        api_url: target.api_url.clone(),
        repo: target.repo.clone(),
        pull_number: req.pull_number,
        commit,
        body: req.body,
        comments: req.comments,
    };
    save(state, plan).await.map_err(|error| {
        tracing::error!(%error, "a review could not be recorded");
        refuse(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the review could not be recorded",
        )
    })
}

async fn save(state: &AppState, plan: Plan) -> Result<Uuid> {
    let id = Uuid::new_v4();
    let raw = serde_json::to_vec(&plan)?;
    let dir = git_publish::work_dir(state, id);
    tokio::fs::create_dir_all(&dir).await?;
    tokio::fs::write(dir.join("review.json"), &raw).await?;
    let what = format!("{}#{}", plan.repo, plan.pull_number);
    let lines: Vec<String> = plan
        .comments
        .iter()
        .map(|c| {
            let side = c.side.as_deref().unwrap_or("RIGHT");
            format!("{}:{} ({side})\n{}", c.path, c.line, c.body)
        })
        .collect();
    let mut fields = vec![
        json!({"label": "Pull request", "value": format!("{what} at {}", plan.commit)}),
        json!({"label": "Summary", "value": plan.body}),
    ];
    if !lines.is_empty() {
        fields.push(json!({"label": "Comments", "value": lines.join("\n\n")}));
    }
    fields.push(json!({"label": "Warning", "value":
        "The agent wrote this text. It is posted as shown, under the host's Git credential."}));
    let record = ApprovalRecord {
        id,
        session_id: plan.session_id,
        kind: ApprovalKind::GitReview,
        subject: Some(format!("{}#{}", plan.remote, plan.pull_number)),
        // The text stays out of the journal and webhooks; the digest ties it to this record.
        planned_action: Some(json!({
            "remote": plan.remote,
            "repo": plan.repo,
            "pull_number": plan.pull_number,
            "commit": plan.commit,
            "comments": plan.comments.len(),
            "digest": hex::encode(Sha256::digest(&raw)),
        })),
        prompt: format!(
            "Post a review with {} line comment(s) on {what}?",
            plan.comments.len()
        ),
        status: ApprovalStatus::Pending,
        comment: None,
        created_at: Utc::now(),
        decided_at: None,
        source_seq: None,
        broker_held: false,
        grant_scope: None,
        preview: Some(json!({"kind": "git review", "fields": fields})),
        apply_error: None,
        decided_by: None,
    };
    state.store.save_approval(record.clone()).await?;
    crate::app::audit_approval_planned(state, &record).await;
    Ok(id)
}

fn published(record: &ApprovalRecord) -> bool {
    record
        .planned_action
        .as_ref()
        .is_some_and(|p| p.get("result").is_some())
}

/// Whether `POST /approvals/{id}/retry-apply` may try to post this review again.
pub(crate) fn retryable(record: &ApprovalRecord) -> bool {
    record.kind == ApprovalKind::GitReview
        && record.status == ApprovalStatus::Approved
        && !published(record)
}

/// The review already posted for this approval, when an earlier answer was lost.
async fn posted(
    state: &AppState,
    remote: &Remote,
    token: &str,
    number: u64,
    marker: &str,
) -> Result<Option<String>> {
    let url = git_follow_up::address(remote, &["pulls", &number.to_string(), "reviews"])?;
    Ok(git_follow_up::listing(state, url, token, None)
        .await?
        .into_iter()
        .find(|r| r["body"].as_str().is_some_and(|b| b.contains(marker)))
        .map(|r| r["html_url"].as_str().unwrap_or_default().to_string()))
}

async fn run(state: &AppState, record: &ApprovalRecord) -> Result<Value> {
    let raw = tokio::fs::read(git_publish::work_dir(state, record.id).join("review.json"))
        .await
        .context("there is no prepared review for this approval")?;
    let pinned = record
        .planned_action
        .as_ref()
        .and_then(|p| p["digest"].as_str());
    ensure!(
        pinned == Some(hex::encode(Sha256::digest(&raw)).as_str()),
        "the prepared review does not match what was approved"
    );
    let plan: Plan = serde_json::from_slice(&raw)?;
    let session = state
        .store
        .get_session(record.session_id)
        .await
        .context("session not found")?;
    ensure!(
        plan.session_id == session.id,
        "the prepared review belongs to another session"
    );
    let remote = remote_for(state, &plan.remote, &session.agent)
        .await?
        .context("the remote no longer takes reviews from this agent")?;
    ensure!(
        remote
            .pull_request
            .as_ref()
            .is_some_and(|p| p.api_url == plan.api_url && p.repo == plan.repo),
        "the remote's configuration changed after this was prepared"
    );
    if let Some(why) = state.store.halt.blocked(&session.agent).await {
        anyhow::bail!("{why}");
    }
    let token = git_publish::token(&remote)?.context("review comments need a token")?;
    let marker = format!("{MARKER}{} -->", record.id.simple());
    if let Some(url) = posted(state, &remote, &token, plan.pull_number, &marker).await? {
        return Ok(json!({"review_url": url}));
    }
    open_pull(state, &remote, &token, plan.pull_number).await?;
    let comments: Vec<Value> = plan
        .comments
        .iter()
        .map(|c| {
            json!({"path": c.path, "line": c.line, "side": c.side.as_deref().unwrap_or("RIGHT"),
                "body": format!("{}\n\n{marker}", c.body)})
        })
        .collect();
    let url = git_follow_up::address(
        &remote,
        &["pulls", &plan.pull_number.to_string(), "reviews"],
    )?;
    let made = state
        .egress_http
        .post(url)
        .bearer_auth(&token)
        .header("accept", "application/vnd.github+json")
        .header("user-agent", "sentra-agent-runtime")
        .json(&json!({
            "commit_id": plan.commit,
            "event": "COMMENT",
            "body": format!("{}\n\n{marker}", plan.body),
            "comments": comments,
        }))
        .send()
        .await?;
    ensure!(
        made.status().is_success(),
        "the Git host answered {} when asked to post the review",
        made.status()
    );
    let made: Value = made.json().await?;
    Ok(json!({"review_url": made["html_url"]}))
}

async fn journal(state: &AppState, record: &ApprovalRecord, outcome: &Result<Value>) {
    let mut detail = record.planned_action.clone().unwrap_or_default();
    detail["approval_id"] = json!(record.id);
    let phase = match outcome {
        Ok(result) => {
            detail["result"] = result.clone();
            AuditPhase::Performed
        }
        Err(e) => {
            detail["error"] = json!(format!("{e:#}"));
            AuditPhase::Failed
        }
    };
    git_publish::audit(
        state,
        record.session_id,
        phase,
        "git.review",
        record.subject.clone(),
        detail,
    )
    .await;
}

/// Carry out a decided `git-review` approval. Returns the record with its result.
pub(crate) async fn settle(
    state: &AppState,
    record: &ApprovalRecord,
) -> Result<ApprovalRecord, ApiError> {
    let _guard = POST.lock().await;
    let record = state
        .store
        .get_approval(record.id)
        .await
        .ok_or_else(|| ApiError::not_found("approval not found"))?;
    let dir = git_publish::work_dir(state, record.id);
    if record.status != ApprovalStatus::Approved {
        git_publish::discard(&dir).await;
        return Ok(record);
    }
    if published(&record) {
        return Ok(record);
    }
    let outcome = run(state, &record).await;
    journal(state, &record, &outcome).await;
    match outcome {
        Ok(result) => {
            let updated = state
                .store
                .set_publish_result(record.id, result)
                .await
                .map_err(ApiError::internal)?
                .unwrap_or(record);
            git_publish::discard(&dir).await;
            Ok(updated)
        }
        Err(e) => {
            let why = format!("{e:#}");
            if let Err(error) = state.store.set_apply_error(record.id, why.clone()).await {
                tracing::error!(%error, approval_id = %record.id, "failed to record the review error");
            }
            Err(ApiError::bad_gateway(format!(
                "your decision is recorded, but the review was not posted: {why}"
            )))
        }
    }
}

// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

use crate::{
    audit::AuditPhase,
    authz::{self, Principal, Scope, UserRoute},
    model::{
        ApprovalKind, ApprovalRecord, ApprovalStatus, CreateApprovalRequest, CreateSessionRequest,
        DecideApprovalRequest, DelegateRequest, DeployAgentRequest, EventsQuery,
        GuestEventsResponse, GuestStatusResponse, SessionRecord, SessionStartMode,
        SessionStartPolicy, SessionStatus, SessionView, SteerRequest, WarmPoolReconcileResult,
        WarmPoolView, MAX_EGRESS_APPROVAL_SECONDS, MIN_EGRESS_APPROVAL_SECONDS,
    },
    pool, AppState,
};
use anyhow::{Context, Result};
use axum::{
    body::Bytes,
    extract::{Extension, Path, Query, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use chrono::Utc;
use reqwest::Method;
use serde_json::{json, Value};
use std::{collections::HashMap, convert::Infallible, sync::Arc, time::Duration};
use uuid::Uuid;

pub(crate) const WORKER: &[u8] = include_bytes!("worker.mjs");
pub(crate) const HARNESS: &[u8] = include_bytes!("harness.mjs");

/// Upper bound on how long a single FluxVM resume/create call may run while
/// holding a session's per-agent creation lock. Strictly less than the
/// FluxVm HTTP client's own 180s request timeout, so this fires first and
/// deterministically: a hung FluxVM call becomes a bounded, lock-releasing
/// error instead of blocking every future session creation for that agent
/// until the process is restarted.
const SANDBOX_START_TIMEOUT: Duration = Duration::from_secs(120);

/// Upper bound on a single guest_request() call inside provision_guest's
/// health-check retry loop (and the final /run call). Shorter than
/// FluxVmClient's own 180s reqwest timeout, for the same reason
/// SANDBOX_START_TIMEOUT is shorter than it: a single stuck call must not be
/// able to block the retry loop past its own guest_start_timeout_secs
/// deadline, which is only ever checked *between* attempts.
const HEALTH_CHECK_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(15);

/// Create a fresh sandbox for a session, attaching the agent's home volume if
/// it has one. A volume that is still attached elsewhere is a conflict (the
/// caller can retry once the other session ends), not a gateway failure.
/// A `user_id` must be well formed, and is mandatory when the agent's home
/// volume is per user (otherwise every user would share one volume).
pub(crate) fn check_session_user(
    agent: &crate::model::AgentRecord,
    user_id: Option<&str>,
) -> ApiResult<()> {
    if let Some(user) = user_id {
        crate::model::validate_user_id(user).map_err(ApiError::bad_request)?;
    }
    if agent
        .manifest
        .home_volume
        .as_ref()
        .is_some_and(|v| v.per_user)
        && user_id.is_none()
    {
        return Err(ApiError::bad_request(
            "this agent's home volume is per user: user_id is required",
        ));
    }
    Ok(())
}

async fn create_cold_sandbox(
    state: &AppState,
    agent: &crate::model::AgentRecord,
    session_id: Uuid,
    user_id: Option<&str>,
) -> ApiResult<crate::fluxvm::SandboxRecord> {
    let name = format!("agent-{}", &session_id.simple().to_string()[..12]);
    let volumes: Vec<crate::fluxvm::SandboxVolume> = agent
        .manifest
        .home_volume
        .iter()
        .filter_map(|v| {
            Some(crate::fluxvm::SandboxVolume {
                name: agent.manifest.home_volume_for(&agent.name, user_id)?,
                guest_path: v.guest_path.clone(),
            })
        })
        .collect();
    let sandbox = with_start_timeout(state.fluxvm.create_sandbox(
        name,
        &agent.manifest.template,
        None,
        agent.manifest.runtime_port,
        &crate::fluxvm::SandboxOptions {
            volumes: &volumes,
            resources: agent.manifest.resources,
            confidential: agent.manifest.confidential,
            security_profile: state.config.security_profile.as_deref(),
            gpus: agent.manifest.gpus,
        },
    ))
    .await
    .map_err(|error| {
        if !volumes.is_empty() && error.to_string().contains("already attached") {
            ApiError::conflict("the agent's home volume is attached to another sandbox")
        } else if error.to_string().contains("GPU(s) requested") {
            // FluxVM had fewer free GPUs than the agent needs: try again later.
            ApiError::unavailable(format!("no GPU is free for this agent: {error}"))
        } else {
            ApiError::bad_gateway(error)
        }
    })?;
    check_confidential(state, agent, &sandbox).await?;
    check_gpus(state, agent, &sandbox, session_id).await?;
    Ok(sandbox)
}

/// Enforce `gpus` on a freshly created sandbox. An older FluxVM ignores the request and would
/// start a CPU-only cell for an agent that needs a GPU, so a record with fewer devices than asked
/// for is refused and the sandbox deleted. The devices FluxVM assigned are journaled.
async fn check_gpus(
    state: &AppState,
    agent: &crate::model::AgentRecord,
    sandbox: &crate::fluxvm::SandboxRecord,
    session_id: Uuid,
) -> ApiResult<()> {
    let Some(wanted) = agent.manifest.gpus else {
        return Ok(());
    };
    let devices: Vec<String> = sandbox
        .request
        .as_ref()
        .map(|r| r.vfio_devices.clone())
        .unwrap_or_default();
    if devices.len() < usize::from(wanted) {
        let _ = state.fluxvm.delete(sandbox.id).await;
        return Err(ApiError::bad_gateway(format!(
            "this agent needs {wanted} GPU(s) but FluxVM assigned {}; the cell was deleted (does FluxVM support `gpus`?)",
            devices.len()
        )));
    }
    let _ = state
        .store
        .audit
        .append(
            Some(session_id),
            AuditPhase::Performed,
            "merion.cell.gpus",
            Some(agent.name.clone()),
            json!({"devices": devices}),
        )
        .await;
    Ok(())
}

/// Enforce `confidential: required` on a freshly created sandbox. FluxVM refuses
/// a required launch it cannot do; this also refuses when an older FluxVM ignored
/// the request and reported nothing, and deletes the sandbox so it never runs
/// unprotected. `auto` accepts whatever happened and the outcome is recorded.
async fn check_confidential(
    state: &AppState,
    agent: &crate::model::AgentRecord,
    sandbox: &crate::fluxvm::SandboxRecord,
) -> ApiResult<()> {
    if agent.manifest.confidential != crate::model::Confidential::Required {
        return Ok(());
    }
    let active = sandbox.confidential.as_ref().is_some_and(|c| c.active);
    if active {
        return Ok(());
    }
    let reason = sandbox
        .confidential
        .as_ref()
        .map(|c| c.reason.clone())
        .unwrap_or_else(|| "FluxVM did not report a confidential status (too old?)".into());
    let _ = state.fluxvm.delete(sandbox.id).await;
    Err(ApiError::unavailable(format!(
        "confidential VM required but not active: {reason}"
    )))
}

async fn with_start_timeout<T>(
    fut: impl std::future::Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<T> {
    with_timeout(SANDBOX_START_TIMEOUT, fut).await
}

async fn with_timeout<T>(
    duration: Duration,
    fut: impl std::future::Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<T> {
    match tokio::time::timeout(duration, fut).await {
        Ok(result) => result,
        Err(_) => Err(anyhow::anyhow!(
            "FluxVM did not respond to a sandbox resume/create within {}s",
            duration.as_secs()
        )),
    }
}

#[derive(Debug)]
pub(crate) struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    pub(crate) fn message(&self) -> &str {
        &self.message
    }
    pub(crate) fn status(&self) -> StatusCode {
        self.status
    }
    pub(crate) fn bad_request(e: impl std::fmt::Display) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: e.to_string(),
        }
    }
    pub(crate) fn payload_too_large(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            message: message.into(),
        }
    }
    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            message: message.into(),
        }
    }
    pub(crate) fn conflict(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            message: message.into(),
        }
    }
    pub(crate) fn bad_gateway(e: impl std::fmt::Display) -> Self {
        Self {
            status: StatusCode::BAD_GATEWAY,
            message: e.to_string(),
        }
    }
    pub(crate) fn locked(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::LOCKED,
            message: message.into(),
        }
    }
    fn unavailable(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            message: message.into(),
        }
    }
    pub(crate) fn too_many(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            message: message.into(),
        }
    }
    pub(crate) fn unauthorized(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            message: message.into(),
        }
    }
    pub(crate) fn forbidden(e: impl std::fmt::Display) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            message: e.to_string(),
        }
    }
    pub(crate) fn internal(e: impl std::fmt::Display) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            message: e.to_string(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({"error": self.message}))).into_response()
    }
}

pub(crate) type ApiResult<T> = Result<T, ApiError>;

pub fn public_router(state: Arc<AppState>) -> Router {
    let protected = Router::new()
        .route("/v1/agents", get(list_agents).post(deploy_agent))
        .route("/v1/org", get(crate::org::org))
        .route("/v1/systems/deploy", post(crate::systems::deploy_system))
        .route(
            "/v1/templates/deploy",
            post(crate::templates::deploy_template),
        )
        .route("/v1/agents/{name}", get(get_agent).delete(retire_agent))
        .route("/v1/agents/{name}/versions", get(list_agent_versions))
        .route(
            "/v1/agents/{name}/versions/{version}/bom",
            get(crate::bom::get_bom),
        )
        .route("/v1/agents/{name}/promote", post(promote_agent))
        .route(
            "/v1/agents/{name}/release",
            get(crate::release::get_release),
        )
        .route(
            "/v1/alert-rules",
            get(crate::alerts::get_rules).put(crate::alerts::put_rules),
        )
        .route("/v1/alerts", get(crate::alerts::list_alerts))
        .route(
            "/v1/agents/{name}/canary",
            get(crate::canary::get_canary)
                .post(crate::canary::start_canary)
                .delete(crate::canary::end_canary),
        )
        .route(
            "/v1/agents/{name}/warm-pool",
            get(get_warm_pool).post(reconcile_warm_pool),
        )
        .route(
            "/v1/sessions",
            get(list_sessions).post(create_session_route),
        )
        .route("/v1/sessions/verified", post(create_verified_session))
        // AG-UI: a chat client's run becomes a Keep session (see agui.rs). It cannot approve or deny anything.
        .route("/v1/agui", post(crate::agui::agui_run))
        .route("/v1/sessions/{id}", get(get_session).delete(delete_session))
        .route("/v1/sessions/{id}/purge", post(purge_session))
        .route("/v1/sessions/{id}/steer", post(steer_session))
        .route("/v1/sessions/{id}/cancel", post(cancel_session))
        .route("/v1/sessions/{id}/untaint", post(untaint_session))
        .route("/v1/sessions/{id}/host-recover", post(host_recover_session))
        .route(
            "/v1/sessions/{id}/agent-pause",
            post(crate::browser::agent_pause),
        )
        .route(
            "/v1/sessions/{id}/agent-resume",
            post(crate::browser::agent_resume),
        )
        .route(
            "/v1/sessions/{id}/browser/view",
            get(crate::browser::browser_view),
        )
        .route(
            "/v1/sessions/{id}/browser/screenshot",
            get(crate::browser::browser_screenshot),
        )
        .route(
            "/v1/sessions/{id}/browser/screencast",
            get(crate::browser::browser_screencast),
        )
        .route(
            "/v1/sessions/{id}/terminal",
            get(crate::terminal::session_terminal),
        )
        .route(
            "/v1/sessions/{id}/browser/tool",
            post(crate::browser::browser_tool),
        )
        .route(
            "/v1/sessions/{id}/browser/fill-secret",
            post(crate::browser::browser_fill_secret),
        )
        .route(
            "/v1/sessions/{id}/browser/script",
            get(crate::browser::browse_script),
        )
        .route(
            "/v1/sessions/{id}/browser/checkout",
            get(crate::browser::browse_checkout),
        )
        .route(
            "/v1/sessions/{id}/browser/profile",
            get(crate::browser::profile_inspect),
        )
        .route(
            "/v1/sessions/{id}/browser/doctor",
            get(crate::browser::browser_doctor),
        )
        .route(
            "/v1/sessions/{id}/browser/{*path}",
            get(crate::browser::devtools),
        )
        .route(
            "/v1/workstations",
            get(crate::workstations::list_workstations),
        )
        .route(
            "/v1/workstations/{agent}/{user_id}",
            get(crate::workstations::get_workstation)
                .put(crate::workstations::put_workstation)
                .delete(crate::workstations::delete_workstation),
        )
        .route("/v1/sessions/{id}/hibernate", post(hibernate_session))
        .route("/v1/sessions/{id}/resume", post(resume_session))
        .route("/v1/sessions/{id}/fork", post(fork_session))
        .route("/v1/sessions/{id}/events", get(stream_events))
        .route("/v1/sessions/{id}/delegate", post(delegate_session))
        .route("/v1/sessions/{id}/ephemeral", post(crate::ephemeral::spawn))
        .route(
            "/v1/projects",
            get(crate::projects::list_projects).post(crate::projects::create_project),
        )
        .route(
            "/v1/projects/{id}",
            get(crate::projects::get_project)
                .put(crate::projects::replace_project)
                .patch(crate::projects::patch_project)
                .delete(crate::projects::delete_project),
        )
        .route(
            "/v1/projects/{id}/members/{user}",
            axum::routing::put(crate::projects::put_member).delete(crate::projects::delete_member),
        )
        .route(
            "/v1/schedules",
            get(crate::schedules::list_schedules).post(crate::schedules::create_schedule),
        )
        .route(
            "/v1/evals",
            get(crate::evals::list_evals).post(crate::evals::create_eval),
        )
        .route(
            "/v1/evals/{id}",
            axum::routing::delete(crate::evals::delete_eval).patch(crate::evals::patch_eval),
        )
        .route(
            "/v1/projects/{id}/team-runs",
            get(crate::team_runs::list_runs).post(crate::team_runs::create_run),
        )
        .route(
            "/v1/projects/{id}/team-runs/{run}",
            get(crate::team_runs::get_run),
        )
        .route(
            "/v1/projects/{id}/team-runs/{run}/approve",
            post(crate::team_runs::approve_gate),
        )
        .route(
            "/v1/projects/{id}/team-runs/{run}/reject",
            post(crate::team_runs::reject_gate),
        )
        .route(
            "/v1/projects/{id}/team-runs/{run}/cancel",
            post(crate::team_runs::cancel_run),
        )
        .route(
            "/v1/projects/{id}/team-runs/{run}/timeline",
            get(crate::team_runs::timeline),
        )
        .route(
            "/v1/project-memberships",
            get(crate::project_runs::memberships),
        )
        .route(
            "/v1/projects/{id}/runs",
            get(crate::project_runs::list_runs),
        )
        .route(
            "/v1/projects/{id}/runs/import",
            post(crate::project_runs::import_runs),
        )
        .route(
            "/v1/projects/{id}/context",
            get(crate::project_context::get_context).put(crate::project_context::put_rules),
        )
        .route(
            "/v1/projects/{id}/notes",
            post(crate::project_context::add_note),
        )
        .route(
            "/v1/projects/{id}/notes/{note}",
            axum::routing::delete(crate::project_context::delete_note),
        )
        .route(
            "/v1/projects/{id}/proposals/{proposal}/approve",
            post(crate::project_context::approve_proposal),
        )
        .route(
            "/v1/projects/{id}/proposals/{proposal}/reject",
            post(crate::project_context::reject_proposal),
        )
        .route("/v1/evals/{id}/run", post(crate::evals::start_eval_run))
        .route(
            "/v1/evals/{id}/revisions",
            get(crate::evals::list_revisions),
        )
        .route(
            "/v1/sessions/{id}/feedback",
            get(crate::feedback::get_feedback).post(crate::feedback::post_feedback),
        )
        .route("/v1/feedback", get(crate::feedback::list_feedback))
        .route(
            "/v1/sessions/{id}/save-as-eval",
            post(crate::feedback::save_as_eval),
        )
        .route(
            "/v1/halt",
            get(crate::halt::get_halt)
                .post(crate::halt::set_halt)
                .delete(crate::halt::clear_halt),
        )
        .route(
            "/v1/agents/{name}/pause",
            post(crate::halt::pause_agent).delete(crate::halt::resume_agent),
        )
        .route("/v1/eval-runs", get(crate::evals::list_eval_runs))
        .route(
            "/v1/schedules/{id}",
            axum::routing::delete(crate::schedules::delete_schedule),
        )
        .route(
            "/v1/webhooks",
            get(crate::schedules::list_webhooks).post(crate::schedules::create_webhook),
        )
        .route(
            "/v1/webhooks/{id}",
            axum::routing::delete(crate::schedules::delete_webhook),
        )
        .route(
            "/v1/loops",
            get(crate::schedules::list_loops).post(crate::schedules::create_loop),
        )
        .route(
            "/v1/loops/{id}",
            axum::routing::delete(crate::schedules::delete_loop),
        )
        .route(
            "/v1/goals",
            get(crate::goals::list_goals).post(crate::goals::create_goal_route),
        )
        .route(
            "/v1/goals/{id}",
            get(crate::goals::get_goal_route).patch(crate::goals::patch_goal_route),
        )
        .route("/v1/goals/{id}/advance", post(crate::goals::advance_step))
        .route(
            "/v1/goals/{id}/plan",
            post(crate::goal_plan::start_planning),
        )
        .route(
            "/v1/goals/{id}/plan/accept",
            post(crate::goal_plan::accept_plan),
        )
        .route(
            "/v1/goals/{id}/plan/reject",
            post(crate::goal_plan::reject_plan),
        )
        .route(
            "/v1/threads",
            get(crate::threads::list_threads).post(crate::threads::create_thread),
        )
        .route(
            "/v1/threads/{id}",
            get(crate::threads::get_thread).delete(crate::threads::delete_thread),
        )
        .route(
            "/v1/threads/{id}/messages",
            get(crate::threads::thread_messages),
        )
        .route(
            "/v1/memory",
            get(crate::memory::get_memory)
                .post(crate::memory::add_memory)
                .delete(crate::memory::forget_all),
        )
        .route(
            "/v1/memory/settings",
            axum::routing::put(crate::memory::put_settings),
        )
        .route(
            "/v1/memory/{id}",
            axum::routing::patch(crate::memory::patch_memory).delete(crate::memory::delete_memory),
        )
        .route(
            "/v1/memory/history",
            get(crate::memory::get_history).delete(crate::memory::clear_history),
        )
        .route(
            "/v1/memory/history/{seq}/undo",
            post(crate::memory::undo_change),
        )
        .route("/v1/knowledge/notes", get(crate::knowledge::list_notes))
        .route(
            "/v1/knowledge/note",
            get(crate::knowledge::get_note)
                .put(crate::knowledge::put_note)
                .delete(crate::knowledge::delete_note),
        )
        .route("/v1/knowledge/graph", get(crate::knowledge::get_graph))
        .route("/v1/knowledge/search", get(crate::knowledge::search_notes))
        .route("/v1/memory/{id}/accept", post(crate::memory::accept_memory))
        .route("/v1/memory/{id}/reject", post(crate::memory::reject_memory))
        .route("/v1/suggestions", get(crate::suggestions::list))
        .route(
            "/v1/suggestions/settings",
            axum::routing::put(crate::suggestions::put_settings),
        )
        .route(
            "/v1/suggestions/{id}/accept",
            post(crate::suggestions::accept),
        )
        .route(
            "/v1/suggestions/{id}/dismiss",
            post(crate::suggestions::dismiss),
        )
        .route("/v1/goals/{id}/browse", post(crate::goals::goal_browse))
        .route("/v1/merion/status", get(crate::demos::merion_status))
        // Pre-rename alias, kept so existing clients keep working.
        .route("/v1/keep/status", get(crate::demos::merion_status))
        .route(
            "/v1/demos",
            get(crate::demos::demo_list).post(crate::demos::demo_save),
        )
        .route(
            "/v1/demos/{id}",
            post(crate::demos::demo_run)
                .layer(axum::extract::DefaultBodyLimit::max(
                    crate::demos::MAX_BATCH_BYTES + 1024 * 1024,
                ))
                .delete(crate::demos::demo_delete),
        )
        .route("/v1/user-tokens", post(mint_user_token))
        .route("/v1/users/{id}/revoke-tokens", post(revoke_user_tokens))
        .route(
            "/v1/users/{id}/devices",
            get(list_devices).post(enroll_device),
        )
        .route(
            "/v1/users/{id}/devices/{device}",
            axum::routing::delete(remove_device),
        )
        .route(
            "/v1/users/{id}/changeset-policies",
            get(list_changeset_policies),
        )
        .route(
            "/v1/users/{id}/changeset-policies/{agent}",
            get(get_changeset_policy)
                .put(put_changeset_policy)
                .delete(delete_changeset_policy),
        )
        .route("/v1/mcp/servers", get(crate::mcp_gateway::list_servers))
        .route(
            "/v1/mcp/servers/{name}/dry-run",
            get(crate::mcp_gateway::dry_run_report),
        )
        .route(
            "/v1/mcp/servers/{name}/pins",
            get(crate::mcp_gateway::list_pins),
        )
        .route(
            "/v1/mcp/servers/{name}/pins/{tool}/approve",
            post(crate::mcp_gateway::approve_pin),
        )
        .route(
            "/v1/mcp/servers/{name}",
            get(crate::mcp_gateway::get_server)
                .put(crate::mcp_gateway::put_server)
                .delete(crate::mcp_gateway::delete_server),
        )
        .route("/v1/a2a-remotes", get(crate::a2a_client::list_remotes))
        .route(
            "/v1/a2a-remotes/{name}",
            get(crate::a2a_client::get_remote)
                .put(crate::a2a_client::put_remote)
                .delete(crate::a2a_client::delete_remote),
        )
        .route("/v1/usage", get(usage_route))
        .route("/v1/inbox", get(inbox))
        .route("/v1/receipts", get(crate::receipts::list_receipts))
        .route("/v1/connections", get(crate::connections::list_connections))
        .route(
            "/v1/connections/{name}",
            axum::routing::put(crate::connections::put_connection)
                .delete(crate::connections::delete_connection),
        )
        .route("/v1/whoami", get(whoami))
        .route("/v1/model-usage", get(crate::model_call::usage))
        .route("/v1/model-budgets", get(crate::model_call::budgets))
        .route("/v1/judge", get(crate::eval_judge::status))
        .route("/v1/data-policy", get(crate::data_policy::overview))
        .route("/v1/judge/test", post(crate::eval_judge::self_test))
        .route("/v1/model-grants", get(crate::model_call::list_grants))
        .route(
            "/v1/model-grants/{key}",
            axum::routing::delete(crate::model_call::revoke_grant),
        )
        .route(
            "/v1/triggers",
            get(crate::triggers::list_triggers).post(crate::triggers::create_trigger),
        )
        .route(
            "/v1/triggers/{id}",
            axum::routing::delete(crate::triggers::delete_trigger),
        )
        .route(
            "/v1/artifacts",
            get(crate::goals::list_artifacts).post(crate::goals::create_artifact),
        )
        .route("/v1/artifacts/{id}", get(crate::goals::get_artifact))
        .route(
            "/v1/artifacts/{a}/diff/{b}",
            get(crate::goals::diff_artifacts),
        )
        .route("/v1/approvals", get(list_approvals).post(create_approval))
        .route("/v1/approvals/{id}", post(decide_approval))
        .route("/v1/approvals/{id}/retry-apply", post(retry_apply))
        .route(
            "/v1/approvals/{id}/second-opinion",
            get(crate::second_opinion::get_opinion).post(crate::second_opinion::ask_opinion),
        )
        .route("/v1/sessions/{id}/speculate", post(speculate_session))
        .route(
            "/v1/sessions/{id}/changesets",
            get(crate::git_publish::list_publishable),
        )
        .route(
            "/v1/sessions/{id}/changesets/{cs}/publish",
            post(crate::git_publish::publish_changeset),
        )
        .route(
            "/v1/sessions/{id}/changesets/{cs}/restore",
            post(restore_changeset),
        )
        .route(
            "/v1/sessions/{id}/grants",
            post(create_session_grant)
                .get(list_session_grants)
                .delete(revoke_session_grants),
        )
        .route(
            "/v1/sessions/{id}/grants/{grant_id}",
            axum::routing::delete(revoke_session_grant),
        )
        .route("/v1/audit", get(list_audit))
        .route("/v1/export/audit", get(export_audit))
        .route(
            "/v1/agents/{name}/policy",
            get(get_agent_policy).put(put_agent_policy),
        )
        .route(
            "/v1/agents/{name}/policy-suggestions",
            get(get_policy_suggestions),
        )
        .route(
            "/v1/agents/{name}/binary-pins",
            get(list_binary_pins).delete(clear_binary_pins),
        )
        .route("/v1/sessions/{id}/cockpit", get(session_cockpit))
        .route("/v1/sessions/{id}/report", get(session_report))
        .route("/v1/sessions/{id}/recording", get(session_recording))
        .route("/v1/recordings/verify", post(verify_recording))
        .route("/v1/evidence", get(crate::evidence::get_evidence))
        .route("/v1/controls", get(crate::controls::get_controls))
        .route(
            "/v1/agents/{name}/shadow",
            post(crate::shadow::start_shadow),
        )
        .route(
            "/v1/agents/{name}/.well-known/agent-card.json",
            get(crate::a2a::card),
        )
        .route("/v1/a2a/{name}", post(crate::a2a::rpc))
        .route(
            "/v1/agents/{name}/identity-token",
            post(crate::identity::issue_token),
        )
        .route(
            "/v1/agents/{name}/identity-key",
            get(crate::identity::identity_key),
        )
        .route(
            "/v1/agents/{name}/redteam",
            post(crate::redteam::start_redteam),
        )
        .route(
            "/v1/agents/{name}/redteam-schedule",
            axum::routing::put(crate::redteam::set_schedule),
        )
        .route("/v1/redteam-schedule", get(crate::redteam::list_schedule))
        .route("/v1/redteam-runs", get(crate::redteam::list_redteam))
        .route("/v1/redteam-runs/{id}", get(crate::redteam::get_redteam))
        .route("/v1/shadow-runs", get(crate::shadow::list_shadow))
        .route("/v1/shadow-runs/{id}", get(crate::shadow::get_shadow))
        .route("/v1/export-tokens", post(mint_export_token))
        .route("/v1/vault/status", get(vault_status))
        .route("/v1/vault/unwrap-tokens", post(mint_unwrap_token))
        .route("/v1/vault/unwrap", post(unlock_vault))
        .route("/v1/vault/user-held/challenge", post(user_held_challenge))
        .route("/v1/vault/user-held/complete", post(user_held_complete))
        .route("/v1/agents/{name}/pack", get(pack_agent))
        .route(
            "/v1/skills",
            get(list_skills).post(crate::skill_gate::publish_skill),
        )
        .route("/v1/skills/{name}/gate", get(crate::skill_gate::get_gates))
        .route(
            "/v1/skills/{name}/versions/{version}/promote",
            post(crate::skill_gate::promote_skill),
        )
        .route("/v1/skills/{name}", get(get_skill).delete(delete_skill))
        .route("/v1/skill-sets", get(crate::skill_library::list_sets))
        .route(
            "/v1/skill-sets/{name}",
            get(crate::skill_library::get_set)
                .put(crate::skill_library::put_set)
                .delete(crate::skill_library::delete_set),
        )
        .route(
            "/v1/skill-sets/{name}/drift",
            get(crate::skill_library::drift),
        )
        .route(
            "/v1/skill-libraries",
            get(crate::skill_library::list_libraries),
        )
        .route(
            "/v1/skill-libraries/import",
            post(crate::skill_library::import_library),
        )
        .route("/mcp", post(crate::mcp::handle))
        .route_layer(middleware::from_fn_with_state(state.clone(), api_auth));

    Router::new()
        .route("/healthz", get(|| async { Json(json!({"ok": true})) }))
        .route(
            "/.well-known/openid-configuration",
            get(crate::identity::openid_configuration),
        )
        .route("/.well-known/jwks.json", get(crate::identity::jwks))
        .route("/v1/hooks/{id}", post(crate::schedules::webhook_ingress))
        .route(
            "/v1/chatops/slack/interact",
            post(crate::chatops::slack_interact),
        )
        .route(
            "/v1/chatops/telegram/webhook",
            post(crate::chatops::telegram_webhook),
        )
        .route(
            "/v1/chatops/whatsapp/webhook",
            get(crate::chatops::whatsapp_verify).post(crate::chatops::whatsapp_webhook),
        )
        .route(
            "/v1/triggers/{id}/hook",
            post(crate::triggers::trigger_hook).layer(axum::extract::DefaultBodyLimit::max(
                crate::demos::MAX_BATCH_BYTES,
            )),
        )
        .route("/merion/cockpit", get(cockpit_page))
        .route("/merion/browser", get(crate::browser::browser_page))
        .route("/keep/cockpit", get(cockpit_page))
        .route("/keep/browser", get(crate::browser::browser_page))
        .merge(protected)
        .with_state(state)
}

async fn api_auth(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    mut request: axum::extract::Request,
    next: Next,
) -> Response {
    let Some(expected) = state.config.api_token.as_deref() else {
        request.extensions_mut().insert(Principal::Operator);
        return next.run(request).await;
    };
    let header_tok = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    // Browsers cannot set Authorization on WebSocket; allow ?token= for WS upgrades.
    // Only the operator token may travel in a query string, never a user token.
    let query_tok = request.uri().query().and_then(|q| {
        q.split('&').find_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            (k == "token").then_some(v)
        })
    });
    let unauthorized = |message: &str| {
        (StatusCode::UNAUTHORIZED, Json(json!({ "error": message }))).into_response()
    };
    let forbidden =
        |message: &str| (StatusCode::FORBIDDEN, Json(json!({ "error": message }))).into_response();
    let principal = if header_tok
        .or(query_tok)
        .is_some_and(|v| constant_time_eq(v.as_bytes(), expected.as_bytes()))
    {
        Principal::Operator
    } else if let Some(token) = header_tok.filter(|t| t.starts_with(authz::TOKEN_PREFIX)) {
        let Some(key) = authz::signing_key_for(&state) else {
            return unauthorized("missing or invalid bearer token");
        };
        let now = Utc::now();
        let claims = match authz::verify(&key, token, now, None) {
            Ok(c) => c,
            Err(why) => return unauthorized(&format!("invalid user token: {why}")),
        };
        if state
            .store
            .token_floor(&claims.user_id)
            .await
            .is_some_and(|floor| claims.issued_at < floor.timestamp())
        {
            return unauthorized("invalid user token: token revoked");
        }
        Principal::User {
            id: claims.user_id,
            scopes: claims.scopes,
        }
    } else {
        return unauthorized("missing or invalid bearer token");
    };

    if let Principal::User { id, scopes } = &principal {
        let route = authz::user_route(request.method(), request.uri().path());
        let (needed, allowed) = match &route {
            UserRoute::Denied => return forbidden("this route is not available to user tokens"),
            UserRoute::Open(s) => (*s, true),
            UserRoute::Session(sid, s) => (*s, authz::owns_session(&state, id, *sid).await),
            UserRoute::Approval(aid, s) => (*s, authz::owns_approval(&state, id, *aid).await),
            UserRoute::OwnUser(uid, s) => (*s, uid == id),
            UserRoute::Thread(tid, s) => (*s, authz::owns_thread(&state, id, *tid).await),
            UserRoute::Goal(gid, s) => (*s, authz::owns_goal(&state, id, *gid).await),
            UserRoute::Artifacts(ids, s) => {
                let mut all = true;
                for a in ids {
                    all &= authz::owns_artifact(&state, id, *a).await;
                }
                (*s, all)
            }
        };
        if !scopes.contains(&needed) {
            return forbidden(&format!("this token lacks the {needed:?} scope").to_lowercase());
        }
        // Not yours and not there look the same, so ids cannot be probed.
        if !allowed {
            return (StatusCode::NOT_FOUND, Json(json!({ "error": "not found" }))).into_response();
        }
    }
    request.extensions_mut().insert(principal);
    next.run(request).await
}

async fn deploy_agent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<crate::model::AgentRecord>)> {
    let signature = header_str(&headers, "x-merion-manifest-signature");
    state
        .policy_trust
        .verify_deployment(&body, signature)
        .map_err(ApiError::forbidden)?;
    let mut req: DeployAgentRequest =
        serde_json::from_slice(&body).map_err(ApiError::bad_request)?;
    validate_deploy(&state, &mut req).await?;
    let record = commit_deploy(&state, req).await?;
    // 202: the version is stored, and a golden set decides whether it goes live.
    let live = state.store.get_agent(&record.name).await;
    let status = if live.is_some_and(|l| l.version == record.version) {
        StatusCode::CREATED
    } else {
        StatusCode::ACCEPTED
    };
    Ok((status, Json(record)))
}

/// Every deploy-time check for one agent, and the skill pinning, without storing anything. A systems deploy runs this
/// for every agent before it deploys the first, so a bad manifest in the last agent changes nothing.
pub(crate) async fn validate_deploy(
    state: &Arc<AppState>,
    req: &mut DeployAgentRequest,
) -> ApiResult<()> {
    if crate::ephemeral::is_ephemeral(&req.name) {
        return Err(ApiError::bad_request(format!(
            "the name prefix '{}' is reserved for ephemeral agents",
            crate::ephemeral::PREFIX
        )));
    }
    if req.manifest.template.trim().is_empty() {
        return Err(ApiError::bad_request("manifest.template is required"));
    }
    if req
        .manifest
        .egress_allow_hosts
        .iter()
        .any(|h| h.trim().is_empty())
    {
        return Err(ApiError::bad_request("egress allow hosts may not be empty"));
    }
    if req.manifest.max_concurrent_sessions == Some(0) {
        return Err(ApiError::bad_request(
            "max_concurrent_sessions must be greater than zero",
        ));
    }
    if let Some(seconds) = req.manifest.egress_approval_timeout_seconds {
        if !(MIN_EGRESS_APPROVAL_SECONDS..=MAX_EGRESS_APPROVAL_SECONDS).contains(&seconds) {
            return Err(ApiError::bad_request(format!(
                "egress_approval_timeout_seconds must be between {MIN_EGRESS_APPROVAL_SECONDS} and {MAX_EGRESS_APPROVAL_SECONDS}"
            )));
        }
    }
    if let Err(message) = req.manifest.validate_confidential() {
        return Err(ApiError::bad_request(message));
    }
    if let Err(message) = req.manifest.validate_verify_command() {
        return Err(ApiError::bad_request(message));
    }
    if let Err(message) = req.manifest.validate_gpus() {
        return Err(ApiError::bad_request(message));
    }
    if let Err(message) = req.manifest.validate_cell_backend() {
        return Err(ApiError::bad_request(message));
    }
    if let Err(message) = req.manifest.validate_egress_policy() {
        return Err(ApiError::bad_request(message));
    }
    if let Err(message) = crate::org::validate_links(&req.name, &req.manifest) {
        return Err(ApiError::bad_request(message));
    }
    if let Err(message) = crate::tool_gate::validate(&req.manifest) {
        return Err(ApiError::bad_request(message));
    }
    if let Err(message) = req.manifest.validate_model_socket() {
        return Err(ApiError::bad_request(message));
    }
    if let Err(message) = req
        .manifest
        .validate_resources(state.config.max_vcpus, state.config.max_memory_mib)
    {
        return Err(ApiError::bad_request(message));
    }
    if let Err(message) = req.manifest.validate_home_volume(&req.name) {
        return Err(ApiError::bad_request(message));
    }
    if req.manifest.warm_pool_size > 64 {
        return Err(ApiError::bad_request("warm_pool_size may not exceed 64"));
    }
    for credential in &req.manifest.credentials {
        if state.credentials.descriptor(credential).is_none() {
            return Err(ApiError::bad_request(format!(
                "credential '{credential}' is not configured on this Sentra host"
            )));
        }
    }
    // Pin skills to exact versions now, so republishing a skill later never
    // changes what this immutable agent version mounts.
    let wanted = crate::skill_library::expand_sets(
        &state.store.skills,
        &req.manifest.skill_sets,
        &req.manifest.skills,
    )
    .await
    .map_err(ApiError::bad_request)?;
    req.manifest.skills = state
        .store
        .skills
        .pin(
            &wanted,
            req.manifest.skill_scope.as_deref(),
            req.manifest.reach(),
            &state.skill_scopes,
        )
        .await
        .map_err(ApiError::bad_request)?;
    if let Some(why) = state.store.skill_gates.blocking(&req.manifest.skills).await {
        return Err(ApiError::conflict(why));
    }
    Ok(())
}

/// Store a validated agent version and start its warm pool.
pub(crate) async fn commit_deploy(
    state: &Arc<AppState>,
    req: DeployAgentRequest,
) -> ApiResult<crate::model::AgentRecord> {
    crate::release::deploy(state, req).await
}

/// Fill the warm pool of a version that just went live.
pub(crate) fn reconcile_pool_of(state: &Arc<AppState>, record: &crate::model::AgentRecord) {
    if record.manifest.warm_pool_size > 0 {
        let pool_state = state.clone();
        let agent_name = record.name.clone();
        tokio::spawn(async move {
            if let Err(error) = pool::reconcile_agent(&pool_state, &agent_name).await {
                tracing::warn!(agent = %agent_name, %error, "warm-pool reconciliation failed");
            }
        });
    }
}

async fn list_agents(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({"items": state.store.list_agents().await}))
}

async fn get_agent(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<crate::model::AgentRecord>> {
    state
        .store
        .get_agent(&name)
        .await
        .map(Json)
        .ok_or_else(|| ApiError::not_found("agent not found"))
}

/// `DELETE /v1/agents/{name}`: retire an agent. It starts no new sessions afterwards; its versions, past runs and
/// audit stay. Refused while any of its sessions is still running, so nothing is cut off underneath someone.
pub(crate) async fn retire_agent(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<StatusCode> {
    if state.store.get_agent(&name).await.is_none() {
        return Err(ApiError::not_found("agent not found"));
    }
    let live = state.store.count_non_terminal_for_agent(&name).await;
    if live > 0 {
        return Err(ApiError::conflict(format!(
            "{live} session(s) of this agent are still running; stop them first"
        )));
    }
    state
        .store
        .retire_agent(&name)
        .await
        .map_err(ApiError::internal)?;
    if let Err(error) = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "agent.retired",
            None,
            json!({"agent": name}),
        )
        .await
    {
        tracing::error!(%error, "failed to write audit entry");
    }
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /v1/agents/{name}/versions`: every deployed version, newest first, and which one is live.
async fn list_agent_versions(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let live = state.store.get_agent(&name).await;
    let Some(live) = live else {
        return Err(ApiError::not_found("agent not found"));
    };
    let versions = state
        .store
        .list_agent_versions(&name)
        .await
        .map_err(ApiError::bad_request)?;
    Ok(Json(json!({ "live": live.version, "items": versions })))
}

#[derive(Debug, serde::Deserialize)]
struct PromoteRequest {
    version: String,
    /// Refuse (409) a version with no eval result, or one more than `max_drop` points below the live one.
    #[serde(default)]
    require_eval: bool,
    #[serde(default = "default_max_drop")]
    max_drop: f64,
    /// Make live a version that a golden set held back, or has not finished scoring. Journaled.
    #[serde(default)]
    override_gate: bool,
}

fn default_max_drop() -> f64 {
    10.0
}

/// `POST /v1/agents/{name}/promote {"version": ...}`: make an existing version the live one. Rolling
/// back is promoting an older version. Sessions already running keep the version they started with.
async fn promote_agent(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Json(req): Json<PromoteRequest>,
) -> ApiResult<Json<crate::model::AgentRecord>> {
    let before = state
        .store
        .get_agent(&name)
        .await
        .ok_or_else(|| ApiError::not_found("agent not found"))?;
    if req.require_eval {
        let runs = state.store.list_eval_runs(None).await;
        crate::evals::promote_gate(
            &runs,
            &name,
            &before.version,
            req.version.trim(),
            req.max_drop,
        )
        .map_err(|why| ApiError::conflict(format!("eval gate: {why}")))?;
    }
    if !req.override_gate {
        crate::release::check_promotable(&state, &name, req.version.trim()).await?;
    }
    // A person is choosing what is live, so a version still being scored must not replace it.
    let version = req.version.trim();
    if state.store.get_agent_version(&name, version).await.is_ok() {
        state.store.releases.choose(&name, version).await;
    }
    let record = state
        .store
        .promote_agent(&name, version)
        .await
        .map_err(ApiError::bad_request)?;
    if let Err(error) = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "agent.promoted",
            None,
            json!({"agent": name, "from": before.version, "to": record.version, "override_gate": req.override_gate}),
        )
        .await
    {
        tracing::error!(%error, "failed to write audit entry");
    }
    reconcile_pool_of(&state, &record);
    Ok(Json(record))
}

async fn get_warm_pool(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<WarmPoolView>> {
    if state.store.get_agent(&name).await.is_none() {
        return Err(ApiError::not_found("agent not found"));
    }
    pool::pool_view(&state, &name)
        .await
        .map(Json)
        .map_err(ApiError::internal)
}

async fn reconcile_warm_pool(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<WarmPoolReconcileResult>> {
    if state.store.get_agent(&name).await.is_none() {
        return Err(ApiError::not_found("agent not found"));
    }
    pool::reconcile_agent(&state, &name)
        .await
        .map(Json)
        .map_err(ApiError::bad_gateway)
}

/// `POST /v1/sessions`. A user token can only start a session for itself.
pub(crate) async fn create_session_route(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Json(req): Json<CreateSessionRequest>,
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    start_as_principal(state, principal, req, None).await
}

// A distinct route prevents older runtimes from silently ignoring a digest
// field on a normal create request.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct VerifiedSessionRequest {
    expected_digest_sha256: String,
    request: CreateSessionRequest,
}

async fn create_verified_session(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Json(body): Json<VerifiedSessionRequest>,
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    let digest = body.expected_digest_sha256;
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(ApiError::bad_request(
            "expected_digest_sha256 must be 64 lowercase hexadecimal characters",
        ));
    }
    start_as_principal(state, principal, body.request, Some(digest)).await
}

async fn start_as_principal(
    state: Arc<AppState>,
    principal: Principal,
    mut req: CreateSessionRequest,
    expected_digest: Option<String>,
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    if let Some(uid) = principal.user() {
        if req.user_id.as_deref().is_some_and(|u| u != uid) {
            return Err(ApiError::forbidden(
                "a user token can only start its own sessions",
            ));
        }
        req.user_id = Some(uid.to_string());
        crate::usage::check_run_quota(&state, uid, crate::usage::Limits::from_env()).await?;
    }
    admit_session(state, req, None, false, expected_digest, Default::default()).await
}

pub(crate) async fn create_session(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateSessionRequest>,
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    create_session_for(state, req, None, false).await
}

/// Starts a session. `pinned` runs that stored version of the agent instead of the live one; `shadow` marks the
/// session so the egress broker refuses its writes (see `shadow`).
pub(crate) async fn create_session_for(
    state: Arc<AppState>,
    req: CreateSessionRequest,
    pinned: Option<crate::model::AgentRecord>,
    shadow: bool,
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    admit_session(state, req, pinned, shadow, None, Default::default()).await
}

/// Starts a session that is handed another session's work, so what that one had read stays with it (`tainted_by`).
pub(crate) async fn create_session_inheriting(
    state: Arc<AppState>,
    req: CreateSessionRequest,
    taint: Vec<String>,
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    admit_session(state, req, None, false, None, (taint, false, Vec::new())).await
}

/// Starts a session whose input is untrusted text: tainted from the start, with its writes held whether or not its agent
/// tracks taint. `tool_limits` are the project tool limits of the work it continues.
pub(crate) async fn create_session_tainted(
    state: Arc<AppState>,
    req: CreateSessionRequest,
    taint: Vec<String>,
    tool_limits: Vec<Uuid>,
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    admit_session(state, req, None, false, None, (taint, true, tool_limits)).await
}

async fn admit_session(
    state: Arc<AppState>,
    req: CreateSessionRequest,
    pinned: Option<crate::model::AgentRecord>,
    shadow: bool,
    expected_digest: Option<String>,
    (inherited_taint, hold, handed_limits): (Vec<String>, bool, Vec<Uuid>),
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    let admission_started = std::time::Instant::now();
    let admitted_at = Utc::now();
    // A pinned version, a shadow run and a caller that names a digest are never part of a canary.
    let canary_eligible = pinned.is_none() && !shadow && expected_digest.is_none();
    let agent = match pinned {
        Some(agent) => agent,
        None => state
            .store
            .get_agent(&req.agent)
            .await
            .ok_or_else(|| ApiError::not_found("agent not found"))?,
    };
    let agent = if canary_eligible {
        crate::canary::pick(&state, &agent).await.unwrap_or(agent)
    } else {
        agent
    };

    // Use this exact record for pool selection, cold provisioning and the
    // guest bundle. Never resolve the live deployment again after comparison.
    if expected_digest
        .as_ref()
        .is_some_and(|expected| expected != &agent.digest_sha256)
    {
        return Err(ApiError {
            status: StatusCode::PRECONDITION_FAILED,
            message: "agent deployment digest changed".into(),
        });
    }

    let request_id = req
        .request_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    if let Some(value) = request_id.as_deref() {
        validate_request_id(value)?;
    }
    if let Some(why) = state.store.halt.blocked(&agent.name).await {
        return Err(ApiError::locked(why));
    }
    check_session_user(&agent, req.user_id.as_deref())?;
    let ttl = req.ttl_seconds.or(agent.manifest.ttl_seconds);
    let start_policy = req.start_policy;
    let expires_at = match ttl {
        Some(seconds) => {
            let seconds = i64::try_from(seconds)
                .map_err(|_| ApiError::bad_request("ttl_seconds is too large"))?;
            Some(
                admitted_at
                    .checked_add_signed(chrono::Duration::seconds(seconds))
                    .ok_or_else(|| ApiError::bad_request("ttl_seconds is too large"))?,
            )
        }
        None => None,
    };
    if let Some(source_id) = req.rerun_of {
        // "Run again": only a finished run of this same agent can be the source, so the link cannot point at an
        // unrelated agent's run or at one still in progress.
        let source = state
            .store
            .get_session(source_id)
            .await
            .ok_or_else(|| ApiError::bad_request("rerun_of: session not found"))?;
        if source.agent != agent.name {
            return Err(ApiError::bad_request(
                "rerun_of: that run belongs to a different agent",
            ));
        }
        if !source.status.is_terminal() {
            return Err(ApiError::conflict("rerun_of: that run has not finished"));
        }
    }
    // A child is handed work by its parent, so what the parent had read stays with it, along with the hold on writes.
    let mut inherited_taint = inherited_taint;
    let mut taint_held = hold;
    // The child also starts with the parent's tool history, for history conditions in tool rules.
    let mut mcp_calls = std::collections::BTreeMap::new();
    // A project's tool limit follows the work it is handed to, inside the project or out of it.
    let mut tool_limits: Vec<Uuid> = state
        .store
        .projects
        .project_of(&agent.name)
        .await
        .map(|p| p.id)
        .into_iter()
        .collect();
    for id in handed_limits {
        if !tool_limits.contains(&id) {
            tool_limits.push(id);
        }
    }
    if let Some(parent_id) = req.parent_session_id {
        let parent = state
            .store
            .get_session(parent_id)
            .await
            .ok_or_else(|| ApiError::bad_request("parent session not found"))?;
        if parent.status.is_terminal() {
            return Err(ApiError::conflict("parent session is not active"));
        }
        crate::schedules::delegation_allowed(&state, parent_id).await?;
        mcp_calls = parent.mcp_calls.clone();
        let parents_own = state.store.projects.project_of(&parent.agent).await;
        for id in parent
            .tool_limits
            .iter()
            .copied()
            .chain(parents_own.map(|p| p.id))
        {
            if !tool_limits.contains(&id) {
                tool_limits.push(id);
            }
        }
        if !parent.tainted_by.is_empty() {
            // An agent version that cannot be read counts as holding writes.
            taint_held = hold
                || parent.taint_held
                || state
                    .store
                    .get_agent_version(&parent.agent, &parent.agent_version)
                    .await
                    .map_or(true, |a| a.manifest.taint.is_some());
            inherited_taint.extend(parent.tainted_by);
        }
    }

    // The lock protects idempotency, quota admission and single-use warm-pool
    // claims. Warm starts only perform a cheap resume while locked; cold starts
    // still preserve the existing duplicate-VM safety contract. Scoped per
    // agent (not a single global lock) so a slow/hung FluxVM call for one
    // agent can't block session creation for every other agent, and bounded
    // by `with_start_timeout` so a hang can't hold this lock forever either.
    let (record, input, prewarmed, _session_guard) = {
        let agent_lock = state.session_create_lock(&agent.name);
        let _guard = agent_lock.lock().await;

        if let Some(value) = request_id.as_deref() {
            if let Some(existing) = state
                .store
                .find_session_by_request_id(&agent.name, value)
                .await
            {
                if expected_digest.is_some()
                    && (existing.agent_version != agent.version
                        || existing.start_policy != start_policy
                        || existing.user_id != req.user_id
                        || existing.parent_session_id != req.parent_session_id
                        || existing.rerun_of != req.rerun_of
                        || existing.shadow)
                {
                    return Err(ApiError::conflict(
                        "request_id belongs to a different session context",
                    ));
                }
                if existing.input != req.input {
                    return Err(ApiError::conflict(
                        "request_id was already used for this agent with different input",
                    ));
                }
                return Ok((StatusCode::OK, Json(existing.into())));
            }
        }

        if let Some(max) = agent.manifest.max_concurrent_sessions {
            let active = state.store.count_non_terminal_for_agent(&agent.name).await;
            if active >= max {
                return Err(ApiError::too_many(format!(
                    "agent '{}' reached max_concurrent_sessions ({max})",
                    agent.name
                )));
            }
        }

        if let Some(user) = req.user_id.as_deref() {
            if state
                .store
                .count_non_terminal_for_user(&agent.name, user)
                .await
                > 0
            {
                return Err(ApiError::conflict(format!(
                    "user '{user}' already has an active session for agent '{}'",
                    agent.name
                )));
            }
        }

        let id = Uuid::new_v4();
        // Reserve the per-session operation lock before the record becomes
        // visible. Sync/expiry/control requests can discover Creating state,
        // but cannot race provisioning or overwrite its terminal transition.
        let operation_guard = state.session_lock(id).lock_owned().await;
        let worker_digest = pool::worker_digest_sha256(agent.manifest.runtime);
        let warm =
            if agent.manifest.warm_pool_size > 0 && start_policy != SessionStartPolicy::ColdOnly {
                state
                    .store
                    .claim_warm_sandbox(
                        &agent.name,
                        &agent.version,
                        &worker_digest,
                        agent.manifest.runtime_port,
                        id,
                    )
                    .await
                    .map_err(ApiError::internal)?
            } else {
                None
            };

        if warm.is_none() && start_policy == SessionStartPolicy::RequireWarm {
            return Err(ApiError::too_many(format!(
                "agent '{}' warm pool is exhausted; retry after replenishment",
                agent.name
            )));
        }

        let mut confidential: Option<crate::model::ConfidentialStatus> = None;
        let (sandbox_id, start_mode, prewarmed) = if let Some(warm) = warm {
            match with_start_timeout(state.fluxvm.resume(warm.sandbox_id)).await {
                Ok(()) => (warm.sandbox_id, SessionStartMode::Warm, true),
                Err(error) => {
                    tracing::warn!(
                        sandbox = %warm.sandbox_id,
                        %error,
                        "warm sandbox resume failed; falling back to cold start"
                    );
                    if let Err(cleanup_error) = pool::discard_claimed(&state, warm.sandbox_id).await
                    {
                        tracing::warn!(
                            sandbox = %warm.sandbox_id,
                            error = %cleanup_error,
                            "failed to clean up unusable warm sandbox; durable claim retained"
                        );
                    }
                    if start_policy == SessionStartPolicy::RequireWarm {
                        return Err(ApiError::unavailable(
                            "claimed warm sandbox could not resume; retry after pool replenishment",
                        ));
                    }
                    let sandbox =
                        create_cold_sandbox(&state, &agent, id, req.user_id.as_deref()).await?;
                    confidential = sandbox.confidential.clone();
                    (sandbox.id, SessionStartMode::Cold, false)
                }
            }
        } else {
            let sandbox = create_cold_sandbox(&state, &agent, id, req.user_id.as_deref()).await?;
            confidential = sandbox.confidential.clone();
            (sandbox.id, SessionStartMode::Cold, false)
        };

        let record = SessionRecord {
            id,
            agent: agent.name.clone(),
            agent_version: agent.version.clone(),
            sandbox_id,
            status: SessionStatus::Creating,
            input: req.input.clone(),
            created_at: admitted_at,
            updated_at: Utc::now(),
            last_event_seq: 0,
            guest_event_cursor: 0,
            request_id: request_id.clone(),
            start_policy,
            start_mode,
            startup_ms: None,
            expires_at,
            sandbox_released: false,
            capability_token: random_capability(),
            error: None,
            parent_session_id: req.parent_session_id,
            forked_from: None,
            rerun_of: req.rerun_of,
            user_id: req.user_id.clone(),
            project_id: crate::project_context::launch_project(
                &state,
                id,
                &agent.name,
                req.user_id.as_deref(),
                req.parent_session_id,
            )
            .await,
            project_proposals: 0,
            tool_limits,
            tainted_by: {
                let mut taint = crate::mail::initial_taint(&req.input);
                for source in inherited_taint {
                    if !taint.contains(&source) {
                        taint.push(source);
                    }
                }
                taint
            },
            taint_held,
            writes: 0,
            tool_calls: 0,
            mcp_calls,
            shadow,
            waiting: false,
            confidential: confidential.clone(),
            agent_paused_reason: None,
            browse: {
                let mut b = crate::browse_ifc::BrowseState::default();
                if agent.manifest.browser_port.is_some() {
                    let tenant = req.user_id.as_deref().unwrap_or(agent.name.as_str());
                    b.network_identity =
                        Some(crate::browse_ifc::browser_network_identity(tenant, id));
                    b.limits = crate::browse_ifc::BrowseLimits::with_defaults();
                }
                b
            },
        };
        if let Err(error) = state.store.save_session(record.clone()).await {
            if prewarmed {
                let _ = pool::discard_claimed(&state, sandbox_id).await;
            } else {
                let _ = state.fluxvm.delete(sandbox_id).await;
            }
            return Err(ApiError::internal(error));
        }
        if prewarmed {
            // The session record is now the durable owner. Never return this VM
            // to the pool, even if subsequent agent provisioning fails. If the
            // pool-file write fails, continue: restart reconciliation can see
            // the persisted Claiming record and the matching durable session.
            if let Err(error) = state.store.forget_warm_sandbox(sandbox_id).await {
                tracing::warn!(
                    session = %id,
                    sandbox = %sandbox_id,
                    %error,
                    "session owns warm sandbox but pool record cleanup was deferred"
                );
            }
        }
        if let Err(error) = state
            .store
            .append_event(
                id,
                "session.created",
                json!({
                    "sandbox_id": sandbox_id,
                    "agent_version": agent.version.clone(),
                    "verified_digest_sha256": expected_digest,
                    "agent_owner": agent.manifest.owner.clone(),
                    "request_id": request_id.clone(),
                    "start_policy": start_policy,
                    "start_mode": start_mode,
                    "expires_at": record.expires_at.as_ref(),
                    "parent_session_id": record.parent_session_id,
                    "rerun_of": record.rerun_of,
                    "confidential": record.confidential,
                }),
            )
            .await
        {
            // Admission is not complete until its first durable journal record
            // exists. If persistence fails after VM allocation, fail closed and
            // reclaim the single-use sandbox rather than leaving an invisible
            // Creating session behind. State persistence itself is best effort
            // here because the original error may be a storage failure.
            let released = state.fluxvm.delete(sandbox_id).await.is_ok();
            let message = format!("persisting session.created: {error:#}");
            let _ = state
                .store
                .update_session(id, |s| {
                    s.status = SessionStatus::Failed;
                    s.sandbox_released = released;
                    s.error = Some(message.clone());
                })
                .await;
            return Err(ApiError::internal(error));
        }
        if prewarmed {
            // This event is observability-only: the durable session.created
            // record already contains start_mode=warm and owns the sandbox. A
            // secondary journal failure must not turn a valid admission into
            // an API error that the caller may retry and duplicate.
            if let Err(error) = state
                .store
                .append_event(
                    id,
                    "session.warm-pool.claimed",
                    json!({"sandbox_id": sandbox_id}),
                )
                .await
            {
                tracing::warn!(
                    session = %id,
                    sandbox = %sandbox_id,
                    %error,
                    "failed to journal warm-pool claim"
                );
            }
        }
        (record, req.input.clone(), prewarmed, operation_guard)
    };

    // Provisioning (guest boot, health-check retries, bundle push) can take up
    // to guest_start_timeout_secs, far longer than any upstream proxy or
    // browser is willing to hold a single request open. Awaiting it inline
    // here would mean: once the caller's connection is closed by an impatient
    // timeout, axum drops this handler's future mid-flight, and none of the
    // failure-handling below (marking the session Failed, releasing the
    // sandbox) ever runs -- the session is then stuck in Creating forever,
    // with no further writes to it, ever. So provisioning is detached into
    // its own task; the client observes the outcome via session.running /
    // session.failed events (or by polling), never by blocking this request.
    let response_record = record.clone();
    tokio::spawn(async move {
        let _session_guard = _session_guard;
        if let Err(error) = provision_guest(&state, &record, &agent, input, prewarmed).await {
            let message = format!("{error:#}");
            // Journal the terminal event before setting terminal=true so an SSE
            // consumer cannot observe the state transition and miss the reason.
            let _ = state
                .store
                .append_event(
                    record.id,
                    "session.failed",
                    json!({"error": message.clone()}),
                )
                .await;
            let _ = state
                .store
                .update_session(record.id, |s| {
                    s.status = SessionStatus::Failed;
                    s.error = Some(message.clone());
                })
                .await;
            if let Some(failed) = state.store.get_session(record.id).await {
                let _ = try_release_sandbox(&state, &failed).await;
            }
            return;
        }

        let startup_ms = u64::try_from(admission_started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let updated = match state
            .store
            .update_session(record.id, |s| {
                s.status = SessionStatus::Running;
                s.startup_ms = Some(startup_ms);
            })
            .await
        {
            Ok(updated) => updated,
            Err(error) => {
                tracing::error!(session = %record.id, %error, "failed to mark session running after successful provisioning");
                return;
            }
        };
        if let Err(error) = state
            .store
            .append_event(
                record.id,
                "session.running",
                json!({"start_mode": updated.start_mode, "startup_ms": startup_ms}),
            )
            .await
        {
            tracing::warn!(session = %record.id, %error, "failed to journal session.running event");
        }
    });

    Ok((StatusCode::CREATED, Json(response_record.into())))
}

/// Blocks until the guest's vsock-based FluxVM guest agent accepts a
/// command, or `guest_start_timeout_secs` elapses. Only meaningful right
/// after a cold `create_sandbox()`; a resumed/prewarmed sandbox's channel is
/// already up.
pub(crate) async fn wait_for_guest_agent_ready(state: &AppState, sandbox_id: Uuid) -> Result<()> {
    let deadline =
        tokio::time::Instant::now() + Duration::from_secs(state.config.guest_start_timeout_secs);
    loop {
        // Prefer agent/ping over process/exec: ping is cheap and reliable once
        // vsock is up; mkdir-via-exec has been observed to hang past the
        // attempt timeout on cold boots even when ping already returns 200.
        let attempt = with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.agent_ping(sandbox_id),
        )
        .await;
        match attempt {
            Ok(_) => return Ok(()),
            Err(error) if tokio::time::Instant::now() < deadline => {
                tracing::debug!(sandbox = %sandbox_id, %error, "guest agent not ready yet, retrying");
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Err(error) => {
                return Err(error).context("guest agent did not become ready before timeout")
            }
        }
    }
}

/// Write the agent's pinned skills into the sandbox: base skills under
/// `/opt/zyvor/skills`, scoped ones under `/opt/zyvor/skills-scoped`, each root
/// with an `INDEX.json`. The scope policy is checked again here because the
/// operator may have tightened it since the agent was deployed; a skill the
/// agent may no longer use fails the session rather than being mounted.
async fn mount_skills(
    state: &AppState,
    session: &SessionRecord,
    agent: &crate::model::AgentRecord,
) -> Result<()> {
    use crate::skills::{index_json, mount_plan, split_ref, BASE_MOUNT, SCOPED_MOUNT};
    if agent.manifest.skills.is_empty() {
        return Ok(());
    }
    let mut bundles = Vec::new();
    for pin in &agent.manifest.skills {
        let (name, version) = split_ref(pin);
        let bundle = state
            .store
            .skills
            .load_trusted(name, version)
            .await
            .with_context(|| format!("loading pinned skill {pin}"))?;
        anyhow::ensure!(
            state
                .skill_scopes
                .allows(agent.manifest.skill_scope.as_deref(), bundle.record.scope.as_deref()),
            "skill {pin} is not permitted for this agent's skill_scope under the current scope policy"
        );
        anyhow::ensure!(
            state
                .skill_scopes
                .allows_reach(agent.manifest.reach(), bundle.record.scope.as_deref()),
            "skill {pin} is not permitted for an agent of this reach under the current scope policy"
        );
        bundles.push(bundle);
    }
    for bundle in &bundles {
        for (path, bytes, mode) in mount_plan(bundle)? {
            with_timeout(
                HEALTH_CHECK_ATTEMPT_TIMEOUT,
                state
                    .fluxvm
                    .fs_write(session.sandbox_id, &path, &bytes, mode),
            )
            .await
            .with_context(|| format!("writing skill file {path}"))?;
        }
    }
    for (root, scoped) in [(BASE_MOUNT, false), (SCOPED_MOUNT, true)] {
        let group: Vec<_> = bundles
            .iter()
            .filter(|b| b.record.scope.is_some() == scoped)
            .collect();
        if group.is_empty() {
            continue;
        }
        with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.fs_write(
                session.sandbox_id,
                &format!("{root}/INDEX.json"),
                &index_json(&group),
                0o444,
            ),
        )
        .await
        .with_context(|| format!("writing {root}/INDEX.json"))?;
    }
    Ok(())
}

/// Where the guest reaches the egress broker, and the CONNECT proxy URL when there is one.
fn egress_endpoints(
    state: &AppState,
    session: &SessionRecord,
    host: &str,
) -> (String, Option<String>) {
    let broker = format!(
        "http://{}:{}",
        format_host(host),
        state.config.egress_listen.port()
    );
    // Basic credentials for the CONNECT proxy: the same session id and
    // capability the JSON broker takes, so the guest gains no new secret.
    let proxy = state.config.proxy_listen.map(|addr| {
        format!(
            "http://{}:{}@{}:{}",
            session.id,
            session.capability_token,
            format_host(host),
            addr.port()
        )
    });
    (broker, proxy)
}

/// Writes the hook script, its config and the managed settings that register it (see `tool_gate`).
async fn install_tool_hooks(state: &AppState, session: &SessionRecord, broker: &str) -> Result<()> {
    with_timeout(
        HEALTH_CHECK_ATTEMPT_TIMEOUT,
        state.fluxvm.process(
            session.sandbox_id,
            &format!(
                "mkdir -p /opt/zyvor {}",
                crate::tool_gate::GUEST_SETTINGS_DIR
            ),
            Some(10),
        ),
    )
    .await?;
    let config = crate::tool_gate::guest_config(broker, session);
    let settings = crate::tool_gate::managed_settings();
    for (path, contents) in [
        (crate::tool_gate::GUEST_HOOK, crate::tool_gate::HOOK_SCRIPT),
        (crate::tool_gate::GUEST_CONFIG, config.as_str()),
        (crate::tool_gate::GUEST_SETTINGS, settings.as_str()),
    ] {
        with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state
                .fluxvm
                .fs_write(session.sandbox_id, path, contents.as_bytes(), 0o644),
        )
        .await?;
    }
    Ok(())
}

/// Apply the strict network policy (when the agent or the host asks for one) to the session's sandbox.
async fn confine_sandbox(
    state: &AppState,
    session: &SessionRecord,
    agent: &crate::model::AgentRecord,
    host: &str,
) -> Result<()> {
    if state.config.confine_all || agent.manifest.confinement == crate::model::Confinement::Strict {
        let gateway = crate::confine::parse_gateway(host)?;
        let mut fqdns = agent.manifest.egress_allow_hosts.clone();
        if let Some(b) = &agent.manifest.browser {
            fqdns.extend(b.allow_hosts.iter().cloned());
        }
        fqdns.sort();
        fqdns.dedup();
        let policy = crate::confine::strict_policy(
            gateway,
            state.config.egress_listen.port(),
            state.config.proxy_listen.map(|addr| addr.port()),
            &fqdns,
            Some(&session.id.to_string()),
            Some(&agent.name),
        );
        with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.set_network_policy(session.sandbox_id, &policy),
        )
        .await
        .context("applying sandbox network confinement")?;
    }
    Ok(())
}

async fn provision_guest(
    state: &AppState,
    session: &SessionRecord,
    agent: &crate::model::AgentRecord,
    input: Value,
    prewarmed: bool,
) -> Result<()> {
    let bundle = state
        .store
        .agent_bundle(&agent.name, &agent.version)
        .await?;
    if !prewarmed {
        // create_sandbox() returns as soon as the VM process is launched, not
        // once the guest has finished booting -- the in-guest fluxvm-guest-agent
        // only starts listening on its vsock channel partway through boot. The
        // very first guest-agent call after a cold create therefore routinely
        // races that boot and fails with "connecting to vsock proxy socket ...
        // No such file or directory" on a real (non-mocked) FluxVM backend.
        // Retry until the channel comes up rather than failing the session for
        // a timing issue that resolves itself within a few seconds.
        wait_for_guest_agent_ready(state, session.sandbox_id).await?;
        with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.fs_write(
                session.sandbox_id,
                "/opt/zyvor/worker.mjs",
                pool::entrypoint_bytes(agent.manifest.runtime),
                0o755,
            ),
        )
        .await?;
    }
    let host = match state.config.egress_advertise_host.as_deref() {
        Some(v) => v.to_string(),
        None => {
            with_timeout(
                HEALTH_CHECK_ATTEMPT_TIMEOUT,
                state.fluxvm.default_gateway(session.sandbox_id),
            )
            .await?
        }
    };
    // The guest reaches the egress broker over the network. Some sandboxes come up with no route to it; a later call
    // then fails with a bare "fetch failed" after a long connect timeout. Say so up front. It never fails the
    // session: an agent that makes no brokered call runs fine without the route.
    if let Some(note) = broker_unreachable(state, session, &host).await {
        tracing::warn!(session = %session.id, %host, "{note}");
        let _ = state
            .store
            .append_event(
                session.id,
                "sandbox.broker_unreachable",
                json!({ "host": host, "port": state.config.egress_listen.port(), "detail": note }),
            )
            .await;
        // Also an audit row, so the run's trace shows it as a failed step beside the call that then fails.
        let _ = state
            .store
            .audit
            .append(
                Some(session.id),
                AuditPhase::Failed,
                "sandbox.broker_unreachable",
                None,
                json!({ "host": host, "port": state.config.egress_listen.port() }),
            )
            .await;
    }
    // Confine before any agent code is written to or run in the guest, and fail
    // the session rather than run it unconfined.
    confine_sandbox(state, session, agent, &host).await?;
    with_timeout(
        HEALTH_CHECK_ATTEMPT_TIMEOUT,
        state.fluxvm.fs_write(
            session.sandbox_id,
            "/opt/zyvor/agent/bundle.mjs",
            &bundle,
            0o644,
        ),
    )
    .await?;

    if agent.manifest.inner_container == crate::model::InnerContainer::Strict {
        with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.fs_write(
                session.sandbox_id,
                crate::contain::GUEST_PATH,
                crate::contain::SCRIPT.as_bytes(),
                0o755,
            ),
        )
        .await?;
        with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.fs_write(
                session.sandbox_id,
                crate::contain::SECCOMP_GUEST_PATH,
                &crate::contain::seccomp_filter(),
                0o644,
            ),
        )
        .await?;
    }
    // Rules that name binaries need the guest to say which program owns a connection.
    if agent
        .manifest
        .egress_rules
        .iter()
        .any(|r| !r.binaries.is_empty())
    {
        with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.fs_write(
                session.sandbox_id,
                crate::binary_id::GUEST_PATH,
                crate::binary_id::SCRIPT.as_bytes(),
                0o755,
            ),
        )
        .await?;
    }
    mount_skills(state, session, agent).await?;

    let (broker, proxy) = egress_endpoints(state, session, &host);
    // Fail the session rather than run it without the hooks its manifest asks for.
    if agent.manifest.tool_hooks.is_some() {
        install_tool_hooks(state, session, &broker).await?;
    }
    let proxy_env = proxy
        .map(|url| format!("ZYVOR_EGRESS_PROXY={} ", shell_quote(&url)))
        .unwrap_or_default();
    let credentials =
        serde_json::to_string(&agent.manifest.credentials).unwrap_or_else(|_| "[]".into());
    let launcher = crate::contain::launcher_prefix(agent.manifest.inner_container);
    // With interception on, an agent that holds intercepted credentials gets the
    // CA in its trust stores and a surrogate for each: never the real secret.
    let surrogates = match &state.mitm {
        Some(_) => crate::mitm::surrogates(
            &state.credentials,
            &agent.manifest.credentials,
            &session.capability_token,
        ),
        None => Default::default(),
    };
    let mut mitm_env = String::new();
    if let (Some(mitm), false) = (&state.mitm, surrogates.is_empty()) {
        let installed = with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.fs_write(
                session.sandbox_id,
                crate::mitm::GUEST_CA_PATH,
                mitm.ca_pem().as_bytes(),
                0o644,
            ),
        )
        .await;
        match installed {
            Ok(()) => {
                if let Err(error) = with_timeout(
                    HEALTH_CHECK_ATTEMPT_TIMEOUT,
                    state
                        .fluxvm
                        .process(session.sandbox_id, crate::mitm::GUEST_INSTALL, Some(10)),
                )
                .await
                {
                    tracing::warn!(%error, "could not install the interception CA in the guest");
                }
            }
            Err(error) => {
                tracing::warn!(%error, "could not write the interception CA to the guest")
            }
        }
        mitm_env = format!(
            "NODE_EXTRA_CA_CERTS={} ZYVOR_SURROGATES={} ",
            crate::mitm::GUEST_CA_PATH,
            shell_quote(&serde_json::to_string(&surrogates).unwrap_or_else(|_| "{}".into())),
        );
    }
    let hooks_env = match agent.manifest.tool_hooks {
        Some(_) => format!("ZYVOR_TOOL_HOOKS={} ", crate::tool_gate::GUEST_MARKER),
        None => String::new(),
    };
    let command = format!(
        "mkdir -p /opt/zyvor/agent; {proxy_env}{mitm_env}ZYVOR_SESSION_ID={} ZYVOR_EGRESS_CAPABILITY={} ZYVOR_EGRESS_BROKER={} ZYVOR_AGENT_PORT={} ZYVOR_AGENT_RUNTIME={} ZYVOR_HARNESS_CREDENTIALS={} ZYVOR_MODEL_BASE_URL={} ZYVOR_MODEL_NAME={} ZYVOR_MODEL_CREDENTIAL={} {hooks_env}nohup {launcher}node /opt/zyvor/worker.mjs >/tmp/zyvor-agent.log 2>&1 </dev/null &",
        shell_quote(&session.id.to_string()),
        shell_quote(&session.capability_token),
        shell_quote(&broker),
        agent.manifest.runtime_port,
        shell_quote(agent.manifest.runtime.as_str()),
        shell_quote(&credentials),
        // The agent's model socket: where `ctx.model.chat()` and the CLI harnesses send model calls.
        shell_quote(
            agent
                .manifest
                .model_socket
                .as_ref()
                .map_or("", |s| s.base_url.as_str())
        ),
        shell_quote(
            agent
                .manifest
                .model_socket
                .as_ref()
                .and_then(|s| s.model.as_deref())
                .unwrap_or("")
        ),
        shell_quote(
            agent
                .manifest
                .model_socket
                .as_ref()
                .and_then(|s| s.credential.as_deref())
                .unwrap_or("")
        ),
    );
    with_timeout(
        HEALTH_CHECK_ATTEMPT_TIMEOUT,
        state.fluxvm.process(session.sandbox_id, &command, Some(10)),
    )
    .await?;

    let deadline =
        tokio::time::Instant::now() + Duration::from_secs(state.config.guest_start_timeout_secs);
    loop {
        // A single guest_request() has been observed to hang well past even
        // FluxVmClient's own 180s reqwest timeout (root cause not fully
        // understood -- reqwest connection-pool/keep-alive interaction is
        // the leading suspect, see fluxvm-api's sandbox_proxy_inner). Bound
        // every individual attempt here too, defensively: without this, one
        // stuck call blocks the loop from ever reaching the deadline check
        // below, no matter how short guest_start_timeout_secs is.
        let attempt = with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.guest_request(
                session.sandbox_id,
                agent.manifest.runtime_port,
                Method::GET,
                "health",
                None,
            ),
        )
        .await;
        match attempt {
            Ok(v) if v.get("ok").and_then(Value::as_bool) == Some(true) => break,
            _ if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(200)).await
            }
            _ => anyhow::bail!("guest agent worker did not become ready before timeout"),
        }
    }
    // The user's memory, only for an agent that asked for it (manifest `memory`), goes in the run request, never in the session's stored input.
    let memory = crate::memory::context_for_session(state, session, &agent.manifest).await;
    let mut run = json!({"input": input, "memory": memory});
    // The project's rules and approved notes, for every session admitted to one.
    if let Some(project) = crate::project_context::context_for_session(state, session).await? {
        run["project"] = project;
    }
    with_timeout(
        HEALTH_CHECK_ATTEMPT_TIMEOUT,
        state.fluxvm.guest_request(
            session.sandbox_id,
            agent.manifest.runtime_port,
            Method::POST,
            "run",
            Some(&run),
        ),
    )
    .await?;
    Ok(())
}

async fn list_sessions(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    // A user sees only their own sessions, whatever `user_id` they ask for.
    let own = principal.user().map(str::to_string);
    let user = own.as_ref().or_else(|| query.get("user_id"));
    let items: Vec<SessionView> = state
        .store
        .list_sessions()
        .await
        .into_iter()
        .filter(|s| user.is_none_or(|u| s.user_id.as_deref() == Some(u.as_str())))
        .map(Into::into)
        .collect();
    Json(json!({"items": items}))
}

async fn get_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<SessionView>> {
    state
        .store
        .get_session(id)
        .await
        .map(|v| Json(v.into()))
        .ok_or_else(|| ApiError::not_found("session not found"))
}

pub(crate) async fn steer_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Json(req): Json<SteerRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let lock = state.session_lock(id);
    let _guard = lock.lock().await;
    let session = require_session(&state, id).await?;
    if session.status != SessionStatus::Running {
        return Err(ApiError::conflict("session is not running"));
    }
    let agent = state
        .store
        .get_agent_version(&session.agent, &session.agent_version)
        .await
        .map_err(ApiError::internal)?;
    let message = req.message;
    let value = state
        .fluxvm
        .guest_request(
            session.sandbox_id,
            agent.manifest.runtime_port,
            Method::POST,
            "steer",
            Some(&json!({"message": message.clone()})),
        )
        .await
        .map_err(ApiError::bad_gateway)?;
    state
        .store
        .append_event(id, "session.steer.requested", message)
        .await
        .map_err(ApiError::internal)?;
    Ok((StatusCode::ACCEPTED, Json(value)))
}

/// Clear a session's taint after an operator has looked at what it read. The
/// agent cannot call this: it sits behind the operator token, on the public
/// router only.
async fn untaint_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<SessionView>> {
    require_session(&state, id).await?;
    let hosts = state
        .store
        .untaint_session(id)
        .await
        .map_err(ApiError::internal)?;
    if !hosts.is_empty() {
        if let Err(error) = state
            .store
            .audit
            .append(
                Some(id),
                AuditPhase::Approved,
                "session.untainted",
                None,
                json!({"was_tainted_by": hosts}),
            )
            .await
        {
            tracing::error!(%error, "failed to write audit entry");
        }
    }
    let session = require_session(&state, id).await?;
    Ok(Json(session.into()))
}

pub(crate) async fn cancel_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    let lock = state.session_lock(id);
    let _guard = lock.lock().await;
    let session = require_session(&state, id).await?;
    if session.status.is_terminal() {
        return Err(ApiError::conflict("session is already terminal"));
    }
    if let Ok(agent) = state
        .store
        .get_agent_version(&session.agent, &session.agent_version)
        .await
    {
        let _ = state
            .fluxvm
            .guest_request(
                session.sandbox_id,
                agent.manifest.runtime_port,
                Method::POST,
                "cancel",
                Some(&json!({})),
            )
            .await;
    }
    // Persist the terminal event before the terminal state so an SSE client can
    // never observe terminal=true and exit before the event reaches the journal.
    state
        .store
        .append_event(id, "session.cancelled", json!({}))
        .await
        .map_err(ApiError::internal)?;
    let updated = state
        .store
        .update_session(id, |s| s.status = SessionStatus::Cancelled)
        .await
        .map_err(ApiError::internal)?;
    let _ = try_release_sandbox(&state, &updated).await;
    let latest = state.store.get_session(id).await.unwrap_or(updated);
    Ok((StatusCode::ACCEPTED, Json(latest.into())))
}

async fn hibernate_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<SessionView>> {
    hibernate_session_inner(&state, id).await.map(Json)
}

/// Turn the known FluxVM hibernate failures into advice a user can act on, keeping the original text appended.
/// Pure over the error string; anything unrecognised is returned unchanged.
fn hibernate_hint(error: &str) -> String {
    let lower = error.to_ascii_lowercase();
    let hint = if error.contains("snapshot_sandbox requires BackendKind::FluxVm") {
        "This sandbox's template uses a backend that cannot be snapshotted. Hibernate needs a template on FluxVM's microVM backend (\"flux-vm\")."
    } else if lower.contains("permission denied") {
        "FluxVM cannot write the snapshot. The snapshot directory (ZYVOR_AGENT_SNAPSHOT_DIR) must be writable by FluxVM: owned by root and not under /home."
    } else if lower.contains("timed out") || lower.contains("timeout") {
        "The snapshot timed out, which usually means a large guest memory. Try a smaller memory_mib in the template or a newer FluxVM."
    } else {
        return error.to_string();
    };
    format!("{hint} (FluxVM said: {error})")
}

async fn hibernate_session_inner(state: &AppState, id: Uuid) -> ApiResult<SessionView> {
    let lock = state.session_lock(id);
    let _guard = lock.lock().await;
    let session = require_session(state, id).await?;
    if session.status != SessionStatus::Running {
        return Err(ApiError::conflict("only running sessions can hibernate"));
    }
    // The counters may not survive the cell being stopped.
    crate::net_watch::read(state, &session).await;
    let agent = state
        .store
        .get_agent_version(&session.agent, &session.agent_version)
        .await
        .map_err(ApiError::internal)?;

    let transitioned = state
        .store
        .compare_and_set_status(id, SessionStatus::Running, SessionStatus::Hibernating)
        .await
        .map_err(ApiError::internal)?;
    if transitioned.is_none() {
        return Err(ApiError::conflict(
            "session state changed while hibernating",
        ));
    }

    let operation = async {
        state
            .fluxvm
            .guest_request(
                session.sandbox_id,
                agent.manifest.runtime_port,
                Method::POST,
                "checkpoint",
                Some(&json!({})),
            )
            .await
            .map_err(ApiError::bad_gateway)?;
        tokio::fs::create_dir_all(&state.config.snapshot_dir)
            .await
            .map_err(|e| ApiError {
                status: StatusCode::INTERNAL_SERVER_ERROR,
                message: hibernate_hint(&e.to_string()),
            })?;
        let snapshot = crate::snapshots::snapshot_path(&state.config.snapshot_dir, id);
        let snapshot_string = snapshot.to_string_lossy().into_owned();
        state
            .fluxvm
            .snapshot(session.sandbox_id, &snapshot_string)
            .await
            .map_err(|e| ApiError {
                status: StatusCode::BAD_GATEWAY,
                message: hibernate_hint(&e.to_string()),
            })?;
        state
            .fluxvm
            .pause(session.sandbox_id)
            .await
            .map_err(ApiError::bad_gateway)?;
        Ok::<_, ApiError>(snapshot)
    }
    .await;

    let snapshot = match operation {
        Ok(snapshot) => snapshot,
        Err(error) => {
            let _ = state
                .store
                .update_session(id, |s| s.status = SessionStatus::Running)
                .await;
            let _ = state
                .store
                .append_event(
                    id,
                    "session.hibernate.failed",
                    json!({"error": error.message.clone()}),
                )
                .await;
            return Err(error);
        }
    };

    let updated = state
        .store
        .update_session(id, |s| s.status = SessionStatus::Hibernated)
        .await
        .map_err(ApiError::internal)?;
    state
        .store
        .append_event(
            id,
            "session.hibernated",
            json!({"snapshot": snapshot.file_name().and_then(|s| s.to_str())}),
        )
        .await
        .map_err(ApiError::internal)?;
    Ok(updated.into())
}

async fn resume_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<SessionView>> {
    let lock = state.session_lock(id);
    let _guard = lock.lock().await;
    let session = require_session(&state, id).await?;
    if session.status != SessionStatus::Hibernated {
        return Err(ApiError::conflict("session is not hibernated"));
    }
    state
        .fluxvm
        .resume(session.sandbox_id)
        .await
        .map_err(ApiError::bad_gateway)?;
    let updated = state
        .store
        .update_session(id, |s| s.status = SessionStatus::Running)
        .await
        .map_err(ApiError::internal)?;
    state
        .store
        .append_event(id, "session.resumed", json!({}))
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(updated.into()))
}

/// Why this session cannot be forked right now, or `None`. A fork is a byte-for-byte copy of the running cell, so
/// anything the copy cannot be given its own version of is refused rather than shared between two sessions.
const FORK_NOT_RUNNING: &str = "only a running session can be forked";

fn fork_blocker(
    session: &SessionRecord,
    manifest: &crate::model::AgentManifest,
    pending_approvals: usize,
    intercepted_credentials: bool,
    guest_status: &str,
) -> Option<String> {
    use crate::model::CellBackend;
    if session.status != SessionStatus::Running {
        return Some(FORK_NOT_RUNNING.into());
    }
    if matches!(
        manifest.cell_backend,
        Some(CellBackend::Qemu | CellBackend::Firecracker)
    ) {
        return Some("FluxVM forks only a cell on its flux-vm backend with the in-tree KVM engine; this agent asks for the QEMU or Firecracker engine (cell_backend)".into());
    }
    if !manifest.confidential.is_off() || session.confidential.is_some() {
        return Some(
            "a confidential cell's memory is sealed to its own VM and cannot be copied".into(),
        );
    }
    if manifest.browser_port.is_some() || manifest.browser.is_some() {
        return Some("a browser cell cannot be forked: its profile and network identity belong to one session".into());
    }
    if manifest.gpus.is_some() {
        return Some("a cell with an assigned GPU cannot be forked".into());
    }
    if manifest.home_volume.is_some() {
        return Some(
            "a cell with a home volume cannot be forked: a volume attaches to one sandbox".into(),
        );
    }
    if session.agent_paused_reason.is_some() {
        return Some("the session's agent is paused; resume it before forking".into());
    }
    if pending_approvals > 0 {
        return Some(format!(
            "the session has {pending_approvals} pending approval(s); decide them first, a fork does not inherit them"
        ));
    }
    if intercepted_credentials {
        return Some("the agent holds intercepted credentials whose surrogates are bound to this session's capability; a fork cannot be given its own".into());
    }
    // Between the copy and the re-key the child still holds the parent's identity, so it must not be running a call.
    if guest_status != "waiting" {
        return Some(format!(
            "the agent is {guest_status}, not waiting for steering; a fork is allowed only while it is idle, so the copy cannot act under the parent's identity before it is re-keyed"
        ));
    }
    None
}

/// The record for a fork's child. The child keeps the parent's agent version, input, owner and expiry, and it
/// carries over everything a fork must not escape: taint, the write and tool-call counts, and the shadow flag. It gets
/// its own id, sandbox and capability token, no request id and no approvals, and `parent_session_id` stays empty
/// (that is delegation). `guest_seq` is the guest event sequence at the fork: the copied worker already holds those
/// events, so the child must not journal them again.
fn fork_child_record(
    parent: &SessionRecord,
    id: Uuid,
    sandbox_id: Uuid,
    capability_token: String,
    guest_seq: u64,
    now: chrono::DateTime<Utc>,
) -> SessionRecord {
    SessionRecord {
        id,
        agent: parent.agent.clone(),
        agent_version: parent.agent_version.clone(),
        sandbox_id,
        status: SessionStatus::Creating,
        input: parent.input.clone(),
        created_at: now,
        updated_at: now,
        last_event_seq: 0,
        guest_event_cursor: guest_seq,
        request_id: None,
        start_policy: parent.start_policy,
        start_mode: SessionStartMode::Cold,
        startup_ms: None,
        expires_at: parent.expires_at,
        sandbox_released: false,
        capability_token,
        error: None,
        parent_session_id: None,
        forked_from: Some(crate::model::ForkedFrom {
            session_id: parent.id,
            seq: parent.last_event_seq,
        }),
        rerun_of: None,
        user_id: parent.user_id.clone(),
        project_id: parent.project_id,
        project_proposals: parent.project_proposals,
        tool_limits: parent.tool_limits.clone(),
        tainted_by: parent.tainted_by.clone(),
        taint_held: parent.taint_held,
        writes: parent.writes,
        tool_calls: parent.tool_calls,
        mcp_calls: parent.mcp_calls.clone(),
        shadow: parent.shadow,
        waiting: false,
        confidential: None,
        agent_paused_reason: None,
        browse: Default::default(),
    }
}

/// Journal that a fork child failed and release its sandbox, so a half-made fork never lingers as a running cell.
async fn abandon_fork_child(state: &AppState, child: &SessionRecord, message: &str) {
    let _ = state
        .store
        .append_event(child.id, "session.failed", json!({"error": message}))
        .await;
    let _ = state
        .store
        .update_session(child.id, |s| {
            s.status = SessionStatus::Failed;
            s.error = Some(message.to_string());
        })
        .await;
    if let Some(failed) = state.store.get_session(child.id).await {
        let _ = try_release_sandbox(state, &failed).await;
    }
}

/// `POST /v1/sessions/{id}/fork` (operator only, and only with `ZYVOR_AGENT_FORK=1`): branch a running session from
/// its current moment. The parent keeps running. The child is a new session in a FluxVM fork of the parent's cell:
/// same agent version and input, its own id and capability token, the parent's user (so spend goes to the same
/// budget), and the parent's taint and counters. A session that cannot be forked is refused with 409 and a reason;
/// it is never replaced by a fresh rerun.
async fn fork_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    if !state.config.fork_enabled {
        return Err(ApiError::conflict(
            "forking sessions is off; set ZYVOR_AGENT_FORK=1 on a host whose FluxVM fork has been verified",
        ));
    }
    let parent_lock = state.session_lock(id);
    let _parent_guard = parent_lock.lock().await;
    let parent = require_session(&state, id).await?;
    // A session that is not running has no live guest to ask (a failed or finished one has released its sandbox),
    // so refuse it before the status call, which would otherwise surface as a 502.
    if parent.status != SessionStatus::Running {
        return Err(ApiError::conflict(FORK_NOT_RUNNING));
    }
    let agent = state
        .store
        .get_agent_version(&parent.agent, &parent.agent_version)
        .await
        .map_err(ApiError::internal)?;
    if let Some(why) = state.store.halt.blocked(&agent.name).await {
        return Err(ApiError::locked(why));
    }
    let pending = state
        .store
        .approvals_of_session(id)
        .await
        .iter()
        .filter(|a| a.status == ApprovalStatus::Pending)
        .count();
    let intercepted = state.mitm.is_some()
        && !crate::mitm::surrogates(
            &state.credentials,
            &agent.manifest.credentials,
            &parent.capability_token,
        )
        .is_empty();
    // Fork only an idle worker (see `fork_blocker`); the status call also proves the guest answers.
    let guest_status = match state
        .fluxvm
        .guest_request(
            parent.sandbox_id,
            agent.manifest.runtime_port,
            Method::GET,
            "status",
            None,
        )
        .await
    {
        Ok(value) => serde_json::from_value::<GuestStatusResponse>(value)
            .map(|s| s.status)
            .unwrap_or_default(),
        Err(error) => return Err(ApiError::bad_gateway(error)),
    };
    if let Some(why) = fork_blocker(
        &parent,
        &agent.manifest,
        pending,
        intercepted,
        &guest_status,
    ) {
        return Err(ApiError::conflict(why));
    }

    // Admission is the same agent-wide cap a new session meets; held, like `create_session_for`, until the child exists.
    let agent_lock = state.session_create_lock(&agent.name);
    let _agent_guard = agent_lock.lock().await;
    if let Some(max) = agent.manifest.max_concurrent_sessions {
        if state.store.count_non_terminal_for_agent(&agent.name).await >= max {
            return Err(ApiError::too_many(format!(
                "agent '{}' reached max_concurrent_sessions ({max})",
                agent.name
            )));
        }
    }

    // Quiesce the guest the way hibernate does, and learn the event sequence the copy will already hold.
    let checkpoint = state
        .fluxvm
        .guest_request(
            parent.sandbox_id,
            agent.manifest.runtime_port,
            Method::POST,
            "checkpoint",
            Some(&json!({})),
        )
        .await
        .map_err(ApiError::bad_gateway)?;
    let guest_seq = checkpoint
        .get("seq")
        .and_then(Value::as_u64)
        .unwrap_or(parent.guest_event_cursor);

    let child_id = Uuid::new_v4();
    let name_prefix = format!("agent-{}-fork", &child_id.simple().to_string()[..12]);
    let sandbox = state
        .fluxvm
        .fork(parent.sandbox_id, &name_prefix)
        .await
        .map_err(|error| match error {
            crate::fluxvm::ForkError::Refused(why) => ApiError::conflict(why),
            crate::fluxvm::ForkError::Failed(error) => ApiError::bad_gateway(format!("{error:#}")),
        })?;

    let _child_guard = state.session_lock(child_id).lock_owned().await;
    let child = fork_child_record(
        &parent,
        child_id,
        sandbox.id,
        random_capability(),
        guest_seq,
        Utc::now(),
    );
    if let Err(error) = state.store.save_session(child.clone()).await {
        let _ = state.fluxvm.delete(sandbox.id).await;
        return Err(ApiError::internal(error));
    }
    if let Err(error) = state
        .store
        .append_event(
            child_id,
            "session.forked",
            json!({
                "forked_from": parent.id,
                "forked_at_seq": parent.last_event_seq,
                "sandbox_id": sandbox.id,
                "agent_version": child.agent_version,
                "tainted_by": child.tainted_by,
                "writes": child.writes,
                "tool_calls": child.tool_calls,
            }),
        )
        .await
    {
        let message = format!("persisting session.forked: {error:#}");
        abandon_fork_child(&state, &child, &message).await;
        return Err(ApiError::internal(error));
    }

    // The copy wakes up as the parent: same session id, capability and broker in its worker. Give it its own before
    // anything else, or fail and release it. A worker that has no `/rekey` (an older image) makes the fork impossible.
    let rekey = async {
        wait_for_guest_agent_ready(&state, sandbox.id).await?;
        let host = match state.config.egress_advertise_host.as_deref() {
            Some(v) => v.to_string(),
            None => {
                with_timeout(
                    HEALTH_CHECK_ATTEMPT_TIMEOUT,
                    state.fluxvm.default_gateway(sandbox.id),
                )
                .await?
            }
        };
        confine_sandbox(&state, &child, &agent, &host).await?;
        let (broker, proxy) = egress_endpoints(&state, &child, &host);
        with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.guest_request(
                sandbox.id,
                agent.manifest.runtime_port,
                Method::POST,
                "rekey",
                Some(&json!({
                    "session_id": child.id,
                    "capability": child.capability_token,
                    "broker": broker,
                    "proxy": proxy,
                })),
            ),
        )
        .await?;
        Ok::<_, anyhow::Error>(())
    }
    .await;
    if let Err(error) = rekey {
        let message = format!("re-keying the forked cell: {error:#}");
        abandon_fork_child(&state, &child, &message).await;
        let api = if message.contains("404") {
            ApiError::conflict("this cell's worker cannot be re-keyed (no /rekey); redeploy the agent on a current runtime image to make it forkable")
        } else {
            ApiError::bad_gateway(message)
        };
        let _ = state
            .store
            .audit
            .append(
                Some(id),
                AuditPhase::Failed,
                "session.fork",
                None,
                json!({"child_session_id": child_id, "error": api.message}),
            )
            .await;
        return Err(api);
    }

    // The loop breaker's running count is the parent's: the fork continues it rather than starting over.
    {
        let mut all = state.repeats.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(track) = all.get(&id).cloned() {
            all.insert(child_id, track);
        }
    }
    let updated = state
        .store
        .update_session(child_id, |s| s.status = SessionStatus::Running)
        .await
        .map_err(ApiError::internal)?;
    if let Err(error) = state
        .store
        .append_event(
            child_id,
            "session.running",
            json!({"start_mode": updated.start_mode, "forked_from": parent.id}),
        )
        .await
    {
        tracing::warn!(session = %child_id, %error, "failed to journal session.running for a fork");
    }
    // The parent's side: observability only, the child already exists and owns its sandbox.
    if let Err(error) = state
        .store
        .append_event(
            id,
            "session.fork_created",
            json!({"child_session_id": child_id, "child_sandbox_id": sandbox.id}),
        )
        .await
    {
        tracing::warn!(session = %id, %error, "failed to journal session.fork_created");
    }
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(id),
            AuditPhase::Performed,
            "session.fork",
            None,
            json!({"child_session_id": child_id, "child_sandbox_id": sandbox.id}),
        )
        .await
    {
        tracing::error!(%error, "failed to write audit entry");
    }
    Ok((StatusCode::CREATED, Json(updated.into())))
}

async fn delete_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let lock = state.session_lock(id);
    let _guard = lock.lock().await;
    let session = require_session(&state, id).await?;
    crate::net_watch::read(&state, &session).await;
    state
        .fluxvm
        .delete(session.sandbox_id)
        .await
        .map_err(ApiError::bad_gateway)?;
    crate::net_watch::stopped(&state, id).await;
    crate::snapshots::remove_session_snapshot(&state, id).await;
    state
        .store
        .append_event(id, "session.deleted", json!({}))
        .await
        .map_err(ApiError::internal)?;
    state
        .store
        .update_session(id, |s| {
            if !s.status.is_terminal() {
                s.status = SessionStatus::Cancelled;
            }
            s.sandbox_released = true;
        })
        .await
        .map_err(ApiError::internal)?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /v1/sessions/{id}/purge` (operator): erases an ended session's record and event log from the runtime. Refused (409)
/// while the session is still live or its sandbox has not been released: delete it first (`DELETE /v1/sessions/{id}`).
/// The audit journal keeps its rows for the session and gains a `session.purged` row with the agent, status and time, so
/// the erasure itself stays on record. Approvals, feedback and receipts that name the session are not changed.
async fn purge_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let lock = state.session_lock(id);
    let _guard = lock.lock().await;
    let session = require_session(&state, id).await?;
    if !session.status.is_terminal() {
        return Err(ApiError::conflict(
            "only an ended session can be purged; cancel it first",
        ));
    }
    if !session.sandbox_released {
        return Err(ApiError::conflict(
            "the session's sandbox is not released yet; delete the session first (DELETE /v1/sessions/{id})",
        ));
    }
    // Journal first: a purge that cannot be recorded does not happen.
    state
        .store
        .audit
        .append(
            Some(id),
            AuditPhase::Performed,
            "session.purged",
            Some(session.agent.clone()),
            json!({"agent": session.agent, "status": session.status, "ended_at": session.updated_at}),
        )
        .await
        .map_err(ApiError::internal)?;
    crate::git_publish::forget_session(&state, id).await;
    state
        .store
        .purge_session(id)
        .await
        .map_err(ApiError::internal)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn stream_events(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Query(query): Query<EventsQuery>,
) -> ApiResult<Sse<impl futures_core::Stream<Item = Result<Event, Infallible>>>> {
    require_session(&state, id).await?;
    let stream = async_stream::stream! {
        let mut cursor = query.after;
        loop {
            match state.store.events_after(id, cursor).await {
                Ok(events) => {
                    for item in events {
                        cursor = item.seq;
                        let data = serde_json::to_string(&item).unwrap_or_else(|_| "{}".into());
                        yield Ok(Event::default().id(item.seq.to_string()).event(item.kind.clone()).data(data));
                    }
                }
                Err(error) => {
                    yield Ok(Event::default().event("error").data(json!({"error": error.to_string()}).to_string()));
                    break;
                }
            }
            let terminal = state.store.get_session(id).await.map(|s| s.status.is_terminal()).unwrap_or(true);
            if terminal { break; }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    };
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

async fn require_session(state: &AppState, id: Uuid) -> ApiResult<SessionRecord> {
    state
        .store
        .get_session(id)
        .await
        .ok_or_else(|| ApiError::not_found("session not found"))
}

pub async fn sync_loop(state: Arc<AppState>) {
    let interval = Duration::from_millis(state.config.sync_interval_ms.max(50));
    loop {
        let sessions = state.store.active_sessions().await;
        for candidate in sessions {
            let lock = state.session_lock(candidate.id);
            let _guard = lock.lock().await;
            let Some(session) = state.store.get_session(candidate.id).await else {
                continue;
            };
            if !matches!(
                session.status,
                SessionStatus::Creating | SessionStatus::Running
            ) {
                continue;
            }
            let session_id = session.id;
            if let Err(error) = sync_session(&state, session).await {
                tracing::debug!(session = %session_id, %error, "agent session sync skipped");
                continue;
            }
            if let Some(updated) = state.store.get_session(session_id).await {
                if updated.status.is_terminal() && !updated.sandbox_released {
                    if let Err(error) = try_release_sandbox(&state, &updated).await {
                        tracing::debug!(session = %updated.id, %error, "terminal sandbox cleanup deferred");
                    }
                }
            }
        }
        tokio::time::sleep(interval).await;
    }
}

/// Keep `SessionRecord::waiting` in step with the guest: it pauses on `session.waiting` and goes back to work on
/// `session.running`; a finished session is never waiting.
fn note_waiting(session: &mut SessionRecord, kind: &str) {
    match kind {
        "session.waiting" => session.waiting = true,
        "session.running" | "session.result" | "session.failed" | "session.cancelled" => {
            session.waiting = false
        }
        _ => {}
    }
}

async fn data_policy_for_events(
    state: &AppState,
    session: Uuid,
) -> Result<Option<crate::data_policy::DataPolicy>> {
    crate::data_policy::load(state).await.map_err(|why| {
        tracing::warn!(%session, %why, "session events held until the data policy can be read");
        anyhow::anyhow!(why)
    })
}

async fn sync_session(state: &Arc<AppState>, session: SessionRecord) -> Result<()> {
    let agent = state
        .store
        .get_agent_version(&session.agent, &session.agent_version)
        .await?;
    let path = format!("events?after={}", session.guest_event_cursor);
    let value = state
        .fluxvm
        .guest_request(
            session.sandbox_id,
            agent.manifest.runtime_port,
            Method::GET,
            &path,
            None,
        )
        .await?;
    let events: GuestEventsResponse = serde_json::from_value(value)?;
    let mut cursor = session.guest_event_cursor;
    // While the policy cannot be read, nothing is taken in: the cursor stays and the events are asked for again.
    let data_policy = if events.items.is_empty() {
        None
    } else {
        data_policy_for_events(state, session.id).await?
    };
    for mut event in events.items {
        if event.seq <= cursor {
            continue;
        }
        cursor = event.seq;
        // `host.*` is the runtime's own: an event the sandbox sends under that name would pass for a tool call the host relayed
        if event.kind.starts_with("host.") {
            continue;
        }
        crate::data_policy::screen_event(
            state,
            data_policy.as_ref(),
            &session,
            &event.kind,
            &mut event.data,
        )
        .await?;
        state
            .store
            .append_event(session.id, event.kind.clone(), event.data.clone())
            .await?;
        match event.kind.as_str() {
            "session.result" => {
                state
                    .store
                    .update_session(session.id, |s| s.status = SessionStatus::Completed)
                    .await?;
            }
            "session.failed" => {
                let error = event
                    .data
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                state
                    .store
                    .update_session(session.id, |s| {
                        s.status = SessionStatus::Failed;
                        s.error = error.clone();
                    })
                    .await?;
            }
            "session.cancelled" => {
                state
                    .store
                    .update_session(session.id, |s| s.status = SessionStatus::Cancelled)
                    .await?;
            }
            "delegate.request" => {
                spawn_delegation(state, session.id, &event.data);
            }
            "approval.requested" => {
                record_approval_request(state, session.id, event.seq, &event.data).await?;
            }
            "goal.plan_proposed" => {
                crate::goal_plan::record_proposal(state, &session, &event.data).await;
            }
            "suggestion.propose" => {
                crate::suggestions::record_proposal(state, &session, &agent.manifest, &event.data)
                    .await;
            }
            "project.propose" => {
                crate::project_context::record_proposal(state, session.id, &event.data).await;
            }
            "memory.propose" => {
                crate::memory::record_proposal(state, &session, &agent.manifest, &event.data).await;
            }
            "card.propose" => {
                crate::card::record_card(state, &session, &agent.manifest, &event.data).await;
            }
            _ => {}
        }
        state
            .store
            .update_session(session.id, |s| {
                s.guest_event_cursor = cursor;
                note_waiting(s, &event.kind);
            })
            .await?;
    }
    if !state
        .store
        .get_session(session.id)
        .await
        .is_some_and(|s| s.status.is_terminal())
    {
        let value = state
            .fluxvm
            .guest_request(
                session.sandbox_id,
                agent.manifest.runtime_port,
                Method::GET,
                "status",
                None,
            )
            .await?;
        let guest: GuestStatusResponse = serde_json::from_value(value)?;
        if guest.status == "failed" {
            let message = guest
                .error
                .clone()
                .unwrap_or_else(|| "guest worker reported failure".to_string());
            let mut data = json!({ "error": message });
            crate::data_policy::screen_event(
                state,
                data_policy_for_events(state, session.id).await?.as_ref(),
                &session,
                "session.failed",
                &mut data,
            )
            .await?;
            let error = guest
                .error
                .is_some()
                .then(|| data["error"].as_str().map(str::to_string))
                .flatten();
            state
                .store
                .append_event(session.id, "session.failed", data)
                .await?;
            state
                .store
                .update_session(session.id, |s| {
                    s.status = SessionStatus::Failed;
                    s.error = error.clone();
                })
                .await?;
        }
    }
    Ok(())
}

pub async fn auto_hibernate_loop(state: Arc<AppState>) {
    let interval = Duration::from_millis(state.config.idle_scan_interval_ms.max(250));
    loop {
        tokio::time::sleep(interval).await;
        for session in state.store.list_sessions().await {
            if session.status != SessionStatus::Running {
                continue;
            }
            let agent = match state
                .store
                .get_agent_version(&session.agent, &session.agent_version)
                .await
            {
                Ok(agent) => agent,
                Err(error) => {
                    tracing::warn!(session = %session.id, %error, "auto-hibernate skipped: agent version missing");
                    continue;
                }
            };
            let Some(idle_secs) = agent.manifest.idle_hibernate_seconds.filter(|v| *v > 0) else {
                continue;
            };
            let idle_for = Utc::now()
                .signed_duration_since(session.updated_at)
                .num_seconds();
            if idle_for < idle_secs as i64 {
                continue;
            }

            // Never freeze an agent merely because it has been quiet. The guest
            // explicitly reports `waiting` only while blocked in ctx.nextSteer().
            let guest = match state
                .fluxvm
                .guest_request(
                    session.sandbox_id,
                    agent.manifest.runtime_port,
                    Method::GET,
                    "status",
                    None,
                )
                .await
                .and_then(|value| {
                    serde_json::from_value::<GuestStatusResponse>(value)
                        .map_err(anyhow::Error::from)
                }) {
                Ok(guest) => guest,
                Err(_) => continue,
            };
            if guest.status != "waiting" {
                continue;
            }

            match hibernate_session_inner(&state, session.id).await {
                Ok(_) => {
                    tracing::info!(session = %session.id, idle_secs, "auto-hibernated waiting agent session")
                }
                Err(error) if error.status == StatusCode::CONFLICT => {}
                Err(error) => {
                    tracing::warn!(session = %session.id, error = %error.message, "auto-hibernate failed")
                }
            }
        }
    }
}

pub async fn expiry_loop(state: Arc<AppState>) {
    let interval = Duration::from_millis(state.config.expiry_scan_interval_ms.max(250));
    loop {
        tokio::time::sleep(interval).await;
        let now = Utc::now();
        for candidate in state.store.list_sessions().await {
            if candidate.status.is_terminal()
                || candidate
                    .expires_at
                    .as_ref()
                    .is_none_or(|deadline| deadline > &now)
            {
                continue;
            }
            let lock = state.session_lock(candidate.id);
            let _guard = lock.lock().await;
            let session = match state.store.get_session(candidate.id).await {
                Some(session) => session,
                None => continue,
            };
            if session.status.is_terminal()
                || session
                    .expires_at
                    .as_ref()
                    .is_none_or(|deadline| deadline > &Utc::now())
            {
                continue;
            }
            crate::net_watch::read(&state, &session).await;
            if let Err(error) = state.fluxvm.delete(session.sandbox_id).await {
                tracing::warn!(
                    session = %session.id,
                    sandbox = %session.sandbox_id,
                    %error,
                    "expired session sandbox delete failed; will retry"
                );
                continue;
            }
            crate::net_watch::stopped(&state, session.id).await;
            crate::snapshots::remove_session_snapshot(&state, session.id).await;
            if let Err(error) = state
                .store
                .append_event(
                    session.id,
                    "session.expired",
                    json!({"expires_at": session.expires_at.as_ref()}),
                )
                .await
            {
                tracing::warn!(session = %session.id, %error, "failed to journal session expiry");
                continue;
            }
            if let Err(error) = state
                .store
                .update_session(session.id, |s| {
                    s.status = SessionStatus::Expired;
                    s.sandbox_released = true;
                })
                .await
            {
                tracing::warn!(session = %session.id, %error, "failed to persist session expiry");
                continue;
            }
            tracing::info!(session = %session.id, "expired agent session");
        }
    }
}

async fn try_release_sandbox(state: &AppState, session: &SessionRecord) -> Result<()> {
    if session.sandbox_released {
        return Ok(());
    }
    crate::net_watch::read(state, session).await;
    state.fluxvm.delete(session.sandbox_id).await?;
    crate::net_watch::stopped(state, session.id).await;
    crate::snapshots::remove_session_snapshot(state, session.id).await;
    state
        .store
        .update_session(session.id, |s| s.sandbox_released = true)
        .await?;
    tracing::info!(
        session = %session.id,
        sandbox = %session.sandbox_id,
        "released terminal agent sandbox"
    );
    Ok(())
}

pub async fn terminal_cleanup_loop(state: Arc<AppState>) {
    let interval = Duration::from_millis(state.config.sync_interval_ms.max(250));
    loop {
        tokio::time::sleep(interval).await;
        for candidate in state.store.list_sessions().await {
            if !candidate.status.is_terminal() || candidate.sandbox_released {
                continue;
            }
            let lock = state.session_lock(candidate.id);
            let _guard = lock.lock().await;
            let Some(session) = state.store.get_session(candidate.id).await else {
                continue;
            };
            if !session.status.is_terminal() || session.sandbox_released {
                continue;
            }
            if let Err(error) = try_release_sandbox(&state, &session).await {
                tracing::warn!(
                    session = %session.id,
                    sandbox = %session.sandbox_id,
                    %error,
                    "terminal agent sandbox cleanup failed; will retry"
                );
            }
        }
    }
}

fn spawn_delegation(state: &Arc<AppState>, parent: Uuid, data: &Value) {
    let target = data
        .get("agent")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if target.is_empty() {
        return;
    }
    let input = data.get("input").cloned().unwrap_or(Value::Null);
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let user_id = state
            .store
            .get_session(parent)
            .await
            .and_then(|p| p.user_id);
        let request = CreateSessionRequest {
            agent: target.clone(),
            input,
            ttl_seconds: None,
            request_id: Some(format!("delegate:{parent}:{}", Uuid::new_v4().simple())),
            start_policy: SessionStartPolicy::PreferWarm,
            parent_session_id: Some(parent),
            rerun_of: None,
            user_id,
        };
        match create_session(State(state.clone()), Json(request)).await {
            Ok((_, Json(view))) => {
                let _ = state
                    .store
                    .append_event(
                        parent,
                        "session.delegated",
                        json!({"session_id": view.id, "agent": view.agent}),
                    )
                    .await;
            }
            Err(error) => {
                let _ = state
                    .store
                    .append_event(
                        parent,
                        "session.delegate.failed",
                        json!({"agent": target, "error": error.message()}),
                    )
                    .await;
            }
        }
    });
}

async fn record_approval_request(
    state: &AppState,
    session_id: Uuid,
    seq: u64,
    data: &Value,
) -> Result<()> {
    if state
        .store
        .approval_for_event(session_id, seq)
        .await
        .is_some()
    {
        return Ok(());
    }
    let prompt = data
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if prompt.is_empty() {
        return Ok(());
    }
    let record = ApprovalRecord {
        id: Uuid::new_v4(),
        session_id,
        kind: ApprovalKind::Custom,
        subject: None,
        planned_action: None,
        prompt,
        status: ApprovalStatus::Pending,
        comment: None,
        created_at: Utc::now(),
        decided_at: None,
        source_seq: Some(seq),
        grant_scope: None,
        preview: None,
        broker_held: false,
        apply_error: None,
        decided_by: None,
    };
    state.store.save_approval(record.clone()).await?;
    audit_approval_planned(state, &record).await;
    Ok(())
}

/// Append the "planned" journal entry for a freshly opened approval. Audit
/// failures are logged, not propagated: an unwritable journal must not wedge
/// a session, and the failure is itself visible in the logs.
pub(crate) async fn audit_approval_planned(state: &AppState, record: &ApprovalRecord) {
    let result = state
        .store
        .audit
        .append(
            Some(record.session_id),
            AuditPhase::Planned,
            format!("approval.{}", record.kind.as_str()),
            record.subject.clone(),
            json!({
                "approval_id": record.id,
                "prompt": record.prompt,
                "planned_action": record.planned_action,
            }),
        )
        .await;
    if let Err(error) = result {
        tracing::error!(%error, approval_id = %record.id, "failed to write audit entry");
    }
    crate::notify::approval_requested(state, record);
    crate::second_opinion::requested(state, record.id);
}

async fn delegate_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Json(req): Json<DelegateRequest>,
) -> ApiResult<(StatusCode, Json<SessionView>)> {
    let parent = require_session(&state, id).await?;
    if parent.status != SessionStatus::Running {
        return Err(ApiError::conflict("session is not running"));
    }
    let (status, Json(view)) = create_session(
        State(state.clone()),
        Json(CreateSessionRequest {
            agent: req.agent,
            input: req.input,
            ttl_seconds: None,
            request_id: Some(format!("delegate:{id}:{}", Uuid::new_v4().simple())),
            start_policy: SessionStartPolicy::PreferWarm,
            parent_session_id: Some(id),
            rerun_of: None,
            user_id: parent.user_id.clone(),
        }),
    )
    .await?;
    let _ = state
        .store
        .append_event(
            id,
            "session.delegated",
            json!({"session_id": view.id, "agent": view.agent}),
        )
        .await;
    Ok((status, Json(view)))
}

/// A request header's value as text, if present and valid UTF-8.
pub(crate) fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

#[derive(Debug, serde::Deserialize)]
struct AuditQuery {
    #[serde(default)]
    session_id: Option<Uuid>,
    #[serde(default)]
    limit: Option<usize>,
    /// `export/audit` only: `ocsf` returns newline-delimited OCSF events instead of JSON.
    #[serde(default)]
    format: Option<String>,
}

/// Default and maximum page size for `GET /v1/audit`.
const AUDIT_DEFAULT_LIMIT: usize = 200;
const AUDIT_MAX_LIMIT: usize = 5000;

async fn list_audit(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Query(query): Query<AuditQuery>,
) -> ApiResult<Json<Value>> {
    // Operator console: recent journal only (not a trajectory export).
    let limit = query
        .limit
        .unwrap_or(AUDIT_DEFAULT_LIMIT)
        .clamp(1, AUDIT_MAX_LIMIT.min(500));
    let chain = state
        .store
        .audit
        .verify()
        .await
        .map_err(ApiError::internal)?;
    if let Some(uid) = principal.user() {
        // Only this user's rows. The chain verdict is global, but its size is not shown.
        let mut mine = authz::session_ids_of(&state, uid).await;
        if let Some(sid) = query.session_id {
            mine.retain(|id| *id == sid);
        }
        let items = state
            .store
            .audit
            .list_for_sessions(&mine, limit)
            .await
            .map_err(ApiError::internal)?;
        return Ok(Json(
            json!({"items": items, "chain": {"chain_ok": chain.chain_ok}, "export": false}),
        ));
    }
    let items = state
        .store
        .audit
        .list(query.session_id, limit)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(
        json!({"items": items, "chain": chain, "export": false}),
    ))
}

/// Full audit/trajectory export — requires X-Merion-Export-Token (training default off).
async fn export_audit(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<AuditQuery>,
) -> ApiResult<Response> {
    let ocsf = match query.format.as_deref() {
        None | Some("json") => false,
        Some("ocsf") => true,
        Some(other) => {
            return Err(ApiError::bad_request(format!(
                "unknown format `{other}`; use json or ocsf"
            )))
        }
    };
    let export = header_str(&headers, "x-merion-export-token");
    state
        .export_tokens
        .authorize(export, "audit")
        .await
        .map_err(ApiError::forbidden)?;
    let limit = query
        .limit
        .unwrap_or(AUDIT_MAX_LIMIT)
        .clamp(1, AUDIT_MAX_LIMIT);
    let items = state
        .store
        .audit
        .list(query.session_id, limit)
        .await
        .map_err(ApiError::internal)?;
    let chain = state
        .store
        .audit
        .verify()
        .await
        .map_err(ApiError::internal)?;
    let _ = state
        .store
        .audit
        .append(
            query.session_id,
            AuditPhase::Performed,
            "merion.audit.exported",
            None,
            json!({"limit": limit}),
        )
        .await;
    if ocsf {
        // The chain verdict rides in a header so the body stays pure NDJSON.
        let verdict = if chain.chain_ok { "ok" } else { "broken" };
        return Ok((
            [
                (
                    axum::http::header::CONTENT_TYPE,
                    "application/x-ndjson; charset=utf-8",
                ),
                (
                    axum::http::HeaderName::from_static("x-merion-audit-chain"),
                    verdict,
                ),
            ],
            crate::ocsf::to_ndjson(&items),
        )
            .into_response());
    }
    Ok(Json(json!({"items": items, "chain": chain, "export": true})).into_response())
}

#[derive(Debug, serde::Deserialize)]
struct PinQuery {
    /// Clear only this program path; absent clears every pin of the agent.
    #[serde(default)]
    path: Option<String>,
}

/// Programs whose hash the runtime remembered for an agent (trust on first use). Operator only.
async fn list_binary_pins(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    if state.store.get_agent(&name).await.is_none() {
        return Err(ApiError::not_found("agent not found"));
    }
    let pins = crate::binary_id::list_pins(&state.config.state_dir, &name)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(json!({
        "agent": name,
        "pins": pins.into_iter().map(|(path, sha256)| json!({"path": path, "sha256": sha256})).collect::<Vec<_>>(),
    })))
}

/// Forget remembered hashes so a rebuilt program is trusted afresh. Operator only, and journaled.
async fn clear_binary_pins(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Query(query): Query<PinQuery>,
) -> ApiResult<Json<Value>> {
    if state.store.get_agent(&name).await.is_none() {
        return Err(ApiError::not_found("agent not found"));
    }
    let removed =
        crate::binary_id::clear_pins(&state.config.state_dir, &name, query.path.as_deref())
            .await
            .map_err(ApiError::internal)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.binary_pins.cleared",
            Some(name.clone()),
            json!({"removed": removed, "path": query.path}),
        )
        .await;
    Ok(Json(json!({"agent": name, "removed": removed})))
}

/// Journal rows scanned for `policy-suggestions` unless `?limit=` says otherwise.
const SUGGEST_SCAN_DEFAULT: usize = 5000;
const SUGGEST_SCAN_MAX: usize = 50_000;

/// Keep: draft allow rules from an agent's denied egress. Operator only (user tokens never
/// reach this route). Nothing is applied: load a reviewed policy with `PUT …/policy`.
async fn get_policy_suggestions(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Query(query): Query<AuditQuery>,
) -> ApiResult<Json<Value>> {
    let agent = state
        .store
        .get_agent(&name)
        .await
        .ok_or_else(|| ApiError::not_found("agent not found"))?;
    let current = crate::policy::MerionPolicy::from_manifest(&agent.manifest);
    let sessions: std::collections::HashSet<Uuid> = state
        .store
        .list_sessions()
        .await
        .into_iter()
        .filter(|s| s.agent == name)
        .map(|s| s.id)
        .collect();
    let scan = query
        .limit
        .unwrap_or(SUGGEST_SCAN_DEFAULT)
        .clamp(1, SUGGEST_SCAN_MAX);
    let entries = state
        .store
        .audit
        .list(None, scan)
        .await
        .map_err(ApiError::internal)?;
    let suggestions = crate::advisor::suggest(&entries, &sessions, &current);
    let candidate = crate::advisor::candidate_policy(&current, &suggestions);
    let candidate_yaml = if suggestions.iter().any(|s| !s.needs_ack) {
        Some(candidate.to_yaml().map_err(ApiError::internal)?)
    } else {
        None
    };
    Ok(Json(json!({
        "agent": name,
        "scanned_rows": entries.len(),
        "suggestions": suggestions,
        "candidate_yaml": candidate_yaml,
        "note": "a draft, not applied: read it, sign it, then PUT it; suggestions with a High finding are not in candidate_yaml",
    })))
}

/// Keep: readable Sentinel policy as `merion.policy.yaml`.
async fn get_agent_policy(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Response> {
    let agent = state
        .store
        .get_agent(&name)
        .await
        .ok_or_else(|| ApiError::not_found("agent not found"))?;
    let yaml = crate::policy::MerionPolicy::from_manifest(&agent.manifest)
        .to_yaml()
        .map_err(ApiError::internal)?;
    Ok((
        [(
            axum::http::header::CONTENT_TYPE,
            "application/x-yaml; charset=utf-8",
        )],
        yaml,
    )
        .into_response())
}

/// Keep: replace policy from YAML; redeploys a new agent version (sessions keep old contract).
async fn put_agent_policy(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    headers: HeaderMap,
    body: String,
) -> ApiResult<Json<Value>> {
    let sig = header_str(&headers, "x-merion-policy-signature");
    state
        .policy_trust
        .verify_yaml(body.as_bytes(), sig)
        .map_err(ApiError::forbidden)?;
    let agent = state
        .store
        .get_agent(&name)
        .await
        .ok_or_else(|| ApiError::not_found("agent not found"))?;
    let policy = crate::policy::MerionPolicy::from_yaml(&body).map_err(ApiError::bad_request)?;
    policy.enforceable().map_err(ApiError::bad_request)?;
    let current = crate::policy::MerionPolicy::from_manifest(&agent.manifest);
    let risks = crate::policy_lint::review_change(Some(&current), &policy);
    let acked = header_str(&headers, "x-merion-policy-ack-risk") == Some("1");
    if crate::policy_lint::needs_ack(&risks) && !acked {
        return Err(ApiError::conflict(format!(
            "policy change widens access ({}); review it and resend with X-Merion-Policy-Ack-Risk: 1",
            crate::policy_lint::summarize_high(&risks)
        )));
    }
    let mut manifest = agent.manifest.clone();
    policy.apply_to_manifest(&mut manifest);
    let bundle_path = state
        .config
        .state_dir
        .join("agents")
        .join(&name)
        .join(&agent.version)
        .join("bundle.mjs");
    let bundle = tokio::fs::read(&bundle_path)
        .await
        .map_err(ApiError::internal)?;
    let record = state
        .store
        .deploy_agent(crate::model::DeployAgentRequest {
            name: name.clone(),
            bundle_base64: base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                bundle,
            ),
            manifest,
        })
        .await
        .map_err(ApiError::bad_request)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.policy.set",
            Some(name),
            json!({
                "version": record.version,
                "risk_codes": risks.iter().map(|r| r.code).collect::<Vec<_>>(),
                "risk_acknowledged": acked,
            }),
        )
        .await;
    Ok(Json(json!({
        "name": record.name,
        "version": record.version,
        "policy": crate::policy::MerionPolicy::from_manifest(&record.manifest),
        "risks": risks,
    })))
}

/// Keep cockpit: taint paint + last Sentinel/audit decisions for a session.
/// `GET /v1/sessions/{id}/report`: what the session did, what the host checked and did not, what remains, and
/// what can be undone (docs/merion/design/run-report.md). Built from host records only.
async fn session_report(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Value>> {
    let session = require_session(&state, id).await?;
    let mut approvals = state.store.approvals_of_session(id).await;
    approvals.sort_by_key(|a| a.created_at);
    let audit = state
        .store
        .audit
        .list(Some(id), usize::MAX)
        .await
        .map_err(ApiError::internal)?;
    let mut receipts = state.store.receipts.list(None, usize::MAX).await;
    receipts.retain(|r| r.session_id == id);
    Ok(Json(crate::run_report::build(&crate::run_report::Inputs {
        session: &session,
        approvals: &approvals,
        audit: &audit,
        receipts: &receipts,
    })))
}

/// `GET /v1/sessions/{id}/recording`: the signed, masked, replayable record of a session (docs/merion/design/session-recording.md).
/// Off (404) unless `ZYVOR_AGENT_RECORDING_KEY` is set. Each export is journaled with counts only.
async fn session_recording(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Value>> {
    let Some(seed) = state.config.recording_key else {
        return Err(ApiError::not_found("session recording is not enabled"));
    };
    let session = require_session(&state, id).await?;
    let mut approvals = state.store.approvals_of_session(id).await;
    approvals.sort_by_key(|a| a.created_at);
    let audit = state
        .store
        .audit
        .list(Some(id), usize::MAX)
        .await
        .map_err(ApiError::internal)?;
    let events = state
        .store
        .events_after(id, 0)
        .await
        .map_err(ApiError::internal)?;
    let bundle = crate::recording::build(&crate::recording::Inputs {
        session: &session,
        audit: &audit,
        events: &events,
        approvals: &approvals,
    });
    let steps = bundle["steps"].as_array().map_or(0, Vec::len);
    let _ = state
        .store
        .audit
        .append(
            Some(id),
            crate::audit::AuditPhase::Performed,
            "merion.recording.export",
            None,
            json!({ "steps": steps }),
        )
        .await;
    Ok(Json(crate::recording::sign(bundle, &seed)))
}

/// `POST /v1/recordings/verify`: check a signed recording's digest and signature. Says who signed it; whether to trust
/// that signer is the caller's call.
async fn verify_recording(Json(signed): Json<Value>) -> Json<Value> {
    Json(match crate::recording::verify(&signed) {
        Ok(signer) => json!({ "valid": true, "signer": signer }),
        Err(why) => json!({ "valid": false, "reason": why }),
    })
}

async fn session_cockpit(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Value>> {
    let session = state
        .store
        .get_session(id)
        .await
        .ok_or_else(|| ApiError::not_found("session not found"))?;
    let decisions = state
        .store
        .audit
        .list(Some(id), 20)
        .await
        .map_err(ApiError::internal)?;
    let pending: Vec<_> = state
        .store
        .list_approvals()
        .await
        .into_iter()
        .filter(|a| a.session_id == id && a.status == crate::model::ApprovalStatus::Pending)
        .collect();
    // Approved by a person, but FluxVM could not apply it: shown with a retry, never as done.
    let failed_applies: Vec<_> = state
        .store
        .approvals_of_session(id)
        .await
        .into_iter()
        .filter(|a| {
            a.kind == ApprovalKind::Changeset
                && a.status == ApprovalStatus::Approved
                && a.apply_error.is_some()
        })
        .map(|a| {
            json!({
                "id": a.id,
                "prompt": a.prompt,
                "apply_error": a.apply_error,
                "decided_at": a.decided_at,
            })
        })
        .collect();
    // How much of the operator's model budget this session's agent has used. A prices file that cannot be read is
    // shown as an error string, never as "no budget".
    let budget = match crate::model_call::budget_status_for(&state, &session.agent, id).await {
        Ok(v) => v.unwrap_or(Value::Null),
        Err(e) => json!({"error": e}),
    };
    let schedules = state.store.list_schedules().await;
    let upcoming: Vec<_> = schedules
        .into_iter()
        .filter(|s| s.agent == session.agent)
        .take(10)
        .collect();
    let goals = state.store.list_goals().await;
    let active_goal = goals
        .iter()
        .find(|g| {
            g.session_id == Some(id)
                && matches!(
                    g.status,
                    crate::goals::GoalStatus::Open | crate::goals::GoalStatus::Blocked
                )
        })
        .cloned()
        .or_else(|| {
            goals
                .iter()
                .find(|g| {
                    g.agent == session.agent
                        && matches!(
                            g.status,
                            crate::goals::GoalStatus::Open | crate::goals::GoalStatus::Blocked
                        )
                })
                .cloned()
        });
    let recent_artifacts: Vec<_> = state
        .store
        .list_artifacts()
        .await
        .into_iter()
        .filter(|a| {
            a.session_id == Some(id)
                || active_goal
                    .as_ref()
                    .map(|g| a.goal_id == Some(g.id))
                    .unwrap_or(false)
                || a.agent.as_deref() == Some(session.agent.as_str())
        })
        .take(10)
        .map(|a| {
            json!({
                "id": a.id,
                "kind": a.kind,
                "title": a.title,
                "href": format!("/v1/artifacts/{}", a.id),
                "created_at": a.created_at,
            })
        })
        .collect();
    let (snp, tdx) = state.launch_verified_flags().await;
    let receipt = crate::attestation::build_receipt(
        state.config.security_profile.as_deref(),
        Some(format!("{}@{}", session.agent, session.agent_version)),
        session.confidential.as_ref(),
        snp,
        tdx,
    );
    let browser_cap = crate::browser::browser_capability(&state, id).await;
    let badge = browser_cap.get("badge").cloned();
    let egress_connects = crate::demos::session_egress_connects(&state, id).await;
    let drop_reasons = state
        .fluxvm
        .drop_reasons(session.sandbox_id, Some(20))
        .await
        .unwrap_or_else(|_| json!({ "items": [] }));
    let network_evidence: Vec<_> = state
        .store
        .audit
        .list(Some(id), usize::MAX)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|e| e.action.starts_with("net."))
        .map(|e| json!({ "seq": e.seq, "at": e.at, "action": e.action, "detail": e.detail }))
        .collect();
    Ok(Json(json!({
        "session_id": id,
        "agent": session.agent,
        "status": session.status,
        "tainted_by": session.tainted_by,
        "taint_visible": !session.tainted_by.is_empty(),
        "egress_connects": egress_connects,
        "drop_reasons": drop_reasons,
        "network_evidence": network_evidence,
        "pending_approvals": pending,
        "failed_applies": failed_applies,
        "budget": budget,
        "last_decisions": decisions,
        "upcoming_cron": upcoming,
        "active_goal": active_goal.as_ref().map(|g| json!({
            "id": g.id,
            "title": g.title,
            "status": g.status,
            "href": format!("/v1/goals/{}", g.id),
            "plan": g.plan,
            "allow_hosts": g.allow_hosts,
        })),
        "recent_artifacts": recent_artifacts,
        "model_socket": state.store.get_agent(&session.agent).await.map(|a| a.manifest.model_socket),
        "browser_port": state.store.get_agent(&session.agent).await.and_then(|a| a.manifest.browser_port),
        "browser_view": format!("/v1/sessions/{id}/browser/view"),
        "browser_screenshot": format!("/v1/sessions/{id}/browser/screenshot"),
        "browser_screencast": format!("/v1/sessions/{id}/browser/screencast"),
        "browser_page": format!("/merion/browser?session={id}"),
        "browser": browser_cap,
        "agent_paused_reason": session.agent_paused_reason,
        "browse": {
            "goal_id": session.browse.goal_id,
            "steps": session.browse.steps.len(),
            "network_identity": session.browse.network_identity,
            "cookie_jar": session.browse.cookie_jar,
            "origins": session.browse.limits.origins_seen,
        },
        "badge": badge,
        "security_profile": receipt.security_profile,
        "evidence_class": receipt.evidence_class,
        "honesty": receipt.honesty,
        "attestation": receipt,
        "vault": {
            "secret_backend": crate::unwrap_tokens::SecretBackendKind::HostEnv.as_str(),
            "unwrap_required": state.vault_unwrap_required,
            "unlocked": state.vault_is_unlocked(),
            "honesty": "Secrets still come from host env until Keep 0.2 user-held unwrap.",
        },
    })))
}

#[derive(Debug, serde::Deserialize)]
struct HostRecoverRequest {
    /// First operator recover key (`ZYVOR_AGENT_RECOVER_KEY_A`).
    key_a: String,
    /// Second operator recover key (`ZYVOR_AGENT_RECOVER_KEY_B`).
    key_b: String,
}

/// Break-glass host recover. Confidential profiles always refuse. Measured/standard
/// require both configured recover keys; still software-test honesty (host could
/// already see guest memory).
async fn host_recover_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Json(req): Json<HostRecoverRequest>,
) -> ApiResult<Json<Value>> {
    let session = state
        .store
        .get_session(id)
        .await
        .ok_or_else(|| ApiError::not_found("session not found"))?;
    let (snp, tdx) = state.launch_verified_flags().await;
    let receipt = crate::attestation::build_receipt(
        state.config.security_profile.as_deref(),
        Some(format!("{}@{}", session.agent, session.agent_version)),
        session.confidential.as_ref(),
        snp,
        tdx,
    );
    if !receipt.host_recover_allowed {
        let _ = state
            .store
            .audit
            .append(
                Some(id),
                AuditPhase::Denied,
                "merion.host_recover.refused",
                None,
                json!({
                    "reason": "confidential",
                    "security_profile": receipt.security_profile,
                    "evidence_class": receipt.evidence_class,
                }),
            )
            .await;
        return Err(ApiError::forbidden(
            "host recover is forbidden on confidential profiles (Keep 0.2)",
        ));
    }
    let (Some(expect_a), Some(expect_b)) = (
        state.config.recover_key_a.as_deref(),
        state.config.recover_key_b.as_deref(),
    ) else {
        return Err(ApiError::unavailable(
            "host recover keys not configured (set ZYVOR_AGENT_RECOVER_KEY_A and _B)",
        ));
    };
    if req.key_a.is_empty()
        || req.key_b.is_empty()
        || req.key_a != expect_a
        || req.key_b != expect_b
        || req.key_a == req.key_b
    {
        let _ = state
            .store
            .audit
            .append(
                Some(id),
                AuditPhase::Denied,
                "merion.host_recover.bad_keys",
                None,
                json!({"security_profile": receipt.security_profile}),
            )
            .await;
        return Err(ApiError::forbidden(
            "host recover requires two distinct configured operator keys",
        ));
    }
    let _ = state
        .store
        .audit
        .append(
            Some(id),
            AuditPhase::Performed,
            "merion.host_recover.granted",
            None,
            json!({
                "security_profile": receipt.security_profile,
                "evidence_class": receipt.evidence_class,
                "honesty": "software-test: host could already see guest memory",
            }),
        )
        .await;
    Ok(Json(json!({
        "session_id": id,
        "granted": true,
        "evidence_class": receipt.evidence_class,
        "honesty": "Break-glass recorded. Evidence remains software-test until Keep 0.2 hardware attestation; the host could already see this VM.",
        "attestation": receipt,
    })))
}

#[derive(Debug, serde::Deserialize)]
struct MintExportTokenRequest {
    /// What may leave the box (e.g. `trajectory:read:7d`). Empty is refused.
    scope: String,
    /// Lifetime in seconds (max 86400).
    #[serde(default = "default_export_ttl")]
    ttl_seconds: u64,
}

fn default_export_ttl() -> u64 {
    3600
}

/// Keep: training default off — mint an explicit scoped export token or nothing leaves.
async fn mint_export_token(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MintExportTokenRequest>,
) -> ApiResult<Json<Value>> {
    let (token, record) = state
        .export_tokens
        .mint(&req.scope, req.ttl_seconds)
        .await
        .map_err(ApiError::bad_request)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.export_token.minted",
            None,
            json!({"scope": record.scope, "expires_at": record.expires_at}),
        )
        .await;
    Ok(Json(json!({
        "token": token,
        "scope": record.scope,
        "expires_at": record.expires_at,
        "id": record.id,
        "note": "Present as X-Merion-Export-Token. Without it, GET /v1/audit and pack export are refused.",
    })))
}

#[derive(Debug, serde::Deserialize)]
struct MintUnwrapTokenRequest {
    #[serde(default = "default_vault_scope")]
    scope: String,
    #[serde(default = "default_export_ttl")]
    ttl_seconds: u64,
}

fn default_vault_scope() -> String {
    "vault".into()
}

#[derive(Debug, serde::Deserialize)]
struct UnlockVaultRequest {
    token: String,
}

async fn mint_unwrap_token(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MintUnwrapTokenRequest>,
) -> ApiResult<Json<Value>> {
    let (token, record) = state
        .unwrap_tokens
        .mint(&req.scope, req.ttl_seconds)
        .await
        .map_err(ApiError::bad_request)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.unwrap_token.minted",
            None,
            json!({
                "scope": record.scope,
                "expires_at": record.expires_at,
                "honesty": "software-test host-env vault ceremony",
            }),
        )
        .await;
    Ok(Json(json!({
        "token": token,
        "scope": record.scope,
        "expires_at": record.expires_at,
        "id": record.id,
        "secret_backend": crate::unwrap_tokens::SecretBackendKind::HostEnv.as_str(),
        "honesty": "Unlock still reads secrets from host env. Keep 0.2 needs user-held unwrap on attested hardware.",
    })))
}

async fn unlock_vault(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UnlockVaultRequest>,
) -> ApiResult<Json<Value>> {
    state
        .unwrap_tokens
        .authorize(Some(&req.token))
        .await
        .map_err(ApiError::forbidden)?;
    // Lease matches token mint TTL upper bound when required; otherwise no-op unlock.
    let until = Utc::now() + chrono::Duration::hours(1);
    state.unlock_vault_until(until);
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.vault.unlocked",
            None,
            json!({
                "until": until,
                "secret_backend": crate::unwrap_tokens::SecretBackendKind::HostEnv.as_str(),
            }),
        )
        .await;
    Ok(Json(json!({
        "unlocked": true,
        "until": until,
        "secret_backend": crate::unwrap_tokens::SecretBackendKind::HostEnv.as_str(),
        "honesty": "Host can still read secrets. This is not Keep 0.2 attested unwrap.",
    })))
}

async fn vault_status(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let names: Vec<String> = state.credentials.names();
    let sources = state.credentials.source_status();
    let backend = crate::unwrap_tokens::SecretBackendKind::from_env();
    let (snp, tdx) = state.launch_verified_flags().await;
    Ok(Json(json!({
        "secret_backend": backend.as_str(),
        "unwrap_required": state.vault_unwrap_required,
        "unlocked": state.vault_is_unlocked(),
        "credential_names": names,
        "sources": sources,
        "sources_honesty": (!sources.is_empty()).then_some(
            "Credentials with a source are read from it (a file or Vault), not from the environment. The value is still in this process's memory while it is used, so the host operator can read it."
        ),
        "user_held": {
            "challenge": "/v1/vault/user-held/challenge",
            "complete": "/v1/vault/user-held/complete",
            "attestation_required": true,
            "snp_launch_verified": snp,
            "tdx_launch_verified": tdx,
            "key_broker": "stub",
        },
        "honesty": "Secrets still come from host env until Keep 0.2 user-held unwrap on attested hardware. Complete is refused while SNP/TDX verified flags are false.",
    })))
}

#[derive(Debug, serde::Deserialize)]
struct UserHeldChallengeRequest {
    #[serde(default = "default_uh_ttl")]
    ttl_seconds: u64,
}

fn default_uh_ttl() -> u64 {
    600
}

#[derive(Debug, serde::Deserialize)]
struct UserHeldCompleteRequest {
    challenge_id: Uuid,
    nonce: String,
    /// Reserved for WebAuthn / YubiKey assertion JSON (opaque until hardware).
    #[serde(default)]
    assertion: Option<Value>,
}

/// Mint a user-held unwrap challenge (phone/YubiKey ceremony design).
async fn user_held_challenge(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UserHeldChallengeRequest>,
) -> ApiResult<Json<Value>> {
    let challenge = state
        .user_held_challenges
        .mint(req.ttl_seconds)
        .await
        .map_err(ApiError::bad_request)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.vault.user_held.challenge",
            None,
            json!({
                "id": challenge.id,
                "expires_at": challenge.expires_at,
                "honesty": "challenge only; complete refused without SNP/TDX",
            }),
        )
        .await;
    Ok(Json(json!({
        "id": challenge.id,
        "nonce": challenge.nonce,
        "expires_at": challenge.expires_at,
        "secret_backend": crate::unwrap_tokens::SecretBackendKind::from_env().as_str(),
        "honesty": "Present nonce to phone/YubiKey ceremony. POST /v1/vault/user-held/complete refuses until FluxVM snp/tdx_launch_verified. Secrets remain host-env.",
    })))
}

/// Complete user-held unwrap — fail-closed without verified confidential launch.
async fn user_held_complete(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UserHeldCompleteRequest>,
) -> ApiResult<Json<Value>> {
    let challenge = state
        .user_held_challenges
        .take(req.challenge_id, &req.nonce)
        .await
        .map_err(ApiError::bad_request)?;
    let assertion_present = req.assertion.is_some();
    let (snp, tdx) = state.launch_verified_flags().await;
    if let Err(e) = crate::unwrap_tokens::user_held_complete_allowed(snp, tdx) {
        let _ = state
            .store
            .audit
            .append(
                None,
                AuditPhase::Denied,
                "merion.vault.user_held.complete_refused",
                None,
                json!({
                    "challenge_id": challenge.id,
                    "snp_launch_verified": snp,
                    "tdx_launch_verified": tdx,
                    "reason": e.to_string(),
                }),
            )
            .await;
        return Err(ApiError::forbidden(e));
    }
    // Key-broker stub: after verified launch, unlock host-env vault lease.
    // Wrapped disk-key release (confidential-agent-vms.md) is not implemented.
    let until = Utc::now() + chrono::Duration::hours(1);
    state.unlock_vault_until(until);
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.vault.user_held.complete",
            None,
            json!({
                "challenge_id": challenge.id,
                "snp_launch_verified": snp,
                "tdx_launch_verified": tdx,
                "assertion_present": assertion_present,
                "key_broker": "stub",
                "until": until,
            }),
        )
        .await;
    Ok(Json(json!({
        "unlocked": true,
        "until": until,
        "snp_launch_verified": snp,
        "tdx_launch_verified": tdx,
        "key_broker": "stub",
        "secret_backend": crate::unwrap_tokens::SecretBackendKind::from_env().as_str(),
        "honesty": "Launch verified on this host; vault lease granted via key-broker stub. Wrapped disk key / LUKS release is not implemented — secrets may still come from host env.",
    })))
}

/// Keep pack: policy + agent pin + credential *names* (never secrets) + FluxVM migrate notes.
async fn pack_agent(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    let export = header_str(&headers, "x-merion-export-token");
    state
        .export_tokens
        .authorize(export, "pack")
        .await
        .map_err(ApiError::forbidden)?;
    let agent = state
        .store
        .get_agent(&name)
        .await
        .ok_or_else(|| ApiError::not_found("agent not found"))?;
    let policy = crate::policy::MerionPolicy::from_manifest(&agent.manifest);
    let pack = crate::policy::MerionPackManifest {
        version: 1,
        agent: agent.name.clone(),
        agent_version: agent.version.clone(),
        packed_at: Utc::now().to_rfc3339(),
        model_socket: agent.manifest.model_socket.clone(),
        cell_backend: agent.manifest.cell_backend,
        credential_names: agent.manifest.credentials.clone(),
        fluxvm_notes: [
            (
                "disk".into(),
                "Copy the FluxVM qcow2 / workspace for this agent's sandboxes separately; merionctl unpack restores policy only.".into(),
            ),
            (
                "vault".into(),
                "Credential *secrets* stay in host env / credentials file — never in the pack. Re-point ZYVOR_AGENT_CREDENTIALS_FILE on the destination.".into(),
            ),
            (
                "honesty".into(),
                "Measured evidence is software-test until Keep 0.2 + hardware.".into(),
            ),
        ]
        .into_iter()
        .collect(),
    };
    Ok(Json(json!({
        "pack": pack,
        "policy_yaml": policy.to_yaml().map_err(ApiError::internal)?,
        "agent": agent,
    })))
}

/// Minimal Keep cockpit HTML (visible taint + last decisions). Auth via query token for phone browsers.
async fn cockpit_page(Query(q): Query<CockpitPageQuery>) -> impl IntoResponse {
    let session = q.session.unwrap_or_default();
    let html = format!(
        r#"<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Keep cockpit</title>
<style>
body{{font-family:ui-sans-serif,system-ui,sans-serif;margin:0;background:#0f1419;color:#e7ecf3}}
header{{padding:1rem 1.25rem;border-bottom:1px solid #243044}}
main{{display:grid;gap:1rem;padding:1rem;max-width:1100px;margin:0 auto}}
.card{{background:#162032;border:1px solid #243044;border-radius:12px;padding:1rem}}
.taint{{background:#3a1515;border-color:#7a2a2a}}
.ok{{color:#8dffa8}}.bad{{color:#ff8d8d}}
pre{{white-space:pre-wrap;word-break:break-word;font-size:12px}}
input,button{{font:inherit;padding:.5rem .75rem;border-radius:8px;border:1px solid #345}}
button{{background:#2b6cff;color:#fff;border:0;cursor:pointer}}
</style></head><body>
<header><strong>Keep cockpit</strong> · visible taint · last Sentinel decisions
<div style="opacity:.7;font-size:13px;margin-top:.35rem">Honesty: if FluxVM evidence is software-test, the host can still see the VM.</div>
</header>
<main>
<div class="card">
<label>API base <input id="base" value="" placeholder="http://127.0.0.1:9096" style="width:60%"/></label>
<label>Token <input id="token" type="password" style="width:40%"/></label>
<label>Session <input id="sid" value="{session}" style="width:50%"/></label>
<button id="go">Refresh</button>
</div>
<div id="status" class="card">Load a session.</div>
<div class="card"><h3>Last decisions</h3><pre id="decisions">—</pre></div>
</main>
<script>
const $=id=>document.getElementById(id);
async function refresh(){{
  const base=$('base').value.replace(/\/$/,'')||location.origin;
  const sid=$('sid').value.trim();
  const tok=$('token').value.trim();
  if(!sid){{$('status').textContent='session id required';return;}}
  const r=await fetch(base+'/v1/sessions/'+sid+'/cockpit',{{headers: tok?{{Authorization:'Bearer '+tok}}:{{}}}});
  const j=await r.json();
  if(!r.ok){{$('status').textContent=JSON.stringify(j);return;}}
  const tainted=(j.tainted_by||[]).length>0;
  $('status').className='card'+(tainted?' taint':'');
  $('status').innerHTML=`<div class="${{tainted?'bad':'ok'}}">${{tainted?'TAINTED':'clean'}}</div>
    <div>agent: ${{j.agent}} · status: ${{j.status}}</div>
    <div>tainted_by: ${{(j.tainted_by||[]).join(', ')||'—'}}</div>
    <div>pending approvals: ${{(j.pending_approvals||[]).length}}</div>
    <div style="margin-top:.5rem">evidence: <strong>${{(j.attestation&&j.attestation.evidence_class)||j.evidence_class||'software-test'}}</strong>
      · operator_can_read: ${{(j.attestation&&j.attestation.operator_can_read)!==false}}
      · host_recover: ${{(j.attestation&&j.attestation.host_recover_allowed)?'allowed (dual-key)':'forbidden'}}</div>
    <div style="opacity:.75;margin-top:.5rem">${{j.honesty||''}}</div>`;
  $('decisions').textContent=JSON.stringify(j.last_decisions||[],null,2);
}}
$('go').onclick=refresh;
const u=new URL(location.href); if(u.searchParams.get('token')) $('token').value=u.searchParams.get('token');
if(u.searchParams.get('base')) $('base').value=u.searchParams.get('base');
if($('sid').value) refresh();
</script></body></html>"#,
        session = html_escape(&session)
    );
    (
        [(axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8")],
        html,
    )
}

#[derive(Debug, serde::Deserialize)]
struct CockpitPageQuery {
    #[serde(default)]
    session: Option<String>,
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

async fn list_skills(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let items = state
        .store
        .skills
        .list()
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(json!({"items": items})))
}

async fn get_skill(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let current = state
        .store
        .skills
        .get(&name, None)
        .await
        .map_err(|e| ApiError::not_found(e.to_string()))?;
    let versions = state
        .store
        .skills
        .versions(&name)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(
        json!({"current": current.record, "versions": versions}),
    ))
}

/// Refuses while a deployed agent still lists the skill: its pinned version
/// would vanish and every new session would fail at provisioning.
async fn delete_skill(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<StatusCode> {
    if let Some(agent) = state.store.list_agents().await.into_iter().find(|a| {
        a.manifest
            .skills
            .iter()
            .any(|pin| crate::skills::split_ref(pin).0 == name)
    }) {
        return Err(ApiError::conflict(format!(
            "skill '{name}' is used by agent '{}'; redeploy the agent without it first",
            agent.name
        )));
    }
    match state.store.skills.delete(&name).await {
        Ok(true) => {
            state.store.skill_gates.forget(&name).await;
            Ok(StatusCode::NO_CONTENT)
        }
        Ok(false) => Err(ApiError::not_found("skill not found")),
        Err(e) => Err(ApiError::bad_request(e)),
    }
}

#[derive(Debug, serde::Deserialize)]
struct MintUserToken {
    user_id: String,
    /// Any of `read`, `run`, `approve`. Default: all three.
    #[serde(default)]
    scopes: Option<Vec<String>>,
    #[serde(default)]
    ttl_seconds: Option<u64>,
}

/// `POST /v1/user-tokens` (operator only): a credential that reaches one user's data.
async fn mint_user_token(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MintUserToken>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Some(key) = authz::signing_key_for(&state) else {
        return Err(ApiError::bad_request(format!(
            "user tokens need an operator token or {}",
            authz::SECRET_ENV
        )));
    };
    let scopes: Vec<Scope> = match &req.scopes {
        None => vec![Scope::Read, Scope::Run, Scope::Approve],
        Some(list) => list
            .iter()
            .map(|s| {
                Scope::parse(s).ok_or_else(|| ApiError::bad_request(format!("unknown scope {s:?}")))
            })
            .collect::<Result<_, _>>()?,
    };
    let (token, claims) = authz::mint(
        &key,
        &req.user_id,
        &scopes,
        req.ttl_seconds.unwrap_or(authz::DEFAULT_TTL_SECONDS),
        Utc::now(),
    )
    .map_err(ApiError::bad_request)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.user_token.minted",
            Some(req.user_id.clone()),
            json!({ "scopes": claims.scopes, "expires_at": claims.expires_at }),
        )
        .await;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "token": token,
            "user_id": claims.user_id,
            "scopes": claims.scopes,
            "expires_at": chrono::DateTime::from_timestamp(claims.expires_at, 0),
        })),
    ))
}

/// `POST /v1/users/{id}/revoke-tokens` (operator only): every token issued to the user up to now
/// stops working. Tokens minted after a second from now work again.
async fn revoke_user_tokens(
    State(state): State<Arc<AppState>>,
    Path(user): Path<String>,
) -> ApiResult<Json<Value>> {
    crate::model::validate_user_id(&user).map_err(ApiError::bad_request)?;
    let floor = Utc::now() + chrono::Duration::seconds(1);
    state
        .store
        .set_token_floor(&user, floor)
        .await
        .map_err(ApiError::internal)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.user_token.revoked",
            Some(user.clone()),
            json!({ "not_before": floor }),
        )
        .await;
    Ok(Json(json!({ "user_id": user, "not_before": floor })))
}

#[derive(Debug, serde::Deserialize)]
struct UsageQuery {
    #[serde(default)]
    user_id: Option<String>,
    #[serde(default)]
    since: Option<chrono::DateTime<Utc>>,
}

/// `GET /v1/usage?user_id=&since=`: what one user has used. A user token always reads its own.
async fn usage_route(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Query(q): Query<UsageQuery>,
) -> ApiResult<Json<Value>> {
    let user = match principal.user() {
        Some(u) => u.to_string(),
        None => q
            .user_id
            .ok_or_else(|| ApiError::bad_request("user_id is required"))?,
    };
    let usage = crate::usage::usage_for(&state, &user, q.since).await;
    Ok(Json(json!({ "usage": usage, "limits": {
        "max_runs_per_day": crate::usage::Limits::from_env().max_runs_per_day,
        "max_artifacts": crate::usage::Limits::from_env().max_artifacts,
        "max_model_calls_per_day": crate::usage::Limits::from_env().max_model_calls_per_day,
    }})))
}

/// `GET /v1/inbox`: what a phone shows on open. The user's pending approvals and latest runs.
/// The operator passes `?user_id=`.
/// `GET /v1/whoami`: who the caller is, so a client (a chat page, a phone) need not guess: `{"role": "operator"}` or
/// `{"role": "user", "user_id": ..., "scopes": [...]}`.
async fn whoami(Extension(principal): Extension<Principal>) -> Json<Value> {
    match &principal {
        Principal::Operator => Json(json!({ "role": "operator" })),
        Principal::User { id, scopes } => {
            Json(json!({ "role": "user", "user_id": id, "scopes": scopes }))
        }
    }
}

async fn inbox(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Query(q): Query<UsageQuery>,
) -> ApiResult<Json<Value>> {
    let user = match principal.user() {
        Some(u) => u.to_string(),
        None => q
            .user_id
            .ok_or_else(|| ApiError::bad_request("user_id is required"))?,
    };
    let mine = authz::session_ids_of(&state, &user).await;
    let signing_key = authz::signing_key_for(&state);
    let pending: Vec<Value> = state
        .store
        .list_approvals()
        .await
        .into_iter()
        .filter(|a| a.status == ApprovalStatus::Pending && mine.contains(&a.session_id))
        .map(|a| {
            let mut v = json!(a);
            // What the phone needs to sign this approval.
            if let Some(key) = &signing_key {
                v["sign"] = crate::devices::signing_info(key, &a);
            }
            v
        })
        .collect();
    let artifacts = state.store.list_artifacts().await;
    let mut sessions: Vec<_> = state
        .store
        .list_sessions()
        .await
        .into_iter()
        .filter(|s| s.user_id.as_deref() == Some(user.as_str()))
        .collect();
    sessions.sort_by_key(|s| std::cmp::Reverse(s.created_at));
    let recent: Vec<Value> = sessions
        .iter()
        .take(20)
        .map(|s| {
            json!({
                "session_id": s.id,
                "agent": s.agent,
                "status": s.status,
                "created_at": s.created_at,
                "artifacts": artifacts.iter()
                    .filter(|a| a.session_id == Some(s.id))
                    .map(|a| json!({"id": a.id, "title": a.title}))
                    .collect::<Vec<_>>(),
            })
        })
        .collect();
    // Memory an agent proposed, waiting for this user to accept or refuse it.
    let memory_proposals: Vec<Value> = state
        .store
        .memory
        .get(&user)
        .await
        .items
        .into_iter()
        .filter(|i| i.status == crate::memory::Status::Proposed)
        .map(|i| json!({ "id": i.id, "text": i.text, "kind": i.kind, "tainted": i.tainted, "session_id": i.source.session_id }))
        .collect();
    // Things an agent thinks you might want done, waiting for a decision.
    let suggestions: Vec<Value> = state
        .store
        .suggestions
        .get(&user)
        .await
        .items
        .into_iter()
        .filter(|i| i.status == crate::suggestions::Status::Pending)
        .map(|i| json!({ "id": i.id, "title": i.title, "reason": i.reason, "agent": i.agent, "tainted": i.tainted }))
        .collect();
    Ok(Json(
        json!({ "user_id": user, "pending_approvals": pending, "memory_proposals": memory_proposals, "suggestions": suggestions, "recent_runs": recent }),
    ))
}

/// `POST /v1/users/{id}/devices` (operator): enrol a phone's public key for a user. The gateway
/// does this after its own strong login, so a stolen user token cannot add a key of its own.
async fn enroll_device(
    State(state): State<Arc<AppState>>,
    Path(user): Path<String>,
    Json(req): Json<crate::devices::EnrollRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    crate::model::validate_user_id(&user).map_err(ApiError::bad_request)?;
    let record =
        crate::devices::build_record(&user, req, Utc::now()).map_err(ApiError::bad_request)?;
    state
        .store
        .save_device(record.clone())
        .await
        .map_err(ApiError::bad_request)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.device.enrolled",
            Some(user.clone()),
            json!({ "device_id": record.device_id, "alg": record.alg, "push_kind": record.push.as_ref().map(|p| p.kind.clone()) }),
        )
        .await;
    Ok((StatusCode::CREATED, Json(json!(record))))
}

/// `GET /v1/users/{id}/devices`: the operator, or the user for their own id.
async fn list_devices(State(state): State<Arc<AppState>>, Path(user): Path<String>) -> Json<Value> {
    Json(json!({ "items": state.store.list_devices(&user).await }))
}

/// `DELETE /v1/users/{id}/devices/{device}` (operator): a lost phone stops signing.
async fn remove_device(
    State(state): State<Arc<AppState>>,
    Path((user, device)): Path<(String, String)>,
) -> ApiResult<StatusCode> {
    if !state
        .store
        .delete_device(&user, &device)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(ApiError::not_found("device not found"));
    }
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.device.removed",
            Some(user),
            json!({ "device_id": device }),
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}

async fn list_approvals(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
) -> Json<Value> {
    let mut items = state.store.list_approvals().await;
    if let Some(uid) = principal.user() {
        let mine = authz::session_ids_of(&state, uid).await;
        items.retain(|a| mine.contains(&a.session_id));
    }
    Json(json!({"items": items}))
}

async fn create_approval(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateApprovalRequest>,
) -> ApiResult<(StatusCode, Json<ApprovalRecord>)> {
    let session = require_session(&state, req.session_id).await?;
    if session.status.is_terminal() {
        return Err(ApiError::conflict("session is not active"));
    }
    if req.prompt.trim().is_empty() {
        return Err(ApiError::bad_request("prompt is required"));
    }
    let record = ApprovalRecord {
        id: Uuid::new_v4(),
        session_id: req.session_id,
        kind: req.kind,
        subject: req.subject,
        planned_action: req.planned_action,
        prompt: req.prompt,
        status: ApprovalStatus::Pending,
        comment: None,
        created_at: Utc::now(),
        decided_at: None,
        source_seq: None,
        grant_scope: None,
        preview: None,
        broker_held: false,
        apply_error: None,
        decided_by: None,
    };
    state
        .store
        .save_approval(record.clone())
        .await
        .map_err(ApiError::internal)?;
    audit_approval_planned(&state, &record).await;
    Ok((StatusCode::CREATED, Json(record)))
}

/// Longest grant lifetime and host list a session may request.
const MAX_GRANT_TTL_SECONDS: i64 = 24 * 60 * 60;
const MAX_GRANT_HOSTS: usize = 32;

/// Why `name` may not be handed to FluxVM's credential broker, if it may not.
///
/// A FluxVM grant attaches one `Authorization` value to every request for its hosts. It has no
/// method or path filter, no per-request approval and no per-user check, so a Keep credential
/// that relies on any of those must stay with Keep's own egress broker, which enforces them.
fn grant_refusal(
    name: &str,
    d: &crate::credentials::CredentialDescriptor,
    hosts: &[String],
) -> Option<String> {
    let why = |r: &str| {
        Some(format!(
            "credential '{name}' cannot be granted to FluxVM: {r}"
        ))
    };
    if d.kind != "provider" && !d.kind.is_empty() {
        return why("only plain provider credentials are supported");
    }
    if !d.header.eq_ignore_ascii_case("authorization") {
        return why("FluxVM injects the Authorization header only");
    }
    if d.source.is_some() || d.oauth.is_some() {
        return why("it is read from a source or refreshed, which a grant cannot follow");
    }
    if !d.requires_approval.is_empty() {
        return why("it needs a human decision per request, which a grant would bypass");
    }
    if !d.allowed_methods.is_empty() || !d.path_prefixes.is_empty() {
        return why("its method/path limits would not be enforced by a grant");
    }
    if !d.allowed_users.is_empty() {
        return why("its per-user limits would not be enforced by a grant");
    }
    if hosts.is_empty() {
        return Some("hosts is required".into());
    }
    for h in hosts {
        if !crate::credentials::host_matches(&d.host, h) {
            return Some(format!(
                "host {h} is outside what credential '{name}' may reach ({})",
                d.host
            ));
        }
    }
    None
}

#[derive(Debug, serde::Deserialize)]
struct CreateSessionGrantRequest {
    credential: String,
    hosts: Vec<String>,
    #[serde(default)]
    ttl_seconds: Option<i64>,
}

/// `POST /v1/sessions/{id}/grants`: let FluxVM's egress proxy attach one of the agent's own
/// credentials to requests for `hosts`. The secret is read from Keep's vault, sent to FluxVM
/// and never returned or audited.
async fn create_session_grant(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Json(req): Json<CreateSessionGrantRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let session = require_session(&state, id).await?;
    if session.status != SessionStatus::Running {
        return Err(ApiError::conflict("only running sessions can hold grants"));
    }
    if let Some(msg) = crate::attestation::host_channel_forbidden(session.confidential.as_ref()) {
        return Err(ApiError::forbidden(msg));
    }
    if req
        .ttl_seconds
        .is_some_and(|t| !(1..=MAX_GRANT_TTL_SECONDS).contains(&t))
    {
        return Err(ApiError::bad_request(format!(
            "ttl_seconds must be between 1 and {MAX_GRANT_TTL_SECONDS}"
        )));
    }
    let mut req = req;
    req.hosts.sort();
    req.hosts.dedup();
    if req.hosts.len() > MAX_GRANT_HOSTS {
        return Err(ApiError::bad_request(format!(
            "at most {MAX_GRANT_HOSTS} hosts per grant"
        )));
    }
    let agent = state
        .store
        .get_agent(&session.agent)
        .await
        .ok_or_else(|| ApiError::not_found("agent not found"))?;
    if !agent
        .manifest
        .credentials
        .iter()
        .any(|c| c == &req.credential)
    {
        return Err(ApiError::forbidden(format!(
            "agent {} is not granted credential '{}'",
            session.agent, req.credential
        )));
    }
    let (descriptor, value) = state
        .credentials
        .resolve_for(&req.credential, session.user_id.as_deref())
        .map_err(ApiError::bad_request)?;
    if let Some(reason) = grant_refusal(&req.credential, descriptor, &req.hosts) {
        return Err(ApiError::bad_request(reason));
    }
    let info = state
        .fluxvm
        .add_grant(
            session.sandbox_id,
            &req.credential,
            &value,
            &req.hosts,
            req.ttl_seconds,
        )
        .await
        .map_err(|e| ApiError::bad_gateway(format!("grant: {e:#}")))?;
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(id),
            AuditPhase::Performed,
            "credential.grant",
            None,
            json!({ "credential": req.credential, "hosts": req.hosts, "grant": info.get("id") }),
        )
        .await
    {
        tracing::error!(%error, "failed to write audit entry");
    }
    Ok((StatusCode::CREATED, Json(info)))
}

async fn list_session_grants(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Value>> {
    let session = require_session(&state, id).await?;
    state
        .fluxvm
        .list_grants(session.sandbox_id)
        .await
        .map(Json)
        .map_err(|e| ApiError::bad_gateway(format!("grants: {e:#}")))
}

async fn revoke_session_grants(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Value>> {
    revoke_for(&state, id, None).await
}

async fn revoke_session_grant(
    State(state): State<Arc<AppState>>,
    Path((id, grant_id)): Path<(Uuid, String)>,
) -> ApiResult<Json<Value>> {
    revoke_for(&state, id, Some(grant_id)).await
}

async fn revoke_for(
    state: &AppState,
    id: Uuid,
    grant_id: Option<String>,
) -> ApiResult<Json<Value>> {
    let session = require_session(state, id).await?;
    let out = state
        .fluxvm
        .revoke_grants(session.sandbox_id, grant_id.as_deref())
        .await
        .map_err(|e| ApiError::bad_gateway(format!("revoke: {e:#}")))?;
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(id),
            AuditPhase::Performed,
            "credential.revoke",
            None,
            json!({ "grant": grant_id }),
        )
        .await
    {
        tracing::error!(%error, "failed to write audit entry");
    }
    Ok(Json(out))
}

/// Longest command a speculative run accepts. FluxVM runs it in a shell, so
/// this only bounds what lands in the audit journal and the approval card.
const MAX_SPECULATE_COMMAND_BYTES: usize = 8 * 1024;

#[derive(Debug, serde::Deserialize)]
struct SpeculateSessionRequest {
    #[serde(default)]
    command: String,
    /// Several commands run in order as one changeset; stops at the first failure.
    /// Give this or `command`, not both.
    #[serde(default)]
    commands: Vec<String>,
    #[serde(default)]
    timeout_seconds: Option<u64>,
    #[serde(default)]
    paths: Option<Vec<String>>,
    #[serde(default)]
    ttl_seconds: Option<u64>,
}

const MAX_SPECULATE_COMMANDS: usize = 16;

/// One command, or `commands` joined so they run in order and stop at the first
/// failure. Each is wrapped in a brace group so a `;` or a trailing `#` inside one
/// cannot change how its neighbours combine. The result is still one changeset.
fn build_speculate_command(command: &str, commands: &[String]) -> Result<String, String> {
    let command = command.trim();
    if !commands.is_empty() {
        if !command.is_empty() {
            return Err("give either command or commands, not both".into());
        }
        if commands.len() > MAX_SPECULATE_COMMANDS {
            return Err(format!(
                "commands must have at most {MAX_SPECULATE_COMMANDS} entries"
            ));
        }
        let parts: Vec<&str> = commands.iter().map(|c| c.trim()).collect();
        if parts.iter().any(|c| c.is_empty()) {
            return Err("commands must not contain an empty command".into());
        }
        if parts.len() == 1 {
            return Ok(parts[0].to_string());
        }
        return Ok(parts
            .iter()
            .map(|c| format!("{{ {c}\n}}"))
            .collect::<Vec<_>>()
            .join(" && "));
    }
    if command.is_empty() {
        return Err("command is required".into());
    }
    Ok(command.to_string())
}

/// `POST /v1/sessions/{id}/speculate`: run a command in an isolated copy of the
/// session's sandbox and hold the file changes behind a pending approval.
/// Nothing reaches the sandbox until a person approves; the agent cannot.
async fn speculate_session(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Json(req): Json<SpeculateSessionRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let session = require_session(&state, id).await?;
    if session.status != SessionStatus::Running {
        return Err(ApiError::conflict("only running sessions can speculate"));
    }
    if let Some(msg) = crate::attestation::host_channel_forbidden(session.confidential.as_ref()) {
        return Err(ApiError::forbidden(msg));
    }
    let command =
        build_speculate_command(&req.command, &req.commands).map_err(ApiError::bad_request)?;
    let command = command.as_str();
    if command.len() > MAX_SPECULATE_COMMAND_BYTES {
        return Err(ApiError::bad_request(format!(
            "command must be at most {MAX_SPECULATE_COMMAND_BYTES} bytes"
        )));
    }
    // A Keep cell is a VM, and FluxVM refuses to scan a VM's whole root: it
    // needs the directories to compare, and they must exist in the guest.
    let paths: Vec<String> = req
        .paths
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect();
    if paths.is_empty() {
        return Err(ApiError::bad_request(
            "paths is required: name the guest directories to compare, for example [\"/work\"]",
        ));
    }
    let changeset = state
        .fluxvm
        .speculate(
            session.sandbox_id,
            &crate::fluxvm::SpeculateRequest {
                command: command.to_string(),
                timeout_seconds: req.timeout_seconds,
                paths: Some(paths),
                ttl_seconds: req.ttl_seconds,
            },
        )
        .await
        .map_err(|e| ApiError::bad_gateway(format!("speculate: {e:#}")))?;
    if changeset.state != "pending" {
        return Ok((
            StatusCode::OK,
            Json(json!({ "approval": null, "changeset": changeset })),
        ));
    }
    // A change to a protected file is dropped here, before anyone is asked to approve it.
    if let Err(refused) = gate_write(&state, &session, "speculate", &changeset).await {
        if let Err(error) = state
            .fluxvm
            .reject_changeset(session.sandbox_id, changeset.id)
            .await
        {
            tracing::warn!(%error, changeset_id = %changeset.id, "failed to reject a refused changeset");
        }
        return Err(refused);
    }
    let record = ApprovalRecord {
        id: Uuid::new_v4(),
        session_id: id,
        kind: ApprovalKind::Changeset,
        subject: Some(changeset.id.to_string()),
        planned_action: Some(json!({
            "changeset_id": changeset.id,
            "command": changeset.command,
            "exit_code": changeset.exit_code,
            "paths": changeset.paths,
            "changes": changeset.changes,
            "side_effects": changeset.side_effects,
            "unstaged": changeset.unstaged,
            "expires_at": changeset.expires_at,
        })),
        prompt: format!("Apply the file changes from `{}`?", changeset.command),
        status: ApprovalStatus::Pending,
        comment: None,
        created_at: Utc::now(),
        decided_at: None,
        source_seq: None,
        grant_scope: None,
        preview: None,
        broker_held: false,
        apply_error: None,
        decided_by: None,
    };
    if let Err(e) = state.store.save_approval(record.clone()).await {
        // No approval will ever name this changeset: drop it rather than leave it pending in FluxVM.
        let _ = state
            .fluxvm
            .reject_changeset(session.sandbox_id, changeset.id)
            .await;
        return Err(ApiError::internal(e));
    }
    audit_approval_planned(&state, &record).await;
    let policy_file = std::env::var("ZYVOR_AGENT_CHANGESET_POLICY_DRYRUN_FILE").ok();
    dry_run_changeset_policy(
        &state,
        &session,
        &record,
        &changeset,
        policy_file.as_deref(),
    )
    .await;
    let (record, auto_error) = auto_decide_changeset(&state, &session, record, &changeset).await;
    let mut body = json!({ "approval": record, "changeset": changeset });
    if let Some(error) = auto_error {
        body["auto_apply_error"] = json!(error);
    }
    Ok((StatusCode::CREATED, Json(body)))
}

/// Refuse to apply a changeset that touches a path the data policy protects. See `data_policy`.
async fn gate_write(
    state: &AppState,
    session: &SessionRecord,
    stage: &str,
    changeset: &crate::fluxvm::Changeset,
) -> ApiResult<()> {
    crate::data_policy::enforce(
        state,
        session,
        crate::data_policy::Access::Write,
        stage,
        &changeset.id.to_string(),
        crate::data_policy::changed_files(&changeset.changes),
    )
    .await
}

/// The same check for a pending approval, against the changeset as FluxVM holds it, not what the record says of it.
async fn gate_approval(
    state: &AppState,
    session: &SessionRecord,
    stage: &str,
    record: &ApprovalRecord,
) -> ApiResult<()> {
    if state.config.data_policy_file.is_none() {
        return Ok(());
    }
    let changeset_id = record
        .planned_action
        .as_ref()
        .and_then(|a| a.get("changeset_id"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| ApiError::internal("changeset approval has no changeset_id"))?;
    let changeset = state
        .fluxvm
        .get_changeset(session.sandbox_id, changeset_id)
        .await
        .map_err(|e| ApiError::bad_gateway(format!("changeset: {e:#}")))?;
    gate_write(state, session, stage, &changeset).await
}

/// Stage two of auto-approval (docs/merion/design/auto-approve-changesets.md): if the operator set a policy
/// for this user's agent and the measured changeset is inside it, decide it the way a person's approve does
/// (same transition, same FluxVM approve-then-apply). Every doubt leaves the approval pending: no policy,
/// a session with no user, a phone signature being required, the hourly cap, or any refusal from the
/// evaluator. Returns the approval as it now stands and an error if the apply step failed.
async fn auto_decide_changeset(
    state: &AppState,
    session: &SessionRecord,
    record: ApprovalRecord,
    changeset: &crate::fluxvm::Changeset,
) -> (ApprovalRecord, Option<String>) {
    use crate::changeset_policy::{
        eligible, Subject, MAX_AUTO_PER_HOUR, MAX_AUTO_PER_USER_PER_HOUR,
    };
    // A fix prepared from untrusted pull request feedback is always read by a person.
    if crate::git_follow_up::is_follow_up(session) {
        return (record, None);
    }
    let Some(user) = session.user_id.as_deref() else {
        return (record, None);
    };
    let Some(stored) = state.store.get_changeset_policy(user, &session.agent).await else {
        return (record, None);
    };
    let policy = &stored.policy;
    let broker = broker_destinations(state, session).await;
    let subject = Subject {
        exit_code: changeset.exit_code,
        changes: &changeset.changes,
        side_effects: &changeset.side_effects,
        staged: &changeset.staged,
        unstaged: &changeset.unstaged,
        tainted: !session.tainted_by.is_empty(),
        broker_destinations: broker.as_deref(),
    };
    let since = Utc::now() - chrono::Duration::hours(1);
    let is_recent_auto = |a: &ApprovalRecord| {
        a.kind == ApprovalKind::Changeset
            && a.status == ApprovalStatus::Approved
            && (a
                .decided_by
                .as_deref()
                .is_some_and(|d| d.starts_with("policy:"))
                || a.comment
                    .as_deref()
                    .is_some_and(|c| c.starts_with(AUTO_APPROVED_PREFIX)))
            && a.decided_at.is_some_and(|t| t > since)
    };
    let recent = state
        .store
        .approvals_of_session(session.id)
        .await
        .iter()
        .filter(|a| is_recent_auto(a))
        .count();
    // The same user's other sessions count too: the per-session cap alone is easy to multiply.
    let user_sessions: std::collections::HashSet<Uuid> = state
        .store
        .list_sessions()
        .await
        .into_iter()
        .filter(|s| s.user_id.as_deref() == Some(user))
        .map(|s| s.id)
        .collect();
    let recent_for_user = state
        .store
        .list_approvals()
        .await
        .iter()
        .filter(|a| user_sessions.contains(&a.session_id) && is_recent_auto(a))
        .count();
    let verdict = if crate::devices::signature_required(state, &record) {
        Err("a phone signature is required, so a person decides".to_string())
    } else if session.status != SessionStatus::Running {
        Err("the session is not running".to_string())
    } else if policy.expired(Utc::now()) {
        Err("the timed grant has expired, so a person decides".to_string())
    } else if recent >= MAX_AUTO_PER_HOUR {
        Err(format!(
            "{MAX_AUTO_PER_HOUR} auto-approvals in the last hour, so a person decides"
        ))
    } else if recent_for_user >= MAX_AUTO_PER_USER_PER_HOUR {
        Err(format!(
            "{MAX_AUTO_PER_USER_PER_HOUR} auto-approvals for this user in the last hour, so a person decides"
        ))
    } else {
        eligible(policy, &subject)
    };
    let audit = |phase: AuditPhase, detail: Value| {
        let record = &record;
        async move {
            if let Err(error) = state
                .store
                .audit
                .append(
                    Some(record.session_id),
                    phase,
                    "changeset.policy".to_string(),
                    record.subject.clone(),
                    detail,
                )
                .await
            {
                tracing::error!(%error, approval_id = %record.id, "failed to write audit entry");
            }
        }
    };
    let files = match verdict {
        Ok(files) => files,
        Err(reason) => {
            audit(
                AuditPhase::Planned,
                json!({"approval_id": record.id, "auto": false, "policy_id": policy.id,
                       "policy_version": policy.version, "reason": reason}),
            )
            .await;
            return (record, None);
        }
    };
    // Journaled by the check itself; the approval stays pending.
    if gate_approval(state, session, "auto", &record)
        .await
        .is_err()
    {
        return (record, None);
    }
    let comment = format!("{AUTO_APPROVED_PREFIX} {} v{}", policy.id, policy.version);
    let decided_by = format!("policy:{}:v{}", policy.id, policy.version);
    let decided = match state
        .store
        .transition_approval(record.id, ApprovalStatus::Approved, Some(comment), None)
        .await
    {
        Ok(Some(decided)) => state
            .store
            .set_decided_by(decided.id, decided_by.clone())
            .await
            .ok()
            .flatten()
            .unwrap_or(decided),
        Ok(None) => return (record, None),
        Err(error) => {
            tracing::error!(%error, approval_id = %record.id, "auto-approval failed to record");
            return (record, None);
        }
    };
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(decided.session_id),
            AuditPhase::Approved,
            format!("approval.{}", decided.kind.as_str()),
            decided.subject.clone(),
            json!({"approval_id": decided.id, "comment": decided.comment, "auto": true,
                   "decided_by": decided_by, "policy_id": policy.id, "policy_version": policy.version, "files": files}),
        )
        .await
    {
        tracing::error!(%error, approval_id = %decided.id, "failed to write audit entry");
    }
    let apply_error = settle_changeset(state, session, &decided)
        .await
        .err()
        .map(|e| format!("{e:?}"));
    let decided = state
        .store
        .get_approval(decided.id)
        .await
        .unwrap_or(decided);
    (decided, apply_error)
}

/// The destinations FluxVM will list for a cell confined to Merion's own egress broker, when it is safe to
/// treat that as "nothing leaves": the agent denies egress, is strictly confined, and allows no host or
/// browser. `None` for any other agent or when the gateway cannot be read, so egress that is not `blocked`
/// stays a person's decision. The format matches FluxVM's allow-list report (`<cidr> tcp/<port>`).
async fn broker_destinations(state: &AppState, session: &SessionRecord) -> Option<Vec<String>> {
    let agent = state.store.get_agent(&session.agent).await?;
    let m = &agent.manifest;
    if m.egress_mode != crate::model::EgressMode::Deny
        || m.confinement != crate::model::Confinement::Strict
        || !m.egress_allow_hosts.is_empty()
        || m.browser.is_some()
    {
        return None;
    }
    let host = match state.config.egress_advertise_host.as_deref() {
        Some(v) => v.to_string(),
        None => state
            .fluxvm
            .default_gateway(session.sandbox_id)
            .await
            .ok()?,
    };
    let gateway = crate::confine::parse_gateway(&host).ok()?;
    let prefix = if gateway.is_ipv4() { 32 } else { 128 };
    let mut ports = vec![state.config.egress_listen.port()];
    ports.extend(state.config.proxy_listen.map(|a| a.port()));
    Some(
        ports
            .into_iter()
            .map(|p| format!("{gateway}/{prefix} tcp/{p}"))
            .collect(),
    )
}

/// The start of the comment an automatic approval carries, so it is never mistaken for a person's.
use crate::run_report::AUTO_APPROVED_PREFIX;

/// `GET /v1/users/{id}/changeset-policies`: the operator, or the user for their own id.
async fn list_changeset_policies(
    State(state): State<Arc<AppState>>,
    Path(user): Path<String>,
) -> Json<Value> {
    Json(json!({ "items": state.store.list_changeset_policies(&user).await }))
}

/// `GET /v1/users/{id}/changeset-policies/{agent}` (operator).
async fn get_changeset_policy(
    State(state): State<Arc<AppState>>,
    Path((user, agent)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    match state.store.get_changeset_policy(&user, &agent).await {
        Some(p) => Ok(Json(json!(p))),
        None => Err(ApiError::not_found("no policy for that user and agent")),
    }
}

/// `PUT /v1/users/{id}/changeset-policies/{agent}` (operator only): pre-authorise a bounded class of
/// changeset for one user's agent. A user, session or worker token cannot set it, so nothing the agent
/// can reach widens what skips a person's click. The body is the policy; the stored version is assigned here.
async fn put_changeset_policy(
    State(state): State<Arc<AppState>>,
    Path((user, agent)): Path<(String, String)>,
    body: String,
) -> ApiResult<Json<Value>> {
    crate::model::validate_user_id(&user).map_err(ApiError::bad_request)?;
    if agent.is_empty() || agent.len() > 128 {
        return Err(ApiError::bad_request("agent name is empty or too long"));
    }
    let policy =
        crate::changeset_policy::ChangesetPolicy::parse(&body).map_err(ApiError::bad_request)?;
    let stored = state
        .store
        .save_changeset_policy(&user, &agent, policy)
        .await
        .map_err(ApiError::internal)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.changeset_policy.set",
            Some(user),
            json!({ "agent": agent, "policy": stored.policy }),
        )
        .await;
    Ok(Json(json!(stored)))
}

/// `DELETE /v1/users/{id}/changeset-policies/{agent}` (operator): takes effect on the next speculate.
async fn delete_changeset_policy(
    State(state): State<Arc<AppState>>,
    Path((user, agent)): Path<(String, String)>,
) -> ApiResult<StatusCode> {
    if !state
        .store
        .delete_changeset_policy(&user, &agent)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(ApiError::not_found("no policy for that user and agent"));
    }
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.changeset_policy.removed",
            Some(user),
            json!({ "agent": agent }),
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}

/// Stage one of auto-approval (docs/merion/design/auto-approve-changesets.md): say whether an operator's
/// policy file *would* have approved this changeset, and journal the answer. It never decides anything; the
/// approval stays pending. The file is read on every call, so editing or removing it takes effect at once.
async fn dry_run_changeset_policy(
    state: &AppState,
    session: &SessionRecord,
    record: &ApprovalRecord,
    changeset: &crate::fluxvm::Changeset,
    policy_file: Option<&str>,
) {
    use crate::changeset_policy::{eligible, ChangesetPolicy, Subject};
    let Some(path) = policy_file.filter(|p| !p.is_empty()) else {
        return;
    };
    let broker = broker_destinations(state, session).await;
    let verdict = std::fs::read_to_string(path)
        .map_err(|e| format!("policy file unreadable: {e}"))
        .and_then(|text| ChangesetPolicy::parse(&text))
        .and_then(|policy| {
            let subject = Subject {
                exit_code: changeset.exit_code,
                changes: &changeset.changes,
                side_effects: &changeset.side_effects,
                staged: &changeset.staged,
                unstaged: &changeset.unstaged,
                tainted: !session.tainted_by.is_empty(),
                broker_destinations: broker.as_deref(),
            };
            eligible(&policy, &subject).map(|files| (policy.id, policy.version, files))
        });
    let detail = match verdict {
        Ok((id, version, files)) => json!({
            "approval_id": record.id, "dry_run": true, "would_auto_approve": true,
            "policy_id": id, "policy_version": version, "files": files,
        }),
        Err(reason) => json!({
            "approval_id": record.id, "dry_run": true, "would_auto_approve": false, "reason": reason,
        }),
    };
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(record.session_id),
            AuditPhase::Planned,
            "changeset.policy.dry_run".to_string(),
            record.subject.clone(),
            detail,
        )
        .await
    {
        tracing::error!(%error, approval_id = %record.id, "failed to write audit entry");
    }
}

/// Carry out a person's decision on a changeset approval. Approve means
/// FluxVM approve then apply; deny means reject. The approval is already
/// recorded, so a FluxVM failure is audited and reported, not hidden.
async fn settle_changeset(
    state: &AppState,
    session: &SessionRecord,
    record: &ApprovalRecord,
) -> ApiResult<()> {
    let Some(changeset_id) = record
        .planned_action
        .as_ref()
        .and_then(|a| a.get("changeset_id"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
    else {
        return Err(ApiError::internal("changeset approval has no changeset_id"));
    };
    let approved = record.status == ApprovalStatus::Approved;
    if approved {
        snapshot_before_apply(state, session, record, &changeset_id).await;
    }
    let outcome = if approved {
        match state
            .fluxvm
            .approve_changeset(session.sandbox_id, changeset_id)
            .await
        {
            Ok(_) => {
                state
                    .fluxvm
                    .apply_changeset(session.sandbox_id, changeset_id)
                    .await
            }
            Err(e) => Err(e),
        }
    } else {
        state
            .fluxvm
            .reject_changeset(session.sandbox_id, changeset_id)
            .await
    };
    let (phase, action) = match (&outcome, approved) {
        (Ok(_), true) => (AuditPhase::Performed, "changeset.apply"),
        (Ok(_), false) => (AuditPhase::Performed, "changeset.reject"),
        (Err(_), true) => (AuditPhase::Failed, "changeset.apply"),
        (Err(_), false) => (AuditPhase::Failed, "changeset.reject"),
    };
    let detail = match &outcome {
        Ok(cs) => {
            json!({ "approval_id": record.id, "changeset_id": changeset_id, "state": cs.state })
        }
        Err(e) => {
            json!({ "approval_id": record.id, "changeset_id": changeset_id, "error": format!("{e:#}") })
        }
    };
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(record.session_id),
            phase,
            action.to_string(),
            record.subject.clone(),
            detail,
        )
        .await
    {
        tracing::error!(%error, approval_id = %record.id, "failed to write audit entry");
    }
    if approved && outcome.is_ok() {
        run_verify_command(state, session, record, &changeset_id.to_string()).await;
    }
    if let (Err(e), true) = (&outcome, approved) {
        // The decision stands, but nothing was applied: say so on the record so a goal does not proceed.
        if let Err(error) = state
            .store
            .set_apply_error(record.id, format!("{e:#}"))
            .await
        {
            tracing::error!(%error, approval_id = %record.id, "failed to record the apply error");
        }
    }
    outcome.map(|_| ()).map_err(|e| {
        ApiError::bad_gateway(format!(
            "your decision is recorded, but FluxVM could not {} the changeset: {e:#}",
            if approved { "apply" } else { "reject" }
        ))
    })
}

/// For an agent that opted in (`snapshot_before_apply`), save a FluxVM snapshot of the cell just before its changeset is
/// applied, and journal it as `changeset.snapshot`. A failed snapshot does not stop the apply, which a person already
/// approved; it is journaled as failed and the report then says there is no undo.
async fn snapshot_before_apply(
    state: &AppState,
    session: &SessionRecord,
    record: &ApprovalRecord,
    changeset_id: &Uuid,
) {
    let Ok(agent) = state
        .store
        .get_agent_version(&session.agent, &session.agent_version)
        .await
    else {
        return;
    };
    if !agent.manifest.snapshot_before_apply {
        return;
    }
    let tag = crate::run_report::snapshot_tag(&changeset_id.to_string());
    let (phase, detail) = match state.fluxvm.snapshot_tag(session.sandbox_id, &tag).await {
        Ok(()) => (
            AuditPhase::Performed,
            json!({ "approval_id": record.id, "changeset_id": changeset_id, "tag": tag }),
        ),
        Err(e) => (
            AuditPhase::Failed,
            json!({ "approval_id": record.id, "changeset_id": changeset_id, "tag": tag, "error": format!("{e:#}") }),
        ),
    };
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(record.session_id),
            phase,
            "changeset.snapshot".to_string(),
            record.subject.clone(),
            detail,
        )
        .await
    {
        tracing::error!(%error, approval_id = %record.id, "failed to write snapshot audit entry");
    }
}

#[derive(serde::Deserialize)]
struct RestoreRequest {
    #[serde(default)]
    confirm: bool,
}

/// `POST /v1/sessions/{id}/changesets/{cs}/restore` (operator only): put the cell back to the snapshot taken just before
/// that changeset was applied. It discards everything the cell did since, so it needs `{"confirm": true}`, and it is
/// refused unless the report would show `undo_available` for that change (see `run_report::restore_blocker`).
async fn restore_changeset(
    State(state): State<Arc<AppState>>,
    Path((id, cs)): Path<(Uuid, Uuid)>,
    Json(req): Json<RestoreRequest>,
) -> ApiResult<Json<Value>> {
    let session = require_session(&state, id).await?;
    if !req.confirm {
        return Err(ApiError::bad_request(
            "a restore returns the whole cell to just before the change and discards everything since, including the agent's memory; send {\"confirm\": true}",
        ));
    }
    if session.status.is_terminal() {
        return Err(ApiError::conflict(
            "the session has ended; there is no running cell to restore",
        ));
    }
    let rows = state
        .store
        .audit
        .list(Some(id), usize::MAX)
        .await
        .map_err(ApiError::internal)?;
    if let Some(why) = crate::run_report::restore_blocker(&rows, &json!(cs.to_string())) {
        return Err(ApiError::conflict(why));
    }
    let tag = crate::run_report::snapshot_tag(&cs.to_string());
    let outcome = state.fluxvm.restore_tag(session.sandbox_id, &tag).await;
    let (phase, detail) = match &outcome {
        Ok(()) => (
            AuditPhase::Performed,
            json!({ "changeset_id": cs, "tag": tag }),
        ),
        Err(e) => (
            AuditPhase::Failed,
            json!({ "changeset_id": cs, "tag": tag, "error": format!("{e:#}") }),
        ),
    };
    let _ = state
        .store
        .audit
        .append(
            Some(id),
            phase,
            "changeset.restore".to_string(),
            None,
            detail,
        )
        .await;
    outcome.map_err(|e| {
        ApiError::bad_gateway(format!("FluxVM could not restore the snapshot: {e:#}"))
    })?;
    Ok(Json(
        json!({ "restored": true, "changeset_id": cs, "snapshot": tag }),
    ))
}

/// The last few lines of a command's output, each shortened. Output can echo file content, so this is a short tail for a
/// person to read in the report, never the whole of it.
fn output_tail(stdout: &str, stderr: &str) -> Vec<String> {
    let lines: Vec<&str> = stdout
        .lines()
        .chain(stderr.lines())
        .filter(|l| !l.trim().is_empty())
        .collect();
    lines[lines.len().saturating_sub(5)..]
        .iter()
        .map(|l| l.chars().take(200).collect())
        .collect()
}

/// After a changeset is applied, run the manifest's `verify_command` in the cell and journal the result as
/// `changeset.verify`, so the run report shows it as a check. The host chose when to run it and the manifest chose
/// what; the agent chose neither. A command that cannot run is a failed check, never a missing one.
async fn run_verify_command(
    state: &AppState,
    session: &SessionRecord,
    record: &ApprovalRecord,
    changeset_id: &str,
) {
    let Ok(agent) = state
        .store
        .get_agent_version(&session.agent, &session.agent_version)
        .await
    else {
        return;
    };
    let Some(command) = agent.manifest.verify_command.as_deref() else {
        return;
    };
    let (phase, detail) = match state
        .fluxvm
        .process(session.sandbox_id, command, Some(120))
        .await
    {
        Ok(out) => {
            let exit = out.get("exit_code").and_then(Value::as_i64);
            let text = |k: &str| out.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            (
                if exit == Some(0) {
                    AuditPhase::Performed
                } else {
                    AuditPhase::Failed
                },
                json!({
                    "approval_id": record.id, "changeset_id": changeset_id, "command": command,
                    "exit_code": exit, "tail": output_tail(&text("stdout"), &text("stderr")),
                }),
            )
        }
        Err(e) => (
            AuditPhase::Failed,
            json!({ "approval_id": record.id, "changeset_id": changeset_id, "command": command, "error": format!("{e:#}") }),
        ),
    };
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(record.session_id),
            phase,
            "changeset.verify".to_string(),
            record.subject.clone(),
            detail,
        )
        .await
    {
        tracing::error!(%error, approval_id = %record.id, "failed to write verify audit entry");
    }
}

/// `POST /v1/approvals/{id}/retry-apply`: try again to apply a changeset a person already approved but
/// FluxVM could not apply. A person asks for it; nothing retries on its own. It looks at the changeset's
/// state first, so it never applies twice: `applied` just clears the error, `pending`/`approved` are carried
/// out, and anything else (expired, rejected) is refused.
async fn retry_apply(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<ApprovalRecord>> {
    let Some(record) = state.store.get_approval(id).await else {
        return Err(ApiError::not_found("approval not found"));
    };
    if crate::git_publish::retryable(&record) {
        return crate::git_publish::settle(&state, &record).await.map(Json);
    }
    if crate::git_review::retryable(&record) {
        return crate::git_review::settle(&state, &record).await.map(Json);
    }
    if record.kind != ApprovalKind::Changeset
        || record.status != ApprovalStatus::Approved
        || record.apply_error.is_none()
    {
        return Err(ApiError::conflict(
            "only an approved changeset whose apply failed can be retried",
        ));
    }
    let session = require_session(&state, record.session_id).await?;
    let changeset_id = record
        .planned_action
        .as_ref()
        .and_then(|a| a.get("changeset_id"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| ApiError::internal("changeset approval has no changeset_id"))?;
    let current = state
        .fluxvm
        .get_changeset(session.sandbox_id, changeset_id)
        .await
        .map_err(|e| ApiError::bad_gateway(format!("changeset: {e:#}")))?;
    if current.state != "applied" {
        gate_write(&state, &session, "retry", &current).await?;
    }
    let outcome = match current.state.as_str() {
        "applied" => Ok(current),
        "approved" => {
            state
                .fluxvm
                .apply_changeset(session.sandbox_id, changeset_id)
                .await
        }
        "pending" => match state
            .fluxvm
            .approve_changeset(session.sandbox_id, changeset_id)
            .await
        {
            Ok(_) => {
                state
                    .fluxvm
                    .apply_changeset(session.sandbox_id, changeset_id)
                    .await
            }
            Err(e) => Err(e),
        },
        other => {
            return Err(ApiError::conflict(format!(
                "the changeset is {other}, so it cannot be applied now"
            )))
        }
    };
    let (phase, detail) = match &outcome {
        Ok(cs) => (
            AuditPhase::Performed,
            json!({ "approval_id": id, "changeset_id": changeset_id, "state": cs.state, "retry": true }),
        ),
        Err(e) => (
            AuditPhase::Failed,
            json!({ "approval_id": id, "changeset_id": changeset_id, "error": format!("{e:#}"), "retry": true }),
        ),
    };
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(record.session_id),
            phase,
            "changeset.apply".to_string(),
            record.subject.clone(),
            detail,
        )
        .await
    {
        tracing::error!(%error, approval_id = %id, "failed to write audit entry");
    }
    match outcome {
        Ok(_) => {
            let cleared = state
                .store
                .clear_apply_error(id)
                .await
                .map_err(ApiError::internal)?
                .unwrap_or(record);
            Ok(Json(cleared))
        }
        Err(e) => {
            let _ = state.store.set_apply_error(id, format!("{e:#}")).await;
            Err(ApiError::bad_gateway(format!(
                "FluxVM could not apply the changeset: {e:#}"
            )))
        }
    }
}

/// True when a changeset approval's FluxVM changeset is past its `expires_at` (Unix seconds; 0 = none).
fn changeset_expired(record: &ApprovalRecord, now: i64) -> bool {
    record.kind == ApprovalKind::Changeset
        && record
            .planned_action
            .as_ref()
            .and_then(|a| a.get("expires_at"))
            .and_then(Value::as_i64)
            .is_some_and(|t| t > 0 && now >= t)
}

pub(crate) async fn decide_approval(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<Uuid>,
    Json(req): Json<DecideApprovalRequest>,
) -> ApiResult<Json<ApprovalRecord>> {
    if !matches!(
        req.decision,
        ApprovalStatus::Approved | ApprovalStatus::Denied
    ) {
        return Err(ApiError::bad_request("decision must be approved or denied"));
    }
    let Some(record) = state.store.get_approval(id).await else {
        return Err(ApiError::not_found("approval not found"));
    };
    if record.status != ApprovalStatus::Pending {
        return Err(ApiError::conflict("approval is already decided"));
    }
    // A review, or a publication nobody asked for, would use the host's Git credential: approving it is the operator's call.
    if (record.kind == ApprovalKind::GitReview || crate::git_publish::operator_only(&record))
        && req.decision == ApprovalStatus::Approved
        && principal.user().is_some()
    {
        return Err(ApiError::forbidden(
            "only the operator can approve this Git approval",
        ));
    }
    let session = require_session(&state, record.session_id).await?;
    if changeset_expired(&record, Utc::now().timestamp()) {
        // FluxVM drops the changeset at expires_at, so approving now could only fail. Close it instead.
        let _ = state
            .store
            .transition_approval(
                id,
                ApprovalStatus::Expired,
                Some("changeset expired before it was decided".into()),
                None,
            )
            .await;
        return Err(ApiError::conflict("the changeset has expired"));
    }
    let session_running = session.status == SessionStatus::Running;
    if !session_running && (record.broker_held || record.kind == ApprovalKind::Egress) {
        return Err(ApiError::conflict("session is not running"));
    }
    // A phone-signed decision is verified before anything changes; a user token may be required to sign.
    let signed_by = crate::devices::check_decision(
        &state,
        &principal,
        &record,
        session.user_id.as_deref(),
        &req,
    )
    .await?;
    // Refused before the decision is recorded: the approval stays pending and can still be denied.
    if record.kind == ApprovalKind::Changeset && req.decision == ApprovalStatus::Approved {
        gate_approval(&state, &session, "decide", &record).await?;
    }
    let scope = (record.kind == ApprovalKind::Egress).then(|| req.scope.unwrap_or_default());
    let Some(record) = state
        .store
        .transition_approval(id, req.decision, req.comment.clone(), scope)
        .await
        .map_err(ApiError::internal)?
    else {
        // Decided, or expired, between the read above and now.
        return Err(ApiError::conflict("approval is already decided"));
    };
    crate::otlp::emit_approval(&record);
    let phase = if record.status == ApprovalStatus::Approved {
        AuditPhase::Approved
    } else {
        AuditPhase::Denied
    };
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(record.session_id),
            phase,
            format!("approval.{}", record.kind.as_str()),
            record.subject.clone(),
            json!({"approval_id": record.id, "comment": record.comment, "device_id": signed_by}),
        )
        .await
    {
        tracing::error!(%error, approval_id = %record.id, "failed to write audit entry");
    }
    let message = json!({
        "approval_id": record.id,
        "decision": record.status,
        "comment": record.comment,
    });
    // A changeset is held by the host, not the agent: carry out the decision on
    // FluxVM and leave the agent alone.
    if record.kind == ApprovalKind::Changeset {
        settle_changeset(&state, &session, &record).await?;
        if record.status == ApprovalStatus::Approved {
            if crate::git_follow_up::is_follow_up(&session) {
                let changeset = record.subject.as_deref().and_then(|s| s.parse().ok());
                if let Some(changeset) = changeset {
                    crate::git_follow_up::after_apply(&state, &session, changeset).await;
                }
            } else {
                crate::git_publish::after_apply(&state, &session, &record).await;
            }
        }
        return Ok(Json(record));
    }
    // Publishing is the host's own work too: push if approved, drop the prepared commit if not.
    if record.kind == ApprovalKind::GitPublish {
        return crate::git_publish::settle(&state, &record).await.map(Json);
    }
    if record.kind == ApprovalKind::GitReview {
        return crate::git_review::settle(&state, &record).await.map(Json);
    }
    // An approval the broker is holding (egress, or a send/purchase/DLP/taint hold)
    // unblocks a request already in flight; the agent is not waiting for steering,
    // so there is nothing to send it.
    if session_running && record.kind != ApprovalKind::Egress && !record.broker_held {
        let _ = steer_session(
            State(state),
            Path(record.session_id),
            Json(SteerRequest { message }),
        )
        .await?;
    }
    Ok(Json(record))
}

fn validate_request_id(value: &str) -> ApiResult<()> {
    if value.len() > 128 {
        return Err(ApiError::bad_request(
            "request_id must be at most 128 bytes",
        ));
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    {
        return Err(ApiError::bad_request(
            "request_id may contain only ASCII letters, digits, '-', '_', '.', and ':'",
        ));
    }
    Ok(())
}

fn random_capability() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// The command a guest runs to find out whether it can open a TCP connection to the broker. Exit 0: reachable, or no
/// `node` to ask (then there is nothing to report). Exit 1: no connection within 3 seconds.
fn broker_probe_command(host: &str, port: u16) -> String {
    let script = format!(
        "const s=require('net').connect({{host:{},port:{port}}});s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),3000)",
        serde_json::to_string(host).unwrap_or_else(|_| "\"\"".into())
    );
    format!(
        "command -v node >/dev/null 2>&1 || exit 0; node -e {}",
        shell_quote(&script)
    )
}

/// Whether the probe's answer means the broker could not be reached. `None` when it could, or the answer is unusable.
fn probe_failed(answer: &Value) -> bool {
    answer
        .get("exit_code")
        .or_else(|| answer.get("data").and_then(|d| d.get("exit_code")))
        .and_then(Value::as_i64)
        == Some(1)
}

/// Try the broker from inside the sandbox, twice (a first connect can lose a packet). `Some(why)` only when both fail.
async fn broker_unreachable(
    state: &AppState,
    session: &SessionRecord,
    host: &str,
) -> Option<String> {
    let port = state.config.egress_listen.port();
    let command = broker_probe_command(host, port);
    for _ in 0..2 {
        let answer = with_timeout(
            HEALTH_CHECK_ATTEMPT_TIMEOUT,
            state.fluxvm.process(session.sandbox_id, &command, Some(6)),
        )
        .await
        .ok()?;
        if !probe_failed(&answer) {
            return None;
        }
    }
    Some(format!(
        "this sandbox cannot open a connection to the egress broker at {host}:{port}; any model call or brokered request from the agent will fail until the sandbox network is fixed (check the host's route to that address)"
    ))
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn format_host(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn hibernate_hint_maps_known_fluxvm_errors_and_keeps_the_original() {
        let raw = "FluxVM returned 400 Bad Request: {\"error\":\"snapshot_sandbox requires BackendKind::FluxVm\",\"code\":\"BAD_REQUEST\"}";
        let m = hibernate_hint(raw);
        assert!(m.contains("\"flux-vm\"") && m.contains(raw), "{m}");
        let m = hibernate_hint("write failed: Permission denied (os error 13)");
        assert!(
            m.contains("ZYVOR_AGENT_SNAPSHOT_DIR") && m.contains("os error 13"),
            "{m}"
        );
        let m = hibernate_hint("request timed out");
        assert!(
            m.contains("memory_mib") && m.contains("request timed out"),
            "{m}"
        );
        assert_eq!(hibernate_hint("boom"), "boom");
    }

    #[test]
    fn the_broker_probe_names_the_host_and_port_and_reads_the_exit_code() {
        let c = broker_probe_command("10.42.0.1", 18082);
        assert!(c.contains("command -v node"), "{c}");
        assert!(c.contains("\"10.42.0.1\"") && c.contains("18082"), "{c}");
        // A hostile advertise host cannot break out of the quoting: run the command under sh with a stand-in `node`
        // that records its argument, and check the text arrived as data and nothing it names ran.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = std::env::temp_dir().join(format!("zyvor-probe-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let marker = dir.join("pwned");
            let seen = dir.join("seen");
            let node = dir.join("node");
            std::fs::write(
                &node,
                format!("#!/bin/sh\nprintf '%s' \"$2\" > '{}'\n", seen.display()),
            )
            .unwrap();
            std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).unwrap();
            let hostile = format!("x'; touch {}; '", marker.display());
            let c = broker_probe_command(&hostile, 1);
            let status = std::process::Command::new("sh")
                .arg("-c")
                .arg(&c)
                .env("PATH", format!("{}:/usr/bin:/bin", dir.display()))
                .status()
                .unwrap();
            assert!(status.success());
            assert!(!marker.exists(), "the host text was executed");
            let script = std::fs::read_to_string(&seen).unwrap();
            assert!(
                script.contains(&format!("touch {}", marker.display())),
                "{script}"
            );
        }
        assert!(probe_failed(&json!({"exit_code": 1})));
        assert!(probe_failed(&json!({"data": {"exit_code": 1}})));
        assert!(!probe_failed(&json!({"exit_code": 0})));
        assert!(
            !probe_failed(&json!({"stdout": ""})),
            "an unusable answer reports nothing"
        );
    }

    #[test]
    fn quotes_shell_values() {
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    }

    #[test]
    fn brackets_ipv6_host() {
        assert_eq!(format_host("fd00::1"), "[fd00::1]");
        assert_eq!(format_host("10.0.0.1"), "10.0.0.1");
    }

    #[test]
    fn validates_idempotency_keys() {
        assert!(validate_request_id("ticket:INC-1042").is_ok());
        assert!(validate_request_id("bad key").is_err());
        assert!(validate_request_id(&"x".repeat(129)).is_err());
    }

    // Regression test for the bug this session's investigation found: a
    // hung FluxVM resume/create call held the per-agent creation lock
    // forever, permanently blocking that agent's session creation until
    // the whole process was restarted. `with_timeout` must convert a
    // never-resolving future into a bounded error instead of hanging.
    #[tokio::test(start_paused = true)]
    async fn with_timeout_bounds_a_call_that_never_resolves() {
        let never = std::future::pending::<anyhow::Result<()>>();
        let result = with_timeout(Duration::from_secs(5), never);
        tokio::time::advance(Duration::from_secs(6)).await;
        assert!(result.await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn with_timeout_passes_through_a_call_that_resolves_in_time() {
        let fast = async { Ok::<_, anyhow::Error>(42) };
        let result = with_timeout(Duration::from_secs(5), fast).await;
        assert_eq!(result.unwrap(), 42);
    }

    #[tokio::test(start_paused = true)]
    async fn with_timeout_passes_through_the_inner_error_when_it_resolves_in_time() {
        let failing = async { Err::<(), _>(anyhow::anyhow!("boom")) };
        let result = with_timeout(Duration::from_secs(5), failing).await;
        assert_eq!(result.unwrap_err().to_string(), "boom");
    }

    // ---- confidential: auto / required ----

    async fn fluxvm_that_counts_deletes() -> (String, Arc<std::sync::atomic::AtomicUsize>) {
        let deleted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = deleted.clone();
        let app = Router::new().route(
            "/v1/vms/{id}",
            axum::routing::delete(move || {
                let counter = counter.clone();
                async move {
                    counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    StatusCode::NO_CONTENT
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, deleted)
    }

    fn agent_with(mode: crate::model::Confidential) -> crate::model::AgentRecord {
        let mut manifest = crate::egress::ask_tests::manifest(crate::model::EgressMode::Deny, None);
        manifest.confidential = mode;
        crate::model::AgentRecord {
            name: "a".into(),
            version: "v".into(),
            digest_sha256: String::new(),
            manifest,
            created_at: Utc::now(),
        }
    }

    fn sandbox(status: Option<crate::model::ConfidentialStatus>) -> crate::fluxvm::SandboxRecord {
        crate::fluxvm::SandboxRecord {
            id: Uuid::new_v4(),
            simulated: false,
            guest_ip: None,
            status: None,
            confidential: status,
            request: None,
        }
    }

    fn sandbox_with_devices(devices: &[&str]) -> crate::fluxvm::SandboxRecord {
        let mut s = sandbox(None);
        s.request = Some(crate::fluxvm::SandboxRequest {
            vfio_devices: devices.iter().map(|d| d.to_string()).collect(),
        });
        s
    }

    fn agent_with_gpus(n: Option<u8>) -> crate::model::AgentRecord {
        let mut agent = agent_with(crate::model::Confidential::Off);
        agent.manifest.gpus = n;
        agent
    }

    fn status(active: bool, reason: &str) -> Option<crate::model::ConfidentialStatus> {
        Some(crate::model::ConfidentialStatus {
            active,
            tech: active.then(|| "sev-snp".to_string()),
            reason: reason.into(),
        })
    }

    #[tokio::test]
    async fn required_confidential_refuses_and_deletes_a_sandbox_that_is_not_confidential() {
        let (url, deleted) = fluxvm_that_counts_deletes().await;
        let (state, _session) =
            crate::egress::ask_tests::state_and_session_cfg(|c| c.fluxvm_url = url).await;
        let agent = agent_with(crate::model::Confidential::Required);
        let count = || deleted.load(std::sync::atomic::Ordering::SeqCst);

        let inactive = check_confidential(
            &state,
            &agent,
            &sandbox(status(false, "no SEV-SNP or TDX on this host")),
        )
        .await;
        let message = inactive.unwrap_err().message().to_string();
        assert!(message.contains("no SEV-SNP or TDX"), "{message}");
        assert_eq!(count(), 1);

        // An older FluxVM that ignores the request reports nothing: also refused.
        let silent = check_confidential(&state, &agent, &sandbox(None)).await;
        assert!(silent.unwrap_err().message().contains("did not report"));
        assert_eq!(count(), 2);

        // An active confidential sandbox is kept.
        check_confidential(&state, &agent, &sandbox(status(true, "")))
            .await
            .unwrap();
        assert_eq!(count(), 2);
    }

    #[tokio::test]
    async fn auto_confidential_falls_back_to_a_normal_vm() {
        let (url, deleted) = fluxvm_that_counts_deletes().await;
        let (state, _session) =
            crate::egress::ask_tests::state_and_session_cfg(|c| c.fluxvm_url = url).await;
        for mode in [
            crate::model::Confidential::Auto,
            crate::model::Confidential::Off,
        ] {
            let agent = agent_with(mode);
            check_confidential(&state, &agent, &sandbox(status(false, "no hardware")))
                .await
                .unwrap();
            check_confidential(&state, &agent, &sandbox(None))
                .await
                .unwrap();
        }
        assert_eq!(deleted.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn gpus_that_were_not_assigned_delete_the_cell_and_assigned_ones_are_journaled() {
        let (url, deleted) = fluxvm_that_counts_deletes().await;
        let (state, _session) =
            crate::egress::ask_tests::state_and_session_cfg(|c| c.fluxvm_url = url).await;
        let agent = agent_with_gpus(Some(2));
        let session = Uuid::new_v4();
        let count = || deleted.load(std::sync::atomic::Ordering::SeqCst);

        // An older FluxVM ignores `gpus` and returns a record with no devices.
        let old = check_gpus(&state, &agent, &sandbox(None), session).await;
        let message = old.unwrap_err().message().to_string();
        assert!(
            message.contains("needs 2 GPU(s) but FluxVM assigned 0"),
            "{message}"
        );
        assert_eq!(count(), 1);

        // Fewer than asked for is refused too.
        let short = check_gpus(
            &state,
            &agent,
            &sandbox_with_devices(&["0000:41:00.0"]),
            session,
        )
        .await;
        assert!(short.unwrap_err().message().contains("assigned 1"));
        assert_eq!(count(), 2);

        // Enough: kept, and the devices are journaled against the session.
        check_gpus(
            &state,
            &agent,
            &sandbox_with_devices(&["0000:41:00.0", "0000:81:00.0"]),
            session,
        )
        .await
        .unwrap();
        assert_eq!(count(), 2);
        let rows = state.store.audit.list(Some(session), 10).await.unwrap();
        let row = rows
            .iter()
            .find(|r| r.action == "merion.cell.gpus")
            .expect("a gpu journal row");
        assert_eq!(
            row.detail["devices"],
            json!(["0000:41:00.0", "0000:81:00.0"])
        );

        // An agent that asked for none is never inspected.
        check_gpus(&state, &agent_with_gpus(None), &sandbox(None), session)
            .await
            .unwrap();
        assert_eq!(count(), 2);
    }

    #[tokio::test]
    async fn no_free_gpu_is_a_503_the_caller_can_retry() {
        let app = Router::new().route(
            "/v1/sandboxes",
            axum::routing::post(|| async {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    axum::Json(json!({"error": "2 GPU(s) requested but only 0 free (a free GPU is bound to vfio-pci and not in use)"})),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let (state, _session) =
            crate::egress::ask_tests::state_and_session_cfg(|c| c.fluxvm_url = url).await;
        let agent = agent_with_gpus(Some(2));
        let err = create_cold_sandbox(&state, &agent, Uuid::new_v4(), None)
            .await
            .unwrap_err();
        assert_eq!(err.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(
            err.message().contains("no GPU is free"),
            "{}",
            err.message()
        );
        assert!(err.message().contains("only 0 free"), "{}", err.message());
    }

    /// A FluxVM that records which changeset calls reach it.
    #[derive(Clone, Default)]
    struct FakeFlux {
        calls: Arc<std::sync::Mutex<Vec<String>>>,
        /// While true, `apply` is refused with a 409. A test can clear it to let a retry through.
        fail_apply: Arc<std::sync::atomic::AtomicBool>,
        /// The changeset's current state, as `GET .../changesets/{id}` reports it.
        cs_state: Arc<std::sync::Mutex<String>>,
        /// Exit code the fake guest returns for a `process` call (the verify command).
        verify_exit: i64,
        /// What the changeset changed; `notes.txt` when unset.
        changes: Arc<std::sync::Mutex<Option<Value>>>,
    }

    fn fake_changeset(sandbox: &str, cs: &str, state: &str) -> Value {
        json!({
            "id": cs, "sandbox_id": sandbox, "state": state, "expires_at": 0,
            "command": "sed -i s/a/b/ notes.txt", "exit_code": 0,
            "stdout": "", "stderr": "", "paths": ["notes.txt"],
            "changes": { "modified": ["notes.txt"] }, "side_effects": {}, "unstaged": []
        })
    }

    async fn start_fake_flux(fake: FakeFlux) -> String {
        use axum::{extract::Path, routing::post, Router};
        let cs = "00000000-0000-0000-0000-00000000c0de";
        let record = fake.clone();
        let speculate = move |Path(id): Path<String>| {
            let record = record.clone();
            async move {
                record.calls.lock().unwrap().push("speculate".into());
                *record.cs_state.lock().unwrap() = "pending".into();
                let mut body = fake_changeset(&id, cs, "pending");
                if let Some(changes) = record.changes.lock().unwrap().clone() {
                    body["changes"] = changes;
                }
                Json(body)
            }
        };
        let record = fake.clone();
        let verb = move |Path((id, cs, verb)): Path<(String, String, String)>| {
            let record = record.clone();
            async move {
                record.calls.lock().unwrap().push(verb.clone());
                if verb == "apply" && record.fail_apply.load(std::sync::atomic::Ordering::SeqCst) {
                    return (
                        StatusCode::CONFLICT,
                        Json(json!({ "error": "base moved on" })),
                    );
                }
                let state = match verb.as_str() {
                    "approve" => "approved",
                    "apply" => "applied",
                    _ => "rejected",
                };
                *record.cs_state.lock().unwrap() = state.to_string();
                (StatusCode::OK, Json(fake_changeset(&id, &cs, state)))
            }
        };
        let record = fake.clone();
        let get_cs = move |Path((id, cs)): Path<(String, String)>| {
            let record = record.clone();
            async move {
                let state = record.cs_state.lock().unwrap().clone();
                let state = if state.is_empty() { "pending" } else { &state };
                let mut body = fake_changeset(&id, &cs, state);
                if let Some(changes) = record.changes.lock().unwrap().clone() {
                    body["changes"] = changes;
                }
                Json(body)
            }
        };
        let record = fake.clone();
        let process = move |Path(_id): Path<String>| {
            let record = record.clone();
            async move {
                record.calls.lock().unwrap().push("process".into());
                Json(json!({
                    "result": "exec", "exit_code": record.verify_exit,
                    "stdout": "ran 3 tests\n1 failed: parse_dates\n", "stderr": ""
                }))
            }
        };
        let record = fake.clone();
        let vm_verb = move |Path((_id, verb)): Path<(String, String)>, Json(body): Json<Value>| {
            let record = record.clone();
            async move {
                record
                    .calls
                    .lock()
                    .unwrap()
                    .push(format!("{verb}:{}", body["tag"].as_str().unwrap_or("")));
                Json(json!({}))
            }
        };
        let app = Router::new()
            .route("/v1/sandboxes/{id}/process", post(process))
            .route("/v1/vms/{id}/{verb}", post(vm_verb))
            .route("/v1/sandboxes/{id}/speculate", post(speculate))
            .route("/v1/sandboxes/{id}/changesets/{cs}/{verb}", post(verb))
            .route("/v1/sandboxes/{id}/changesets/{cs}", get(get_cs));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }

    fn descriptor(extra: Value) -> crate::credentials::CredentialDescriptor {
        let mut base = json!({"host": "api.example.com", "header": "Authorization", "env": "X"});
        base.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    #[test]
    fn only_unrestricted_authorization_credentials_may_be_granted() {
        let hosts = vec!["api.example.com".to_string()];
        assert_eq!(grant_refusal("k", &descriptor(json!({})), &hosts), None);
        // A sub-domain of the credential's host is still inside its scope.
        let sub = vec!["eu.api.example.com".to_string()];
        assert_eq!(grant_refusal("k", &descriptor(json!({})), &sub), None);

        for (extra, needle) in [
            (json!({"header": "x-api-key"}), "Authorization header only"),
            (json!({"requires_approval": ["POST"]}), "per request"),
            (json!({"allowed_methods": ["GET"]}), "method/path"),
            (json!({"path_prefixes": ["/v1/"]}), "method/path"),
            (json!({"allowed_users": ["alice"]}), "per-user"),
            (json!({"kind": "fabric"}), "provider"),
        ] {
            let why = grant_refusal("k", &descriptor(extra.clone()), &hosts)
                .unwrap_or_else(|| panic!("{extra} must be refused"));
            assert!(why.contains(needle), "{extra}: {why}");
        }

        let other = vec!["evil.example.net".to_string()];
        let why = grant_refusal("k", &descriptor(json!({})), &other).unwrap();
        assert!(why.contains("outside what credential"), "{why}");
        assert!(grant_refusal("k", &descriptor(json!({})), &[]).is_some());
    }

    pub(crate) async fn running_session(state: &AppState, status: SessionStatus) -> SessionRecord {
        let now = Utc::now();
        let record = SessionRecord {
            id: Uuid::new_v4(),
            agent: "a".into(),
            agent_version: "v".into(),
            sandbox_id: Uuid::new_v4(),
            status,
            input: json!({}),
            created_at: now,
            updated_at: now,
            last_event_seq: 0,
            guest_event_cursor: 0,
            request_id: None,
            start_policy: SessionStartPolicy::PreferWarm,
            start_mode: SessionStartMode::Cold,
            startup_ms: None,
            expires_at: None,
            sandbox_released: false,
            capability_token: "cap".into(),
            error: None,
            parent_session_id: None,
            forked_from: None,
            rerun_of: None,
            user_id: None,
            project_id: None,
            project_proposals: 0,
            tainted_by: vec![],
            taint_held: false,
            tool_limits: Vec::new(),
            writes: 0,
            tool_calls: 0,
            mcp_calls: Default::default(),
            shadow: false,
            waiting: false,
            confidential: None,
            agent_paused_reason: None,
            browse: Default::default(),
        };
        state.store.save_session(record.clone()).await.unwrap();
        record
    }

    #[test]
    fn speculate_command_building() {
        let v = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(build_speculate_command(" ls ", &[]).unwrap(), "ls");
        assert!(build_speculate_command("  ", &[]).is_err());
        assert!(build_speculate_command("a", &v(&["b"])).is_err());
        assert!(build_speculate_command("", &v(&["a", " "])).is_err());
        assert_eq!(build_speculate_command("", &v(&[" a "])).unwrap(), "a");
        assert_eq!(
            build_speculate_command("", &v(&["a; b", "c # note"])).unwrap(),
            "{ a; b\n} && { c # note\n}"
        );
        let many: Vec<String> = (0..=MAX_SPECULATE_COMMANDS)
            .map(|i| format!("c{i}"))
            .collect();
        assert!(build_speculate_command("", &many).is_err());
    }

    fn speculate_req(command: &str) -> Json<SpeculateSessionRequest> {
        Json(SpeculateSessionRequest {
            command: command.into(),
            commands: Vec::new(),
            timeout_seconds: None,
            paths: Some(vec!["/work".into()]),
            ttl_seconds: None,
        })
    }

    async fn decide(
        state: &Arc<AppState>,
        approval: Uuid,
        decision: ApprovalStatus,
    ) -> ApiResult<Json<ApprovalRecord>> {
        decide_approval(
            State(state.clone()),
            Extension(Principal::Operator),
            Path(approval),
            Json(DecideApprovalRequest {
                decision,
                scope: None,
                comment: None,
                device_id: None,
                signature: None,
            }),
        )
        .await
    }

    async fn speculate_for_test(state: &Arc<AppState>, session: Uuid) -> (Uuid, Vec<String>) {
        let (code, Json(body)) = speculate_session(
            State(state.clone()),
            Path(session),
            speculate_req("sed -i s/a/b/ notes.txt"),
        )
        .await
        .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        assert_eq!(body["approval"]["kind"], "changeset");
        assert_eq!(body["approval"]["status"], "pending");
        let id = Uuid::parse_str(body["approval"]["id"].as_str().unwrap()).unwrap();
        (id, vec![])
    }

    async fn dry_run_detail(
        policy: Option<&str>,
        changes: Value,
    ) -> (Value, ApprovalStatus, Vec<&'static str>) {
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = running_session(&state, SessionStatus::Running).await;
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let record = state.store.get_approval(approval).await.unwrap();
        let mut cs: crate::fluxvm::Changeset = serde_json::from_value(fake_changeset(
            &session.sandbox_id.to_string(),
            "00000000-0000-0000-0000-00000000c0de",
            "pending",
        ))
        .unwrap();
        cs.changes = changes;
        cs.side_effects = json!({"egress": "blocked", "non_replayable": []});
        cs.staged = json!({"/work/a.txt": {"size": 6}});
        let file = std::env::temp_dir().join(format!("policy-{}.json", Uuid::new_v4()));
        if let Some(text) = policy {
            std::fs::write(&file, text).unwrap();
        }
        dry_run_changeset_policy(
            &state,
            &session,
            &record,
            &cs,
            policy.map(|_| file.to_str().unwrap()),
        )
        .await;
        let _ = std::fs::remove_file(&file);
        let entries = state.store.audit.list(Some(session.id), 100).await.unwrap();
        let entry = entries
            .into_iter()
            .rev()
            .find(|e| e.action == "changeset.policy.dry_run")
            .map(|e| e.detail)
            .unwrap_or(Value::Null);
        let after = state.store.get_approval(approval).await.unwrap();
        let calls = fake.calls.lock().unwrap().iter().map(|_| "call").collect();
        (entry, after.status, calls)
    }

    #[tokio::test]
    async fn the_dry_run_reports_what_a_policy_would_do_and_decides_nothing() {
        let policy = r#"{"id":"notes","version":3,"paths":["/work"],"max_bytes":100}"#;
        let ok = json!({"added": ["/work/a.txt"], "modified": [], "deleted": []});
        let (detail, status, calls) = dry_run_detail(Some(policy), ok).await;
        assert_eq!(detail["would_auto_approve"], true);
        assert_eq!(detail["policy_id"], "notes");
        assert_eq!(detail["policy_version"], 3);
        assert_eq!(status, ApprovalStatus::Pending, "a dry run never approves");
        assert_eq!(calls.len(), 1, "only the speculate call reached FluxVM");

        let outside = json!({"added": ["/etc/x"], "modified": [], "deleted": []});
        let (detail, status, _) = dry_run_detail(Some(policy), outside).await;
        assert_eq!(detail["would_auto_approve"], false);
        assert!(detail["reason"].as_str().unwrap().contains("outside"));
        assert_eq!(status, ApprovalStatus::Pending);
    }

    #[tokio::test]
    async fn no_policy_file_or_a_broken_one_writes_nothing_or_a_refusal() {
        let ok = json!({"added": ["/work/a.txt"], "modified": [], "deleted": []});
        let (detail, _, _) = dry_run_detail(None, ok.clone()).await;
        assert_eq!(detail, Value::Null, "off by default");
        let (detail, status, _) = dry_run_detail(Some("{not json"), ok).await;
        assert_eq!(detail["would_auto_approve"], false);
        assert_eq!(status, ApprovalStatus::Pending);
    }

    #[tokio::test]
    async fn approving_a_changeset_approves_then_applies_it_on_fluxvm() {
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = running_session(&state, SessionStatus::Running).await;

        let (approval, _) = speculate_for_test(&state, session.id).await;
        // Speculating alone must not change anything on the sandbox.
        assert_eq!(*fake.calls.lock().unwrap(), ["speculate"]);

        let Json(done) = decide(&state, approval, ApprovalStatus::Approved)
            .await
            .unwrap();
        assert_eq!(done.status, ApprovalStatus::Approved);
        assert_eq!(
            *fake.calls.lock().unwrap(),
            ["speculate", "approve", "apply"]
        );
    }

    #[tokio::test]
    async fn denying_a_changeset_rejects_it_and_never_applies() {
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = running_session(&state, SessionStatus::Running).await;

        let (approval, _) = speculate_for_test(&state, session.id).await;
        let Json(done) = decide(&state, approval, ApprovalStatus::Denied)
            .await
            .unwrap();
        assert_eq!(done.status, ApprovalStatus::Denied);
        assert_eq!(*fake.calls.lock().unwrap(), ["speculate", "reject"]);
    }

    async fn report_for(state: &Arc<AppState>, session: Uuid) -> Value {
        let Json(r) = session_report(State(state.clone()), Path(session))
            .await
            .unwrap();
        r
    }

    fn verified_request(digest: String) -> Json<VerifiedSessionRequest> {
        Json(VerifiedSessionRequest {
            expected_digest_sha256: digest,
            request: serde_json::from_value(json!({
                "agent": "a",
                "request_id": "checked-1",
                "input": {}
            }))
            .unwrap(),
        })
    }

    #[tokio::test]
    async fn verified_start_checks_the_entire_digest_before_sandbox_admission() {
        let state = crate::goals::tests::test_state().await;
        session_with_manifest(&state, json!({})).await;
        let agent = state.store.get_agent("a").await.unwrap();
        let mut changed = agent.digest_sha256.clone();
        let last = changed.pop().unwrap();
        changed.push(if last == '0' { '1' } else { '0' });
        for (expected, status) in [
            (agent.version, StatusCode::BAD_REQUEST),
            ("G".repeat(64), StatusCode::BAD_REQUEST),
            (changed, StatusCode::PRECONDITION_FAILED),
        ] {
            let err = create_verified_session(
                State(state.clone()),
                Extension(Principal::Operator),
                verified_request(expected),
            )
            .await
            .unwrap_err();
            assert_eq!(err.status(), status);
        }
        assert_eq!(state.store.list_sessions().await.len(), 1);
    }

    #[tokio::test]
    async fn verified_start_preserves_user_binding_and_warm_requirements() {
        let state = crate::goals::tests::test_state().await;
        session_with_manifest(&state, json!({})).await;
        let agent = state.store.get_agent("a").await.unwrap();
        let mut body = verified_request(agent.digest_sha256.clone());
        body.request.user_id = Some("other".into());
        let principal = Principal::User {
            id: "alice".into(),
            scopes: vec![Scope::Run],
        };
        let err = create_verified_session(State(state.clone()), Extension(principal), body)
            .await
            .unwrap_err();
        assert_eq!(err.status(), StatusCode::FORBIDDEN);
        let mut body = verified_request(agent.digest_sha256);
        body.request.start_policy = SessionStartPolicy::RequireWarm;
        let err = create_verified_session(State(state), Extension(Principal::Operator), body)
            .await
            .unwrap_err();
        assert_eq!(err.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn verified_retry_reuses_only_a_matching_session() {
        let state = crate::goals::tests::test_state().await;
        let session = session_with_manifest(&state, json!({})).await;
        let digest = state.store.get_agent("a").await.unwrap().digest_sha256;
        state
            .store
            .update_session(session.id, |s| s.request_id = Some("checked-1".into()))
            .await
            .unwrap();
        let (status, Json(view)) = create_verified_session(
            State(state.clone()),
            Extension(Principal::Operator),
            verified_request(digest.clone()),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::OK);
        assert_eq!(view.id, session.id);
        for mismatch in ["policy", "user", "parent", "input", "version"] {
            let mut body = verified_request(digest.clone());
            state
                .store
                .update_session(session.id, |s| s.parent_session_id = None)
                .await
                .unwrap();
            match mismatch {
                "policy" => body.request.start_policy = SessionStartPolicy::ColdOnly,
                "user" => body.request.user_id = Some("alice".into()),
                "parent" => {
                    let parent = Uuid::new_v4();
                    state
                        .store
                        .update_session(session.id, |s| s.parent_session_id = Some(parent))
                        .await
                        .unwrap();
                }
                "input" => body.request.input = json!(false),
                _ => {
                    state
                        .store
                        .update_session(session.id, |s| s.agent_version = "old".into())
                        .await
                        .unwrap();
                }
            }
            let caller = Extension(Principal::Operator);
            let err = create_verified_session(State(state.clone()), caller, body)
                .await
                .unwrap_err();
            assert_eq!(err.status(), StatusCode::CONFLICT);
        }
        assert_eq!(state.store.list_sessions().await.len(), 1);
    }

    /// A running session whose pinned agent version carries `extra` manifest fields.
    async fn session_with_manifest(state: &Arc<AppState>, extra: Value) -> SessionRecord {
        let mut m = json!({"template": "t"});
        m.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let manifest: crate::model::AgentManifest = serde_json::from_value(m).unwrap();
        let deployed = state
            .store
            .deploy_agent(crate::model::DeployAgentRequest {
                name: "a".into(),
                bundle_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    "export default 1",
                ),
                manifest,
            })
            .await
            .unwrap();
        let session = running_session(state, SessionStatus::Running).await;
        state
            .store
            .update_session(session.id, |s| s.agent_version = deployed.version.clone())
            .await
            .unwrap()
    }

    fn manifest_with(extra: Value) -> crate::model::AgentManifest {
        let mut m = json!({"template": "t"});
        m.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(m).unwrap()
    }

    #[test]
    fn a_session_is_waiting_between_a_pause_and_the_next_run() {
        let mut s = sample_parent();
        assert!(!s.waiting);
        note_waiting(&mut s, "session.log");
        assert!(!s.waiting, "an ordinary event changes nothing");
        assert!(serde_json::to_value(SessionView::from(s.clone()))
            .unwrap()
            .get("waiting")
            .is_none());
        note_waiting(&mut s, "session.waiting");
        assert!(s.waiting);
        assert_eq!(
            serde_json::to_value(SessionView::from(s.clone())).unwrap()["waiting"],
            true
        );
        note_waiting(&mut s, "session.log");
        assert!(s.waiting, "a log line does not end the pause");
        note_waiting(&mut s, "session.running");
        assert!(!s.waiting);
        for end in ["session.result", "session.failed", "session.cancelled"] {
            note_waiting(&mut s, "session.waiting");
            note_waiting(&mut s, end);
            assert!(!s.waiting, "{end} ends the pause");
        }
    }

    #[tokio::test]
    async fn protected_content_in_session_events_is_withheld_before_it_is_stored() {
        let events = axum::Router::new()
            .route(
                "/v1/sandboxes/{id}/http/{port}/events",
                axum::routing::get(|| async {
                    Json(json!({"items": [
                        {"seq": 1, "kind": "session.log", "data": {"line": "ordinary"}, "timestamp": "t"},
                        {"seq": 2, "kind": "session.result",
                         "data": {"text": "the Nightjar plan", "ok": true}, "timestamp": "t"},
                    ]}))
                }),
            )
            .route(
                "/v1/sandboxes/{id}/http/{port}/status",
                axum::routing::get(|| async { Json(json!({"status": "running"})) }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, events).await.unwrap() });
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("data.json");
        std::fs::write(&file, "{").unwrap();
        let base = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let mut config = base.config.clone();
        config.data_policy_file = Some(file.clone());
        let state = AppState::from_config(config).await.unwrap();
        let session = session_with_manifest(&state, json!({})).await;

        assert!(sync_session(&state, session.clone()).await.is_err());
        assert!(state
            .store
            .events_after(session.id, 0)
            .await
            .unwrap()
            .is_empty());

        std::fs::write(
            &file,
            r#"{"rules":[],"content":[{"id":"mark","label":"confidential","markers":["nightjar"]}]}"#,
        )
        .unwrap();
        sync_session(&state, session.clone()).await.unwrap();
        let stored = state.store.events_after(session.id, 0).await.unwrap();
        assert_eq!(stored[0].data, json!({"line": "ordinary"}));
        assert_eq!(
            stored[1].data,
            json!({"text": crate::data_policy::WITHHELD, "ok": true})
        );
        let Json(view) = crate::data_policy::overview(
            State(state.clone()),
            Query(serde_json::from_value(json!({"session_id": session.id})).unwrap()),
        )
        .await
        .unwrap();
        assert_eq!(view["content"][0]["id"], "mark");
        assert_eq!(view["decisions"][0]["detail"]["access"], "output");
        assert!(!view["decisions"].to_string().contains("Nightjar"));
    }

    fn sample_parent() -> SessionRecord {
        let now = Utc::now();
        SessionRecord {
            id: Uuid::new_v4(),
            agent: "a".into(),
            agent_version: "v7".into(),
            sandbox_id: Uuid::new_v4(),
            status: SessionStatus::Running,
            input: json!({"goal": "triage"}),
            created_at: now,
            updated_at: now,
            last_event_seq: 12,
            guest_event_cursor: 9,
            request_id: Some("req-1".into()),
            start_policy: SessionStartPolicy::PreferWarm,
            start_mode: SessionStartMode::Warm,
            startup_ms: Some(400),
            expires_at: Some(now + chrono::Duration::hours(1)),
            sandbox_released: false,
            capability_token: "parent-cap".into(),
            error: None,
            parent_session_id: Some(Uuid::new_v4()),
            forked_from: None,
            rerun_of: None,
            user_id: Some("alice".into()),
            project_id: None,
            project_proposals: 0,
            tainted_by: vec!["evil.example".into()],
            taint_held: true,
            tool_limits: Vec::new(),
            writes: 3,
            tool_calls: 5,
            mcp_calls: [("files/read_file".to_string(), 2)].into(),
            shadow: true,
            waiting: false,
            confidential: None,
            agent_paused_reason: None,
            browse: Default::default(),
        }
    }

    #[test]
    fn a_fork_child_keeps_taint_counters_and_owner_but_not_identity() {
        let parent = sample_parent();
        let (id, sandbox) = (Uuid::new_v4(), Uuid::new_v4());
        let child = fork_child_record(&parent, id, sandbox, "child-cap".into(), 41, Utc::now());
        // Nothing a fork must not escape is reset.
        assert_eq!(child.tainted_by, parent.tainted_by);
        assert!(child.taint_held, "the hold on writes is forked too");
        assert_eq!((child.writes, child.tool_calls), (3, 5));
        assert_eq!(child.mcp_calls.get("files/read_file"), Some(&2));
        assert!(child.shadow, "a shadow run's fork stays unable to write");
        assert_eq!(child.user_id.as_deref(), Some("alice"));
        assert_eq!(
            child.expires_at, parent.expires_at,
            "a fork does not extend the run's life"
        );
        assert_eq!(child.input, parent.input);
        assert_eq!(child.agent_version, "v7");
        // It is its own session.
        assert_eq!((child.id, child.sandbox_id), (id, sandbox));
        assert_eq!(child.capability_token, "child-cap");
        assert_eq!(child.request_id, None);
        assert_eq!(
            child.parent_session_id, None,
            "delegation is a different lineage"
        );
        assert_eq!(
            child.forked_from,
            Some(crate::model::ForkedFrom {
                session_id: parent.id,
                seq: 12
            })
        );
        assert_eq!(
            (child.status, child.last_event_seq, child.guest_event_cursor),
            (SessionStatus::Creating, 0, 41)
        );
        assert!(!child.sandbox_released);
    }

    #[test]
    fn forked_from_is_optional_on_disk_and_absent_from_the_view_when_unset() {
        let mut v = serde_json::to_value(sample_parent()).unwrap();
        v.as_object_mut().unwrap().remove("forked_from");
        let back: SessionRecord = serde_json::from_value(v).unwrap();
        assert_eq!(back.forked_from, None);
        let view = serde_json::to_value(SessionView::from(back)).unwrap();
        assert!(view.get("forked_from").is_none());
    }

    #[test]
    fn a_session_is_forkable_only_when_the_copy_can_be_given_its_own_identity() {
        let plain = manifest_with(json!({}));
        let ok = fork_blocker;
        let parent = sample_parent();
        assert_eq!(ok(&parent, &plain, 0, false, "waiting"), None);

        let say = |why: Option<String>, needle: &str| {
            let why = why.unwrap_or_else(|| panic!("expected a refusal mentioning {needle}"));
            assert!(why.contains(needle), "{why}");
        };
        let mut hibernated = parent.clone();
        hibernated.status = SessionStatus::Hibernated;
        say(
            ok(&hibernated, &plain, 0, false, "waiting"),
            "running session",
        );
        say(ok(&parent, &plain, 2, false, "waiting"), "pending approval");
        say(
            ok(&parent, &plain, 0, true, "waiting"),
            "intercepted credentials",
        );
        say(ok(&parent, &plain, 0, false, "running"), "idle");
        let mut paused = parent.clone();
        paused.agent_paused_reason = Some(crate::model::AgentPausedReason::Loop);
        say(ok(&paused, &plain, 0, false, "waiting"), "paused");
        for (extra, needle) in [
            (json!({"cell_backend": "firecracker"}), "flux-vm backend"),
            (json!({"cell_backend": "qemu"}), "flux-vm backend"),
            (json!({"gpus": 1, "cell_backend": "template"}), "GPU"),
            (
                json!({"home_volume": {"guest_path": "/home/agent"}}),
                "home volume",
            ),
            (json!({"browser_port": 9222}), "browser"),
        ] {
            say(
                ok(&parent, &manifest_with(extra), 0, false, "waiting"),
                needle,
            );
        }
        // `cell_backend: template` (and unset) is left for FluxVM to judge.
        assert_eq!(
            ok(
                &parent,
                &manifest_with(json!({"cell_backend": "template"})),
                0,
                false,
                "waiting"
            ),
            None
        );
    }

    #[derive(Clone)]
    struct ForkFlux {
        calls: Arc<std::sync::Mutex<Vec<String>>>,
        rekeyed: Arc<std::sync::Mutex<Option<Value>>>,
        guest_status: &'static str,
        fork_reply: (StatusCode, Value),
        rekey_status: StatusCode,
        child: Uuid,
    }

    impl ForkFlux {
        fn new(fork_reply: (StatusCode, Value), child: Uuid) -> Self {
            Self {
                calls: Default::default(),
                rekeyed: Default::default(),
                guest_status: "waiting",
                fork_reply,
                rekey_status: StatusCode::OK,
                child,
            }
        }
        fn called(&self, name: &str) -> bool {
            self.calls.lock().unwrap().iter().any(|c| c == name)
        }
    }

    async fn start_fork_flux(fake: ForkFlux) -> String {
        use axum::{extract::Path, routing::delete, Router};
        let f = fake.clone();
        let status = move || {
            let f = f.clone();
            async move {
                f.calls.lock().unwrap().push("status".into());
                Json(json!({"status": f.guest_status}))
            }
        };
        let f = fake.clone();
        let checkpoint = move || {
            let f = f.clone();
            async move {
                f.calls.lock().unwrap().push("checkpoint".into());
                Json(json!({"ok": true, "state": "waiting", "seq": 7}))
            }
        };
        let f = fake.clone();
        let rekey = move |Json(body): Json<Value>| {
            let f = f.clone();
            async move {
                f.calls.lock().unwrap().push("rekey".into());
                *f.rekeyed.lock().unwrap() = Some(body);
                (f.rekey_status, Json(json!({"ok": true})))
            }
        };
        let f = fake.clone();
        let fork = move |Json(body): Json<Value>| {
            let f = f.clone();
            async move {
                f.calls
                    .lock()
                    .unwrap()
                    .push(format!("fork:{}", body["identity"].as_str().unwrap_or("")));
                (f.fork_reply.0, Json(f.fork_reply.1.clone()))
            }
        };
        let f = fake.clone();
        let del = move |Path(id): Path<Uuid>| {
            let f = f.clone();
            async move {
                if id == f.child {
                    f.calls.lock().unwrap().push("delete".into());
                }
                StatusCode::OK
            }
        };
        let app = Router::new()
            .route("/v1/sandboxes/{id}/http/{port}/status", get(status))
            .route(
                "/v1/sandboxes/{id}/http/{port}/checkpoint",
                post(checkpoint),
            )
            .route("/v1/sandboxes/{id}/http/{port}/rekey", post(rekey))
            .route("/v1/vms/{id}/fork", post(fork))
            .route(
                "/v1/vms/{id}/agent/ping",
                post(|| async { Json(json!({})) }),
            )
            .route("/v1/vms/{id}", delete(del));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }

    /// A state that forks against `fake`, and a running tainted parent session on a pinned agent version.
    async fn fork_fixture(fake: &ForkFlux, enabled: bool) -> (Arc<AppState>, SessionRecord) {
        let url = start_fork_flux(fake.clone()).await;
        let mut state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        {
            let config = &mut Arc::get_mut(&mut state).unwrap().config;
            config.fork_enabled = enabled;
            config.egress_advertise_host = Some("10.0.0.1".into());
        }
        let parent = session_with_manifest(&state, json!({"max_concurrent_sessions": 5})).await;
        let parent = state
            .store
            .update_session(parent.id, |s| {
                s.capability_token = "parent-secret-capability".into();
                s.user_id = Some("alice".into());
                s.tainted_by = vec!["evil.example".into()];
                s.writes = 3;
                s.tool_calls = 5;
                s.mcp_calls.insert("files/read_file".into(), 2);
            })
            .await
            .unwrap();
        (state, parent)
    }

    #[tokio::test]
    async fn forking_is_off_unless_the_host_turns_it_on() {
        let fake = ForkFlux::new((StatusCode::CREATED, json!({})), Uuid::new_v4());
        let (state, parent) = fork_fixture(&fake, false).await;
        let err = fork_session(State(state.clone()), Path(parent.id))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);
        assert!(err.message.contains("ZYVOR_AGENT_FORK"), "{}", err.message);
        assert!(
            fake.calls.lock().unwrap().is_empty(),
            "FluxVM was not asked"
        );
        assert_eq!(state.store.list_sessions().await.len(), 1);
    }

    #[tokio::test]
    async fn a_fork_is_a_new_rekeyed_session_that_keeps_the_parents_taint_and_counters() {
        let child_sandbox = Uuid::new_v4();
        let fake = ForkFlux::new(
            (
                StatusCode::CREATED,
                json!({"items": [{"id": child_sandbox}], "elapsed_ms": 3}),
            ),
            child_sandbox,
        );
        let (state, parent) = fork_fixture(&fake, true).await;
        let (status, Json(view)) = fork_session(State(state.clone()), Path(parent.id))
            .await
            .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_ne!(view.id, parent.id);
        assert_eq!(view.sandbox_id, child_sandbox);
        assert_eq!(view.status, SessionStatus::Running);
        assert_eq!(view.user_id.as_deref(), Some("alice"));
        assert_eq!(view.tainted_by, vec!["evil.example".to_string()]);
        assert_eq!(view.parent_session_id, None);
        assert_eq!(view.forked_from.map(|f| f.session_id), Some(parent.id));

        let child = state.store.get_session(view.id).await.unwrap();
        assert_eq!((child.writes, child.tool_calls), (3, 5));
        assert_eq!(
            child.guest_event_cursor, 7,
            "the checkpoint's sequence, so copied events are not journaled again"
        );
        assert_ne!(child.capability_token, parent.capability_token);
        // The guest is told its own identity, and nothing of the parent's.
        let sent = fake.rekeyed.lock().unwrap().clone().unwrap();
        assert_eq!(sent["session_id"], json!(child.id));
        assert_eq!(sent["capability"], json!(child.capability_token));
        assert_eq!(
            sent["broker"],
            json!(format!(
                "http://10.0.0.1:{}",
                state.config.egress_listen.port()
            ))
        );
        assert!(!sent.to_string().contains(&parent.capability_token));
        assert!(fake.called("fork:unique") && fake.called("checkpoint") && !fake.called("delete"));
        // Both sides journal it.
        let kinds = |id| {
            let state = state.clone();
            async move {
                state
                    .store
                    .events_after(id, 0)
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|e| e.kind)
                    .collect::<Vec<_>>()
            }
        };
        assert!(kinds(child.id)
            .await
            .contains(&"session.forked".to_string()));
        assert!(kinds(parent.id)
            .await
            .contains(&"session.fork_created".to_string()));
        // The parent is untouched and still running.
        let parent_after = state.store.get_session(parent.id).await.unwrap();
        assert_eq!(parent_after.status, SessionStatus::Running);
        assert_eq!(parent_after.sandbox_id, parent.sandbox_id);
    }

    #[tokio::test]
    async fn a_cell_fluxvm_cannot_fork_is_a_409_with_no_child_and_no_rerun() {
        let fake = ForkFlux::new(
            (
                StatusCode::BAD_REQUEST,
                json!({"error": "fork supports the flux-vm backend only (backend=Firecracker)"}),
            ),
            Uuid::new_v4(),
        );
        let (state, parent) = fork_fixture(&fake, true).await;
        let err = fork_session(State(state.clone()), Path(parent.id))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);
        assert!(err.message.contains("flux-vm template"), "{}", err.message);
        assert_eq!(
            state.store.list_sessions().await.len(),
            1,
            "no child session was made"
        );
        assert!(!fake.called("rekey"));
    }

    #[tokio::test]
    async fn a_session_that_is_not_running_is_a_409_before_the_guest_is_asked() {
        for status in [
            SessionStatus::Failed,
            SessionStatus::Completed,
            SessionStatus::Hibernated,
        ] {
            let fake = ForkFlux::new((StatusCode::CREATED, json!({})), Uuid::new_v4());
            let (state, parent) = fork_fixture(&fake, true).await;
            state
                .store
                .update_session(parent.id, |s| {
                    s.status = status;
                    s.sandbox_released = true;
                })
                .await
                .unwrap();
            let err = fork_session(State(state.clone()), Path(parent.id))
                .await
                .unwrap_err();
            assert_eq!(err.status, StatusCode::CONFLICT, "{status:?}");
            assert!(err.message.contains("running session"), "{}", err.message);
            assert!(
                fake.calls.lock().unwrap().is_empty(),
                "{status:?}: the guest was not asked"
            );
            assert_eq!(state.store.list_sessions().await.len(), 1);
        }
    }

    #[tokio::test]
    async fn a_busy_worker_is_refused_before_fluxvm_is_asked() {
        let mut fake = ForkFlux::new((StatusCode::CREATED, json!({})), Uuid::new_v4());
        fake.guest_status = "running";
        let (state, parent) = fork_fixture(&fake, true).await;
        let err = fork_session(State(state.clone()), Path(parent.id))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);
        assert!(!fake.called("checkpoint") && !fake.called("fork:unique"));
    }

    #[tokio::test]
    async fn a_child_whose_worker_cannot_be_rekeyed_is_released_not_left_running() {
        let child_sandbox = Uuid::new_v4();
        let mut fake = ForkFlux::new(
            (
                StatusCode::CREATED,
                json!({"items": [{"id": child_sandbox}]}),
            ),
            child_sandbox,
        );
        fake.rekey_status = StatusCode::NOT_FOUND;
        let (state, parent) = fork_fixture(&fake, true).await;
        let err = fork_session(State(state.clone()), Path(parent.id))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);
        assert!(err.message.contains("/rekey"), "{}", err.message);
        assert!(fake.called("delete"), "the copy's VM is deleted");
        let child = state
            .store
            .list_sessions()
            .await
            .into_iter()
            .find(|s| s.id != parent.id)
            .expect("the failed child is kept as a record");
        assert_eq!(child.status, SessionStatus::Failed);
        assert!(child.sandbox_released);
    }

    #[tokio::test]
    async fn a_verify_command_runs_after_the_apply_and_a_failing_one_shows_as_failed() {
        for (exit, expect) in [(0, "passed"), (1, "failed")] {
            let fake = FakeFlux {
                verify_exit: exit,
                ..Default::default()
            };
            let url = start_fake_flux(fake.clone()).await;
            let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
            let session =
                session_with_manifest(&state, json!({"verify_command": "npm test"})).await;
            let (approval, _) = speculate_for_test(&state, session.id).await;
            let _ = decide(&state, approval, ApprovalStatus::Approved)
                .await
                .unwrap();
            let calls = fake.calls.lock().unwrap().clone();
            assert_eq!(
                calls.last().map(String::as_str),
                Some("process"),
                "{calls:?}"
            );
            let r = report_for(&state, session.id).await;
            let v = r["checked"]
                .as_array()
                .unwrap()
                .iter()
                .find(|c| c["check"] == "the verify command exited 0")
                .unwrap_or_else(|| panic!("no verify check in {r}"));
            assert_eq!(v["result"], expect);
            assert_eq!(v["command"], "npm test");
            assert!(v["output_tail"].as_array().unwrap().len() <= 5);
        }
        // No verify command in the manifest: no such check, and nothing is run.
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = session_with_manifest(&state, json!({})).await;
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let _ = decide(&state, approval, ApprovalStatus::Approved)
            .await
            .unwrap();
        assert!(!fake.calls.lock().unwrap().contains(&"process".to_string()));
    }

    #[tokio::test]
    async fn a_snapshot_taken_before_the_apply_makes_a_confirmed_restore_possible_once() {
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = session_with_manifest(&state, json!({"snapshot_before_apply": true})).await;
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let _ = decide(&state, approval, ApprovalStatus::Approved)
            .await
            .unwrap();
        let calls = fake.calls.lock().unwrap().clone();
        let snap = calls
            .iter()
            .position(|c| c.starts_with("snapshot:merion-pre-"))
            .expect("a snapshot");
        let apply = calls.iter().position(|c| c == "apply").unwrap();
        assert!(
            snap < apply,
            "the snapshot must come before the apply: {calls:?}"
        );

        let r = report_for(&state, session.id).await;
        assert_eq!(r["rollback"][0]["state"], "undo_available");
        let cs = Uuid::parse_str("00000000-0000-0000-0000-00000000c0de").unwrap();
        let restore = |confirm: bool| {
            restore_changeset(
                State(state.clone()),
                Path((session.id, cs)),
                Json(RestoreRequest { confirm }),
            )
        };
        assert_eq!(
            restore(false).await.unwrap_err().status,
            StatusCode::BAD_REQUEST
        );
        assert!(!fake
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.starts_with("restore:")));
        let _ = restore(true).await.unwrap();
        assert!(fake
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.starts_with("restore:merion-pre-")));
        assert_eq!(
            report_for(&state, session.id).await["rollback"][0]["state"],
            "restored_from_snapshot"
        );
        assert_eq!(
            restore(true).await.unwrap_err().status,
            StatusCode::CONFLICT,
            "only once"
        );
    }

    #[tokio::test]
    async fn without_the_opt_in_nothing_is_snapshotted_and_a_restore_is_refused() {
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = session_with_manifest(&state, json!({})).await;
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let _ = decide(&state, approval, ApprovalStatus::Approved)
            .await
            .unwrap();
        assert!(!fake
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.starts_with("snapshot:")));
        let cs = Uuid::parse_str("00000000-0000-0000-0000-00000000c0de").unwrap();
        let err = restore_changeset(
            State(state.clone()),
            Path((session.id, cs)),
            Json(RestoreRequest { confirm: true }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);
        assert!(err.message.contains("no snapshot"), "{}", err.message);
    }

    #[tokio::test]
    async fn the_recording_is_off_without_a_key_and_signed_masked_and_journaled_with_one() {
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let mut state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = running_session(&state, SessionStatus::Running).await;
        let off = session_recording(State(state.clone()), Path(session.id)).await;
        assert!(off.is_err(), "no key, no recording");

        Arc::get_mut(&mut state).unwrap().config.recording_key = Some([5u8; 32]);
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let _ = decide(&state, approval, ApprovalStatus::Approved)
            .await
            .unwrap();
        let Json(signed) = session_recording(State(state.clone()), Path(session.id))
            .await
            .unwrap();
        let Json(checked) = verify_recording(Json(signed.clone())).await;
        assert_eq!(checked["valid"], true);
        let steps = signed["bundle"]["steps"].as_array().unwrap();
        assert!(steps.iter().any(|s| s["source"] == "approval"));
        assert!(steps
            .iter()
            .all(|s| s.get("prompt").is_none() && s.get("data").is_none()));
        let rows = state
            .store
            .audit
            .list(Some(session.id), usize::MAX)
            .await
            .unwrap();
        assert!(rows.iter().any(|r| r.action == "merion.recording.export"));
    }

    #[tokio::test]
    async fn es256_federation_tokens_need_an_issuer_and_check_against_the_published_keys() {
        use crate::identity::{issue_token, jwks, openid_configuration, TokenRequest};
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let mut state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = session_with_manifest(&state, json!({})).await;
        let name = session.agent.clone();
        let es256 = |aud: &str| {
            Json(TokenRequest {
                audience: aud.into(),
                ttl_seconds: Some(60),
                alg: Some("ES256".into()),
            })
        };
        // Off: no recording key, then a key but no issuer. Both documents are 404 and ES256 is refused.
        Arc::get_mut(&mut state).unwrap().config.recording_key = Some([5u8; 32]);
        assert_eq!(
            openid_configuration(State(state.clone()))
                .await
                .unwrap_err()
                .status,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            jwks(State(state.clone())).await.unwrap_err().status,
            StatusCode::NOT_FOUND
        );
        let no_issuer = issue_token(State(state.clone()), Path(name.clone()), es256("sts")).await;
        assert_eq!(no_issuer.unwrap_err().status, StatusCode::BAD_REQUEST);
        // An unknown algorithm is refused.
        let bad = issue_token(
            State(state.clone()),
            Path(name.clone()),
            Json(TokenRequest {
                audience: "sts".into(),
                ttl_seconds: None,
                alg: Some("none".into()),
            }),
        )
        .await;
        assert_eq!(bad.unwrap_err().status, StatusCode::BAD_REQUEST);

        let issuer = "https://sentra.example.com";
        Arc::get_mut(&mut state).unwrap().config.identity_issuer = Some(issuer.into());
        let Json(doc) = openid_configuration(State(state.clone())).await.unwrap();
        assert_eq!(doc["issuer"], issuer);
        assert_eq!(doc["jwks_uri"], format!("{issuer}/.well-known/jwks.json"));
        let Json(out) = issue_token(State(state.clone()), Path(name.clone()), es256("sts"))
            .await
            .unwrap();
        assert_eq!(out["alg"], "ES256");
        let Json(keys) = jwks(State(state.clone())).await.unwrap();
        assert!(!keys["keys"].as_array().unwrap().is_empty());
        let claims = crate::identity::verify_es256(
            out["token"].as_str().unwrap(),
            &keys,
            issuer,
            "sts",
            Utc::now().timestamp(),
        )
        .unwrap();
        assert_eq!(claims["agent"], name);
        // The key set holds public keys only.
        assert!(keys["keys"]
            .as_array()
            .unwrap()
            .iter()
            .all(|k| k.get("d").is_none()));

        // Rotate: new tokens use generation 1; the set lists both generations until the old one is dropped.
        let before = out["token"].as_str().unwrap().to_string();
        let per_agent = keys["keys"].as_array().unwrap().len();
        {
            let cfg = &mut Arc::get_mut(&mut state).unwrap().config;
            cfg.identity_key_generation = 1;
            cfg.identity_previous_generations = vec![0];
        }
        let Json(rotated) = jwks(State(state.clone())).await.unwrap();
        assert_eq!(rotated["keys"].as_array().unwrap().len(), per_agent * 2);
        let Json(out2) = issue_token(State(state.clone()), Path(name.clone()), es256("sts"))
            .await
            .unwrap();
        let now = Utc::now().timestamp();
        let after = out2["token"].as_str().unwrap();
        assert!(crate::identity::verify_es256(&before, &rotated, issuer, "sts", now).is_ok());
        assert!(crate::identity::verify_es256(after, &rotated, issuer, "sts", now).is_ok());
        // Dropping generation 0 refuses the old token and keeps the new one.
        Arc::get_mut(&mut state)
            .unwrap()
            .config
            .identity_previous_generations
            .clear();
        let Json(only_new) = jwks(State(state.clone())).await.unwrap();
        assert!(crate::identity::verify_es256(&before, &only_new, issuer, "sts", now).is_err());
        assert!(crate::identity::verify_es256(after, &only_new, issuer, "sts", now).is_ok());
    }

    #[tokio::test]
    async fn an_agent_identity_token_needs_the_key_a_sane_request_and_a_running_agent() {
        use crate::identity::{identity_key, issue_token, TokenRequest};
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let mut state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = session_with_manifest(&state, json!({})).await;
        let req = |aud: &str, ttl: Option<u64>| {
            Json(TokenRequest {
                audience: aud.into(),
                ttl_seconds: ttl,
                alg: None,
            })
        };
        let name = session.agent.clone();
        let off = issue_token(State(state.clone()), Path(name.clone()), req("b", None)).await;
        assert_eq!(off.unwrap_err().status, StatusCode::NOT_FOUND);

        Arc::get_mut(&mut state).unwrap().config.recording_key = Some([5u8; 32]);
        for (aud, ttl) in [("", None), ("b", Some(0)), ("b", Some(901))] {
            let e = issue_token(State(state.clone()), Path(name.clone()), req(aud, ttl)).await;
            assert_eq!(e.unwrap_err().status, StatusCode::BAD_REQUEST);
        }
        let missing = issue_token(State(state.clone()), Path("nope".into()), req("b", None)).await;
        assert_eq!(missing.unwrap_err().status, StatusCode::NOT_FOUND);

        let Json(out) = issue_token(
            State(state.clone()),
            Path(name.clone()),
            req("https://b", Some(60)),
        )
        .await
        .unwrap();
        let Json(key) = identity_key(State(state.clone()), Path(name.clone()))
            .await
            .unwrap();
        let pk: [u8; 32] = hex::decode(key["public_key"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let claims = crate::identity::verify(
            out["token"].as_str().unwrap(),
            &pk,
            "https://b",
            Utc::now().timestamp(),
        )
        .unwrap();
        assert_eq!(claims["agent"], name.as_str());
        let rows = state.store.audit.list(None, usize::MAX).await.unwrap();
        let row = rows
            .iter()
            .find(|r| r.action == "identity.issue")
            .expect("an identity.issue row");
        assert!(!row
            .detail
            .to_string()
            .contains(out["token"].as_str().unwrap()));

        state
            .store
            .halt
            .pause_agent(&name, "test".into())
            .await
            .unwrap();
        let stopped = issue_token(State(state.clone()), Path(name), req("b", None)).await;
        assert_eq!(stopped.unwrap_err().status, StatusCode::CONFLICT);
    }

    async fn a2a(state: &Arc<AppState>, agent: &str, body: Value) -> Value {
        let Json(v) = crate::a2a::rpc(
            State(state.clone()),
            Path(agent.to_string()),
            axum::http::HeaderMap::new(),
            axum::body::Bytes::from(body.to_string()),
        )
        .await;
        v
    }

    async fn a2a_from(state: &Arc<AppState>, agent: &str, token: Option<&str>) -> Value {
        let mut headers = axum::http::HeaderMap::new();
        if let Some(t) = token {
            headers.insert(crate::egress::IDENTITY_HEADER, t.parse().unwrap());
        }
        let Json(v) = crate::a2a::rpc(
            State(state.clone()),
            Path(agent.to_string()),
            headers,
            axum::body::Bytes::from(
                json!({"jsonrpc": "2.0", "id": 1, "method": "tasks/get", "params": {"id": Uuid::new_v4()}})
                    .to_string(),
            ),
        )
        .await;
        v
    }

    async fn deploy_named(state: &Arc<AppState>, name: &str, extra: Value) {
        let mut m = json!({"template": "t"});
        m.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        state
            .store
            .deploy_agent(crate::model::DeployAgentRequest {
                name: name.into(),
                bundle_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    "export default 1",
                ),
                manifest: serde_json::from_value(m).unwrap(),
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn an_agent_with_may_call_reaches_only_the_agents_it_lists_and_a_forged_identity_reaches_nothing(
    ) {
        let mut state = crate::goals::tests::test_state().await;
        {
            let s = Arc::get_mut(&mut state).unwrap();
            s.config.a2a_url = Some("https://sentra.example".into());
            s.config.recording_key = Some([7u8; 32]);
        }
        deploy_named(&state, "boss", json!({"may_call": ["worker"]})).await;
        deploy_named(&state, "free", json!({})).await;
        deploy_named(&state, "worker", json!({})).await;
        deploy_named(&state, "secret", json!({})).await;
        let token = |agent: &str, aud: &str, key: [u8; 32]| {
            crate::identity::issue(
                &key,
                agent,
                "v1",
                aud,
                60,
                Utc::now().timestamp(),
                Uuid::new_v4(),
            )
        };
        let msg = |v: &Value| {
            v["error"]["message"]
                .as_str()
                .unwrap_or_default()
                .to_string()
        };
        let own = [7u8; 32];
        // Listed: it gets past the check (the task id is unknown, which is a different error).
        let ok = a2a_from(
            &state,
            "worker",
            Some(&token("boss", "sentra.example", own)),
        )
        .await;
        assert_eq!(ok["error"]["code"], -32001, "{ok}");
        // Not listed.
        let no = a2a_from(
            &state,
            "secret",
            Some(&token("boss", "sentra.example", own)),
        )
        .await;
        assert_eq!(msg(&no), "agent boss may not call agent secret");
        // No may_call: no limit.
        let free = a2a_from(
            &state,
            "secret",
            Some(&token("free", "sentra.example", own)),
        )
        .await;
        assert_eq!(free["error"]["code"], -32001, "{free}");
        // No identity at all is an operator or outside client: not limited here.
        assert_eq!(
            a2a_from(&state, "secret", None).await["error"]["code"],
            -32001
        );
        // Forged: signed by a different key, or for a different audience, or garbage.
        for bad in [
            token("boss", "sentra.example", [9u8; 32]),
            token("boss", "elsewhere.example", own),
            "not.a.token".to_string(),
        ] {
            let r = a2a_from(&state, "worker", Some(&bad)).await;
            assert!(
                msg(&r).starts_with("the caller's identity is not valid"),
                "{r}"
            );
        }
        // A caller that is no longer deployed.
        let gone = a2a_from(
            &state,
            "worker",
            Some(&token("ghost", "sentra.example", own)),
        )
        .await;
        assert_eq!(msg(&gone), "the calling agent is not deployed");
    }

    #[tokio::test]
    async fn an_identity_with_agent_identity_off_is_refused_not_ignored() {
        let mut state = crate::goals::tests::test_state().await;
        Arc::get_mut(&mut state).unwrap().config.a2a_url = Some("https://sentra.example".into());
        deploy_named(&state, "worker", json!({})).await;
        let r = a2a_from(&state, "worker", Some("a.b.c")).await;
        assert_eq!(
            r["error"]["message"],
            "the caller sent an identity, but agent identity is not enabled here"
        );
    }

    #[tokio::test]
    async fn deploy_refuses_an_agent_that_reports_to_or_may_call_itself() {
        let state = crate::goals::tests::test_state().await;
        for extra in [
            json!({"reports_to": "me"}),
            json!({"may_call": ["me"]}),
            json!({"department": " "}),
        ] {
            let mut m = json!({"template": "t"});
            m.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            let req = crate::model::DeployAgentRequest {
                name: "me".into(),
                bundle_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    "export default 1",
                ),
                manifest: serde_json::from_value(m).unwrap(),
            };
            let r = deploy_agent(
                State(state.clone()),
                HeaderMap::new(),
                Bytes::from(serde_json::to_vec(&req).unwrap()),
            )
            .await;
            assert_eq!(r.unwrap_err().status(), StatusCode::BAD_REQUEST, "{extra}");
        }
    }

    #[tokio::test]
    async fn deploy_refuses_an_unknown_input_pii_mode_with_400() {
        let state = crate::goals::tests::test_state().await;
        let body = |mode: &str| {
            json!({
                "name": "pii", "bundle_base64": "ZXhwb3J0IGRlZmF1bHQgMQ==",
                "manifest": {"template": "t", "guardrails": {"input_pii": mode}},
            })
            .to_string()
        };
        let bad = deploy_agent(
            State(state.clone()),
            HeaderMap::new(),
            Bytes::from(body("scrub")),
        )
        .await;
        assert_eq!(bad.unwrap_err().status(), StatusCode::BAD_REQUEST);
        let ok = deploy_agent(State(state), HeaderMap::new(), Bytes::from(body("redact"))).await;
        let (status, Json(rec)) = ok.unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(
            rec.manifest.guardrails.unwrap().input_pii,
            crate::guardrails::InputPiiMode::Redact
        );
    }

    #[tokio::test]
    async fn a2a_is_off_until_a_url_is_set_and_then_serves_a_card_and_refuses_bad_calls() {
        let mut state = crate::goals::tests::test_state().await;
        let session = session_with_manifest(&state, json!({"owner": "platform"})).await;
        let off = crate::a2a::card(State(state.clone()), Path("a".into())).await;
        assert_eq!(off.unwrap_err().status(), StatusCode::NOT_FOUND);
        let rpc =
            json!({"jsonrpc": "2.0", "id": 1, "method": "tasks/get", "params": {"id": session.id}});
        assert_eq!(
            a2a(&state, "a", rpc.clone()).await["error"]["message"],
            "A2A is not enabled"
        );

        Arc::get_mut(&mut state).unwrap().config.a2a_url = Some("https://sentra.example".into());
        let Json(card) = crate::a2a::card(State(state.clone()), Path("a".into()))
            .await
            .unwrap();
        assert_eq!(card["url"], "https://sentra.example/v1/a2a/a");
        assert_eq!(card["provider"]["organization"], "platform");
        let gone = crate::a2a::card(State(state.clone()), Path("nope".into())).await;
        assert_eq!(gone.unwrap_err().status(), StatusCode::NOT_FOUND);

        let code = |v: Value| v["error"]["code"].as_i64().unwrap();
        let junk = crate::a2a::rpc(
            State(state.clone()),
            Path("a".into()),
            axum::http::HeaderMap::new(),
            axum::body::Bytes::from("{not json"),
        )
        .await;
        assert_eq!(code(junk.0), -32700);
        assert_eq!(
            code(
                a2a(
                    &state,
                    "a",
                    json!({"jsonrpc": "1.0", "id": 1, "method": "x"})
                )
                .await
            ),
            -32600
        );
        assert_eq!(
            code(
                a2a(
                    &state,
                    "a",
                    json!({"jsonrpc": "2.0", "id": 1, "method": "tasks/list"})
                )
                .await
            ),
            -32601
        );
        assert_eq!(code(a2a(&state, "nope", rpc).await), -32600);
        let send = |parts: Value, message_id: Value| {
            json!({"jsonrpc": "2.0", "id": "r", "method": "message/send",
            "params": {"message": {"role": "user", "messageId": message_id, "parts": parts}}})
        };
        let text = json!([{"kind": "text", "text": "hi"}]);
        assert_eq!(
            code(a2a(&state, "a", send(json!([{"kind": "file"}]), json!("m1"))).await),
            -32005
        );
        assert_eq!(
            code(a2a(&state, "a", send(text.clone(), json!("bad id!"))).await),
            -32602
        );
        assert_eq!(
            code(a2a(&state, "a", send(text.clone(), json!(null))).await),
            -32602
        );
        // A valid message reaches session creation; with no FluxVM here that fails as an error, never a panic.
        let failed = a2a(&state, "a", send(text, json!("m2"))).await;
        assert_eq!(failed["id"], "r");
        assert!(failed.get("result").is_none() || failed["result"]["kind"] == "task");
    }

    #[tokio::test]
    async fn a_task_is_only_a_session_started_over_a2a_on_that_agent() {
        let mut state = crate::goals::tests::test_state().await;
        let mine = session_with_manifest(&state, json!({})).await;
        Arc::get_mut(&mut state).unwrap().config.a2a_url = Some("https://s".into());
        let id = mine.id;
        let get = |id: Uuid| json!({"jsonrpc": "2.0", "id": 7, "method": "tasks/get", "params": {"id": id}});
        // Not started over A2A: invisible, even though the id is real.
        assert_eq!(a2a(&state, "a", get(id)).await["error"]["code"], -32001);
        let a2a_session = state
            .store
            .update_session(id, |s| {
                s.input = json!({"task": "t", "a2a": {"message_id": "m", "context_id": "ctx-1"}})
            })
            .await
            .unwrap();
        let got = a2a(&state, "a", get(id)).await;
        assert_eq!(got["result"]["status"]["state"], "working");
        assert_eq!(got["result"]["contextId"], "ctx-1");
        assert_eq!(got["result"]["id"], id.to_string());
        assert!(got["result"].get("artifacts").is_none());
        // An undecided approval shows as input-required, with no detail of what is being approved.
        let mut approval = ApprovalRecord {
            id: Uuid::new_v4(),
            session_id: id,
            kind: ApprovalKind::Custom,
            subject: Some("https://secret.example/path".into()),
            planned_action: None,
            prompt: "delete the production database".into(),
            status: ApprovalStatus::Pending,
            comment: None,
            created_at: Utc::now(),
            decided_at: None,
            source_seq: None,
            grant_scope: None,
            preview: None,
            broker_held: false,
            apply_error: None,
            decided_by: None,
        };
        state.store.save_approval(approval.clone()).await.unwrap();
        let waiting = a2a(&state, "a", get(id)).await;
        assert_eq!(waiting["result"]["status"]["state"], "input-required");
        let said = waiting["result"]["status"]["message"].to_string();
        assert!(said.contains("approve a step"));
        assert!(!said.contains("secret.example") && !said.contains("production database"));
        approval.status = ApprovalStatus::Denied;
        state.store.save_approval(approval).await.unwrap();
        assert_eq!(
            a2a(&state, "a", get(id)).await["result"]["status"]["state"],
            "working"
        );
        // Another agent's endpoint does not see it.
        let other = session_with_manifest(&state, json!({})).await;
        assert_ne!(other.id, id);
        state
            .store
            .update_session(id, |s| s.agent = "b".into())
            .await
            .unwrap();
        assert_eq!(a2a(&state, "a", get(id)).await["error"]["code"], -32001);
        state
            .store
            .update_session(id, |s| s.agent = "a".into())
            .await
            .unwrap();
        // Completed: the final result is the artifact.
        state
            .store
            .append_event(id, "session.result", json!("all done"))
            .await
            .unwrap();
        state
            .store
            .update_session(id, |s| s.status = SessionStatus::Completed)
            .await
            .unwrap();
        let done = a2a(&state, "a", get(id)).await;
        assert_eq!(done["result"]["status"]["state"], "completed");
        assert_eq!(
            done["result"]["artifacts"][0]["parts"][0]["text"],
            "all done"
        );
        // An ended task cannot be cancelled.
        let cancel =
            json!({"jsonrpc": "2.0", "id": 8, "method": "tasks/cancel", "params": {"id": id}});
        assert_eq!(a2a(&state, "a", cancel).await["error"]["code"], -32002);
        let _ = a2a_session;
    }

    #[tokio::test]
    async fn the_report_follows_a_real_approve_deny_and_failed_apply() {
        // Applied: checked on measured facts, no automatic undo.
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = running_session(&state, SessionStatus::Running).await;
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let pending = report_for(&state, session.id).await;
        assert!(pending["did"].as_array().unwrap().is_empty());
        assert!(pending["remaining"][0]["what"]
            .as_str()
            .unwrap()
            .contains("waiting for a decision"));
        let _ = decide(&state, approval, ApprovalStatus::Approved)
            .await
            .unwrap();
        let r = report_for(&state, session.id).await;
        assert_eq!(r["did"][0]["type"], "changeset_applied");
        assert_eq!(r["rollback"][0]["state"], "applied_no_automatic_undo");
        assert!(r["checked"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c["result"] == "passed"));

        // Denied: nothing to undo.
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = running_session(&state, SessionStatus::Running).await;
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let _ = decide(&state, approval, ApprovalStatus::Denied)
            .await
            .unwrap();
        let r = report_for(&state, session.id).await;
        assert_eq!(r["did"][0]["type"], "changeset_not_applied");
        assert_eq!(r["rollback"][0]["state"], "nothing_to_undo");

        // Approved but FluxVM could not apply: reported as failed and unknown, not as applied.
        let fake = FakeFlux {
            fail_apply: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            ..Default::default()
        };
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = running_session(&state, SessionStatus::Running).await;
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let _ = decide(&state, approval, ApprovalStatus::Approved).await;
        let r = report_for(&state, session.id).await;
        assert_eq!(r["did"][0]["type"], "changeset_apply_failed");
        assert_eq!(r["rollback"][0]["state"], "unknown");
        assert!(r["checked"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_failed_apply_is_reported_and_the_decision_stays_recorded() {
        let fake = FakeFlux {
            fail_apply: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            ..Default::default()
        };
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = running_session(&state, SessionStatus::Running).await;

        let (approval, _) = speculate_for_test(&state, session.id).await;
        let err = decide(&state, approval, ApprovalStatus::Approved)
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_GATEWAY);
        assert!(err.message.contains("could not apply"), "{}", err.message);
        // The person's decision is not lost, and a second decision is refused.
        let stored = state.store.get_approval(approval).await.unwrap();
        assert_eq!(stored.status, ApprovalStatus::Approved);
        // ...but the record says nothing was applied, so a goal or report cannot read it as done.
        assert!(stored.apply_error.is_some(), "apply_error must be recorded");
        assert!(decide(&state, approval, ApprovalStatus::Approved)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn speculate_needs_a_running_session_and_a_command() {
        let state = crate::goals::tests::test_state().await;
        let stopped = running_session(&state, SessionStatus::Completed).await;
        let err = speculate_session(State(state.clone()), Path(stopped.id), speculate_req("ls"))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);

        let running = running_session(&state, SessionStatus::Running).await;
        let err = speculate_session(State(state.clone()), Path(running.id), speculate_req("   "))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        // FluxVM needs directories to compare; fail here with a clear message.
        let Json(mut no_paths) = speculate_req("ls");
        no_paths.paths = Some(vec!["  ".into()]);
        let err = speculate_session(State(state.clone()), Path(running.id), Json(no_paths))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(err.message.contains("paths is required"), "{}", err.message);
        let long = "x".repeat(MAX_SPECULATE_COMMAND_BYTES + 1);
        let err = speculate_session(State(state), Path(running.id), speculate_req(&long))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn confidential_sessions_cannot_speculate_or_hold_grants() {
        let state = crate::goals::tests::test_state().await;
        let mut session = running_session(&state, SessionStatus::Running).await;
        session.confidential = Some(crate::model::ConfidentialStatus {
            active: true,
            tech: None,
            reason: String::new(),
        });
        state.store.save_session(session.clone()).await.unwrap();
        let err = speculate_session(State(state.clone()), Path(session.id), speculate_req("ls"))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::FORBIDDEN);
        let err = create_session_grant(
            State(state),
            Path(session.id),
            Json(CreateSessionGrantRequest {
                credential: "c".into(),
                hosts: vec!["example.com".into()],
                ttl_seconds: None,
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn grant_ttl_and_host_count_are_bounded() {
        let state = crate::goals::tests::test_state().await;
        let session = running_session(&state, SessionStatus::Running).await;
        for ttl in [0, -5, MAX_GRANT_TTL_SECONDS + 1] {
            let err = create_session_grant(
                State(state.clone()),
                Path(session.id),
                Json(CreateSessionGrantRequest {
                    credential: "c".into(),
                    hosts: vec!["example.com".into()],
                    ttl_seconds: Some(ttl),
                }),
            )
            .await
            .unwrap_err();
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "ttl {ttl}");
        }
        let hosts = (0..=MAX_GRANT_HOSTS)
            .map(|i| format!("h{i}.example.com"))
            .collect();
        let err = create_session_grant(
            State(state),
            Path(session.id),
            Json(CreateSessionGrantRequest {
                credential: "c".into(),
                hosts,
                ttl_seconds: None,
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn an_expired_changeset_approval_is_closed_not_approved() {
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = running_session(&state, SessionStatus::Running).await;
        let (approval, _) = speculate_for_test(&state, session.id).await;

        let mut record = state.store.get_approval(approval).await.unwrap();
        record.planned_action.as_mut().unwrap()["expires_at"] = json!(1);
        state.store.save_approval(record).await.unwrap();

        let err = decide(&state, approval, ApprovalStatus::Approved)
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);
        let stored = state.store.get_approval(approval).await.unwrap();
        assert_eq!(stored.status, ApprovalStatus::Expired);
    }

    /// A user's session with an auto-approve policy for `/work`, and the pending approval to decide.
    async fn auto_approve_setup() -> (
        Arc<AppState>,
        SessionRecord,
        ApprovalRecord,
        crate::fluxvm::Changeset,
    ) {
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let mut session = running_session(&state, SessionStatus::Running).await;
        session.user_id = Some("u".into());
        state.store.save_session(session.clone()).await.unwrap();
        let policy: crate::changeset_policy::ChangesetPolicy =
            serde_json::from_str(r#"{"id":"notes","paths":["/work"],"max_bytes":100}"#).unwrap();
        state
            .store
            .save_changeset_policy("u", &session.agent, policy)
            .await
            .unwrap();
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let record = state.store.get_approval(approval).await.unwrap();
        let mut cs: crate::fluxvm::Changeset = serde_json::from_value(fake_changeset(
            &session.sandbox_id.to_string(),
            "00000000-0000-0000-0000-00000000c0de",
            "pending",
        ))
        .unwrap();
        cs.changes = json!({"added": ["/work/a.txt"], "modified": [], "deleted": []});
        cs.side_effects = json!({"egress": "blocked", "non_replayable": []});
        cs.staged = json!({"/work/a.txt": {"size": 6}});
        (state, session, record, cs)
    }

    /// A fake FluxVM and a state whose data policy protects `/work/hr`. The policy file is returned to be rewritten.
    async fn data_policy_setup() -> (
        Arc<AppState>,
        SessionRecord,
        FakeFlux,
        std::path::PathBuf,
        tempfile::TempDir,
    ) {
        let fake = FakeFlux::default();
        let url = start_fake_flux(fake.clone()).await;
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("data-policy.json");
        std::fs::write(&file, HR_POLICY).unwrap();
        let mut config = crate::goals::tests::test_state_with_fluxvm(&url)
            .await
            .config
            .clone();
        config.data_policy_file = Some(file.clone());
        let state = AppState::from_config(config).await.unwrap();
        let session = running_session(&state, SessionStatus::Running).await;
        (state, session, fake, file, tmp)
    }

    const HR_POLICY: &str = r#"{"rules":[{"id":"hr","label":"restricted","paths":["/work/hr"]}]}"#;

    fn changes(path: &str) -> Value {
        json!({"added": [], "modified": [path], "deleted": []})
    }

    async fn access_rows(state: &AppState) -> Vec<crate::audit::AuditEntry> {
        let mut rows = state.store.audit.list(None, usize::MAX).await.unwrap();
        rows.retain(|e| e.action == crate::data_policy::ACTION);
        rows
    }

    fn approve() -> Json<DecideApprovalRequest> {
        Json(DecideApprovalRequest {
            decision: ApprovalStatus::Approved,
            scope: None,
            comment: None,
            device_id: None,
            signature: None,
        })
    }

    #[tokio::test]
    async fn a_change_to_a_protected_file_is_rejected_before_anyone_is_asked() {
        let (state, session, fake, _file, _tmp) = data_policy_setup().await;
        *fake.changes.lock().unwrap() = Some(changes("/work/hr/pay.csv"));
        let err = speculate_session(State(state.clone()), Path(session.id), speculate_req("x"))
            .await
            .unwrap_err();
        assert_eq!(err.status(), StatusCode::FORBIDDEN);
        assert_eq!(*fake.calls.lock().unwrap(), ["speculate", "reject"]);
        assert!(state.store.list_approvals().await.is_empty());
        let rows = access_rows(&state).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].phase, AuditPhase::Denied);
        assert_eq!(rows[0].detail["paths"], json!(["/work/hr/pay.csv"]));
        assert_eq!(rows[0].detail["rules"], json!(["hr"]));
    }

    #[tokio::test]
    async fn a_rule_added_after_the_question_stops_the_approval_and_the_retry() {
        let (state, session, fake, file, _tmp) = data_policy_setup().await;
        *fake.changes.lock().unwrap() = Some(changes("/work/notes/a.txt"));
        let (approval, _) = speculate_for_test(&state, session.id).await;
        std::fs::write(
            &file,
            r#"{"rules":[{"id":"n","label":"restricted","paths":["/work/notes"]}]}"#,
        )
        .unwrap();
        let decide = || {
            decide_approval(
                State(state.clone()),
                Extension(Principal::Operator),
                Path(approval),
                approve(),
            )
        };
        assert_eq!(decide().await.unwrap_err().status(), StatusCode::FORBIDDEN);
        let record = state.store.get_approval(approval).await.unwrap();
        assert_eq!(record.status, ApprovalStatus::Pending);
        assert_eq!(*fake.calls.lock().unwrap(), ["speculate"]);

        // Approved while allowed, apply failed, then protected: the retry writes nothing either.
        std::fs::write(&file, HR_POLICY).unwrap();
        fake.fail_apply
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(decide().await.is_err());
        fake.fail_apply
            .store(false, std::sync::atomic::Ordering::SeqCst);
        std::fs::write(
            &file,
            r#"{"rules":[{"id":"n","label":"restricted","paths":["/work/notes"]}]}"#,
        )
        .unwrap();
        let before = fake.calls.lock().unwrap().len();
        let err = retry_apply(State(state.clone()), Path(approval))
            .await
            .unwrap_err();
        assert_eq!(err.status(), StatusCode::FORBIDDEN);
        assert_eq!(fake.calls.lock().unwrap().len(), before);
    }

    #[tokio::test]
    async fn an_unreadable_data_policy_refuses_and_a_policy_auto_approval_does_not_override_it() {
        let (state, mut session, fake, file, _tmp) = data_policy_setup().await;
        session.user_id = Some("u".into());
        state.store.save_session(session.clone()).await.unwrap();
        let auto: crate::changeset_policy::ChangesetPolicy =
            serde_json::from_str(r#"{"id":"notes","paths":["/work"]}"#).unwrap();
        state
            .store
            .save_changeset_policy("u", &session.agent, auto)
            .await
            .unwrap();
        *fake.changes.lock().unwrap() = Some(changes("/work/a.txt"));
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let mut record = state.store.get_approval(approval).await.unwrap();
        record.status = ApprovalStatus::Pending;
        let cs: crate::fluxvm::Changeset = serde_json::from_value({
            let mut v = fake_changeset(
                &session.sandbox_id.to_string(),
                "00000000-0000-0000-0000-00000000c0de",
                "pending",
            );
            v["changes"] = json!({"added": ["/work/a.txt"], "modified": [], "deleted": []});
            v["side_effects"] = json!({"egress": "blocked", "non_replayable": []});
            v
        })
        .unwrap();
        std::fs::remove_file(&file).unwrap();
        let (decided, _) = auto_decide_changeset(&state, &session, record, &cs).await;
        assert_eq!(decided.status, ApprovalStatus::Pending);
        let err = decide_approval(
            State(state.clone()),
            Extension(Principal::Operator),
            Path(approval),
            approve(),
        )
        .await
        .unwrap_err();
        assert_eq!(err.status(), StatusCode::FORBIDDEN);
        assert!(!fake.calls.lock().unwrap().iter().any(|c| c == "apply"));
    }

    #[tokio::test]
    async fn an_auto_approval_does_not_override_the_data_policy() {
        let (state, mut session, fake, file, _tmp) = data_policy_setup().await;
        session.user_id = Some("u".into());
        state.store.save_session(session.clone()).await.unwrap();
        let auto: crate::changeset_policy::ChangesetPolicy =
            serde_json::from_str(r#"{"id":"notes","paths":["/work"]}"#).unwrap();
        state
            .store
            .save_changeset_policy("u", &session.agent, auto)
            .await
            .unwrap();
        std::fs::write(&file, r#"{"rules":[]}"#).unwrap();
        *fake.changes.lock().unwrap() = Some(changes("/work/hr/pay.csv"));
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let record = state.store.get_approval(approval).await.unwrap();
        std::fs::write(&file, HR_POLICY).unwrap();
        let mut body = fake_changeset(
            &session.sandbox_id.to_string(),
            "00000000-0000-0000-0000-00000000c0de",
            "pending",
        );
        // Inside the auto-approve policy in every other way.
        body["changes"] = json!({"added": ["/work/hr/pay.csv"], "modified": [], "deleted": []});
        body["side_effects"] = json!({"egress": "blocked", "non_replayable": []});
        let cs: crate::fluxvm::Changeset = serde_json::from_value(body).unwrap();
        let (decided, _) = auto_decide_changeset(&state, &session, record, &cs).await;
        assert_eq!(decided.status, ApprovalStatus::Pending);
        assert!(!fake.calls.lock().unwrap().iter().any(|c| c == "apply"));
        assert_eq!(access_rows(&state).await[0].detail["stage"], "auto");
    }

    #[tokio::test]
    async fn an_auto_approval_records_the_policy_that_decided_it() {
        let (state, session, record, cs) = auto_approve_setup().await;
        let (decided, apply_error) = auto_decide_changeset(&state, &session, record, &cs).await;
        assert!(apply_error.is_none(), "{apply_error:?}");
        assert_eq!(decided.status, ApprovalStatus::Approved);
        assert_eq!(decided.decided_by.as_deref(), Some("policy:notes:v1"));
    }

    #[tokio::test]
    async fn a_pull_request_follow_up_is_never_auto_approved() {
        let (state, mut session, record, cs) = auto_approve_setup().await;
        // Inside the policy in every way; only where the session came from differs.
        session.request_id = Some("pr-follow-up:0:1".into());
        let (decided, _) = auto_decide_changeset(&state, &session, record, &cs).await;
        assert_eq!(decided.status, ApprovalStatus::Pending);
    }

    #[tokio::test]
    async fn the_per_user_cap_counts_the_users_other_sessions() {
        let (state, session, record, cs) = auto_approve_setup().await;
        // The same user's other session already used the hourly allowance.
        let mut other = running_session(&state, SessionStatus::Running).await;
        other.user_id = Some("u".into());
        state.store.save_session(other.clone()).await.unwrap();
        for _ in 0..crate::changeset_policy::MAX_AUTO_PER_USER_PER_HOUR {
            let mut seeded = record.clone();
            seeded.id = Uuid::new_v4();
            seeded.session_id = other.id;
            seeded.status = ApprovalStatus::Approved;
            seeded.decided_at = Some(Utc::now());
            seeded.decided_by = Some("policy:notes:v1".into());
            state.store.save_approval(seeded).await.unwrap();
        }
        let (decided, _) = auto_decide_changeset(&state, &session, record, &cs).await;
        assert_eq!(
            decided.status,
            ApprovalStatus::Pending,
            "a person decides past the cap"
        );
        let entries = state.store.audit.list(Some(session.id), 100).await.unwrap();
        assert!(entries.iter().any(|e| e.action == "changeset.policy"
            && e.detail["reason"]
                .as_str()
                .is_some_and(|r| r.contains("for this user"))));
    }

    #[tokio::test]
    async fn retry_apply_finishes_a_failed_apply_once_and_refuses_the_wrong_state() {
        let fake = FakeFlux {
            fail_apply: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            ..Default::default()
        };
        let url = start_fake_flux(fake.clone()).await;
        let state = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let session = running_session(&state, SessionStatus::Running).await;
        let calls = || fake.calls.lock().unwrap().clone();

        // Not yet approved: nothing to retry.
        let (approval, _) = speculate_for_test(&state, session.id).await;
        let err = retry_apply(State(state.clone()), Path(approval))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);

        // Approve; FluxVM refuses the apply and the record says so.
        decide(&state, approval, ApprovalStatus::Approved)
            .await
            .unwrap_err();
        assert!(state
            .store
            .get_approval(approval)
            .await
            .unwrap()
            .apply_error
            .is_some());

        // While FluxVM still refuses, the retry fails and the error stays.
        let err = retry_apply(State(state.clone()), Path(approval))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_GATEWAY);
        assert!(state
            .store
            .get_approval(approval)
            .await
            .unwrap()
            .apply_error
            .is_some());

        // Once FluxVM accepts, the retry applies the already-approved changeset (no second approve) and clears it.
        fake.fail_apply
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let before = calls().iter().filter(|c| *c == "approve").count();
        let Json(done) = retry_apply(State(state.clone()), Path(approval))
            .await
            .unwrap();
        assert!(done.apply_error.is_none());
        assert_eq!(calls().iter().filter(|c| *c == "approve").count(), before);
        assert_eq!(calls().last().map(String::as_str), Some("apply"));
        assert!(state
            .store
            .get_approval(approval)
            .await
            .unwrap()
            .apply_error
            .is_none());

        // Nothing left to retry, so a second call is refused and does not apply again.
        let applies = calls().iter().filter(|c| *c == "apply").count();
        let err = retry_apply(State(state.clone()), Path(approval))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);
        assert_eq!(calls().iter().filter(|c| *c == "apply").count(), applies);
    }

    #[tokio::test]
    async fn purge_erases_an_ended_released_session_and_journals_it() {
        let state = crate::goals::tests::test_state().await;
        let mut s: SessionRecord = serde_json::from_value(json!({
            "id": Uuid::new_v4(), "agent": "billing", "agent_version": "v1",
            "sandbox_id": Uuid::new_v4(), "status": "running",
            "input": {"prompt": "x"},
            "created_at": chrono::Utc::now(), "updated_at": chrono::Utc::now(),
            "last_event_seq": 0, "guest_event_cursor": 0, "capability_token": "x"
        }))
        .unwrap();
        let id = s.id;
        state.store.save_session(s.clone()).await.unwrap();
        state
            .store
            .append_event(id, "session.log", json!({"line": "x"}))
            .await
            .unwrap();
        let dir = state.config.state_dir.join("sessions").join(id.to_string());
        // Live: refused.
        let err = purge_session(State(state.clone()), Path(id))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);
        // Ended but the sandbox is still held: refused.
        s.status = SessionStatus::Completed;
        s.sandbox_released = false;
        state.store.save_session(s.clone()).await.unwrap();
        let err = purge_session(State(state.clone()), Path(id))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::CONFLICT);
        assert!(dir.exists() && state.store.get_session(id).await.is_some());
        // Ended and released: gone from memory and disk, and journaled without text.
        state
            .store
            .update_session(id, |s| s.sandbox_released = true)
            .await
            .unwrap();
        let ok = purge_session(State(state.clone()), Path(id)).await.unwrap();
        assert_eq!(ok, StatusCode::NO_CONTENT);
        assert!(state.store.get_session(id).await.is_none());
        assert!(!dir.exists(), "the session directory is removed");
        let rows = state.store.audit.list(Some(id), 10).await.unwrap();
        let row = rows
            .iter()
            .find(|r| r.action == "session.purged")
            .expect("journaled");
        assert!(!serde_json::to_string(row).unwrap().contains("\"prompt\""));
        // Gone now: a second purge is a 404.
        let err = purge_session(State(state.clone()), Path(id))
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn rerun_of_must_name_a_finished_run_of_the_same_agent() {
        let state = crate::goals::tests::test_state().await;
        let agent = agent_with(crate::model::Confidential::default());
        let mut source: SessionRecord = serde_json::from_value(json!({
            "id": Uuid::new_v4(), "agent": agent.name, "agent_version": "v",
            "sandbox_id": Uuid::new_v4(), "status": "running",
            "input": {"prompt": "x"},
            "created_at": chrono::Utc::now(), "updated_at": chrono::Utc::now(),
            "last_event_seq": 0, "guest_event_cursor": 0, "capability_token": "x"
        }))
        .unwrap();
        state.store.save_session(source.clone()).await.unwrap();
        let ask = |rerun_of: Uuid| CreateSessionRequest {
            agent: agent.name.clone(),
            input: json!({"prompt": "again"}),
            ttl_seconds: None,
            request_id: None,
            start_policy: Default::default(),
            parent_session_id: None,
            rerun_of: Some(rerun_of),
            user_id: None,
        };
        let refused = |why: ApiResult<(StatusCode, Json<SessionView>)>| match why {
            Err(err) => err,
            Ok(_) => panic!("the request was accepted"),
        };
        // No such run.
        let err = refused(
            create_session_for(
                state.clone(),
                ask(Uuid::new_v4()),
                Some(agent.clone()),
                false,
            )
            .await,
        );
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        // Still running.
        let err = refused(
            create_session_for(state.clone(), ask(source.id), Some(agent.clone()), false).await,
        );
        assert_eq!(err.status, StatusCode::CONFLICT);
        // Finished, but another agent's run.
        source.status = SessionStatus::Completed;
        source.agent = "other".into();
        state.store.save_session(source.clone()).await.unwrap();
        let err = refused(
            create_session_for(state.clone(), ask(source.id), Some(agent.clone()), false).await,
        );
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
    }
}

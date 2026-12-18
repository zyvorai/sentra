// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Ephemeral agents: a throwaway child agent for one task, with a budget carved out of its parent.
//!
//! `POST /v1/sessions/{id}/ephemeral` (operator) derives a one-off agent from an existing deployed *base* agent and starts a
//! child session of it. The derived agent can only be **narrower** than its base:
//!
//! - It has a mandatory tool-call budget (`max_tool_calls`, at most [`MAX_CALLS`]) and lifetime (`ttl_seconds`, 30 to
//!   [`MAX_TTL`]); neither may exceed the base agent's own. The calls are **deducted from the parent's** `max_tool_calls` when the
//!   parent has one (refused if it has fewer left), so a parent cannot multiply its budget by spawning children.
//! - Hosts and skills are inherited or a subset of the base's. Credentials are **none unless named**, and then a subset of the base's.
//! - No persistent home, memory, suggestions, agent card, warm pool or `may_call`: it can talk to nobody and keeps nothing.
//! - One session at a time, at most [`MAX_LIVE`] live children per parent, and an ephemeral agent cannot spawn another.
//!
//! Its name is `eph-<random>`; that prefix is reserved, and ordinary deploys may not use it. A background reaper retires an ephemeral
//! agent once it has no live session (so nothing new can start on it), and removes the files of ones retired for [`KEEP_DAYS`] days.
//! The spawn is recorded on the parent (`session.ephemeral`) and in the audit journal.
//!
//! Operator only for now: an agent cannot spawn one itself, because that needs a guest-side request the runtime does not have yet.

use crate::{
    app::{ApiError, ApiResult},
    model::{
        AgentManifest, CreateSessionRequest, DeployAgentRequest, SequencePolicy,
        SessionStartPolicy, SessionStatus,
    },
    AppState,
};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use uuid::Uuid;

pub const PREFIX: &str = "eph-";
pub const MAX_CALLS: u32 = 500;
pub const MAX_TTL: u64 = 3600;
pub const MIN_TTL: u64 = 30;
pub const MAX_LIVE: usize = 5;
pub const KEEP_DAYS: u64 = 7;
/// A new ephemeral agent is not reaped before its first session has had time to start.
const GRACE: Duration = Duration::from_secs(120);

#[derive(Debug, Deserialize)]
pub struct EphemeralRequest {
    /// The agent to derive from. Defaults to the parent's own agent.
    #[serde(default)]
    pub base: Option<String>,
    #[serde(default)]
    pub input: Value,
    pub max_tool_calls: u32,
    pub ttl_seconds: u64,
    #[serde(default)]
    pub max_writes: Option<u32>,
    /// A subset of the base's hosts; absent keeps them all.
    #[serde(default)]
    pub egress_allow_hosts: Option<Vec<String>>,
    /// A subset of the base's credentials; absent gives none.
    #[serde(default)]
    pub credentials: Option<Vec<String>>,
    /// A subset of the base's skills; absent keeps them all.
    #[serde(default)]
    pub skills: Option<Vec<String>>,
}

pub fn is_ephemeral(name: &str) -> bool {
    name.starts_with(PREFIX)
}

fn subset(what: &str, asked: &[String], base: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for item in asked {
        if !base.contains(item) {
            return Err(format!("{what} '{item}' is not one the base agent has"));
        }
        if !out.contains(item) {
            out.push(item.clone());
        }
    }
    Ok(out)
}

/// The narrowed manifest, or why the request asks for more than the base allows. Pure, so it is easy to test.
pub fn derive(base: &AgentManifest, req: &EphemeralRequest) -> Result<AgentManifest, String> {
    if !(1..=MAX_CALLS).contains(&req.max_tool_calls) {
        return Err(format!("max_tool_calls must be between 1 and {MAX_CALLS}"));
    }
    if !(MIN_TTL..=MAX_TTL).contains(&req.ttl_seconds) {
        return Err(format!(
            "ttl_seconds must be between {MIN_TTL} and {MAX_TTL}"
        ));
    }
    let base_seq = base.sequence.clone().unwrap_or_default();
    if base_seq
        .max_tool_calls
        .is_some_and(|m| req.max_tool_calls > m)
    {
        return Err(format!(
            "max_tool_calls {} is more than the base agent allows ({})",
            req.max_tool_calls,
            base_seq.max_tool_calls.unwrap_or(0)
        ));
    }
    if base.ttl_seconds.is_some_and(|t| req.ttl_seconds > t) {
        return Err("ttl_seconds is longer than the base agent allows".into());
    }
    if let (Some(asked), Some(cap)) = (req.max_writes, base_seq.max_writes) {
        if asked > cap {
            return Err(format!(
                "max_writes {asked} is more than the base agent allows ({cap})"
            ));
        }
    }
    if req.max_writes == Some(0) {
        return Err("max_writes must be at least 1".into());
    }
    let mut m = base.clone();
    m.egress_allow_hosts = match &req.egress_allow_hosts {
        Some(asked) => subset("host", asked, &base.egress_allow_hosts)?,
        None => base.egress_allow_hosts.clone(),
    };
    m.credentials = match &req.credentials {
        Some(asked) => subset("credential", asked, &base.credentials)?,
        None => Vec::new(),
    };
    m.skills = match &req.skills {
        Some(asked) => subset("skill", asked, &base.skills)?,
        None => base.skills.clone(),
    };
    m.skill_sets = Vec::new(); // already expanded into `skills` when the base was deployed
    m.sequence = Some(SequencePolicy {
        max_tool_calls: Some(req.max_tool_calls),
        max_writes: req.max_writes.or(base_seq.max_writes),
        max_repeats: base_seq.max_repeats.or(Some(5)),
    });
    m.ttl_seconds = Some(req.ttl_seconds);
    m.persistent = false;
    m.home_volume = None;
    m.memory = false;
    m.suggestions = false;
    m.card = false;
    m.warm_pool_size = 0;
    m.max_concurrent_sessions = Some(1);
    m.may_call = Some(Vec::new());
    m.reports_to = None;
    Ok(m)
}

/// `POST /v1/sessions/{id}/ephemeral`.
pub(crate) async fn spawn(
    State(state): State<Arc<AppState>>,
    Path(parent_id): Path<Uuid>,
    Json(req): Json<EphemeralRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let parent = state
        .store
        .get_session(parent_id)
        .await
        .ok_or_else(|| ApiError::not_found("session not found"))?;
    if parent.status != SessionStatus::Running {
        return Err(ApiError::conflict("session is not running"));
    }
    if is_ephemeral(&parent.agent) {
        return Err(ApiError::conflict(
            "an ephemeral agent cannot spawn another",
        ));
    }
    let live = state
        .store
        .list_sessions()
        .await
        .into_iter()
        .filter(|s| {
            s.parent_session_id == Some(parent_id)
                && is_ephemeral(&s.agent)
                && !s.status.is_terminal()
        })
        .count();
    if live >= MAX_LIVE {
        return Err(ApiError::conflict(format!(
            "this session already has {MAX_LIVE} live ephemeral agents"
        )));
    }
    let base_name = req.base.clone().unwrap_or_else(|| parent.agent.clone());
    if is_ephemeral(&base_name) {
        return Err(ApiError::bad_request("an ephemeral agent cannot be a base"));
    }
    let base = state
        .store
        .get_agent(&base_name)
        .await
        .ok_or_else(|| ApiError::not_found("base agent not found"))?;
    let manifest = derive(&base.manifest, &req).map_err(ApiError::bad_request)?;
    // The child cannot outlive what the parent has left.
    if let Some(expires) = parent.expires_at {
        let left = (expires - chrono::Utc::now()).num_seconds();
        if left < MIN_TTL as i64 || req.ttl_seconds as i64 > left {
            return Err(ApiError::conflict(format!(
                "the parent session has {}s left, less than the {}s asked for",
                left.max(0),
                req.ttl_seconds
            )));
        }
    }
    // Pay for the child from the parent's project first, so spawning children cannot get round a shared budget.
    let parent_agent = parent.agent.clone();
    match state
        .store
        .projects
        .charge(&parent_agent, req.max_tool_calls as u64, chrono::Utc::now())
        .await
    {
        Ok(Some(crossed)) => crate::notify::budget_crossed(&state, crossed),
        Ok(None) => {}
        Err(r) => {
            if let Some(crossed) = r.crossed.clone() {
                crate::notify::budget_crossed(&state, *crossed);
            }
            return Err(ApiError::too_many(format!(
                "project '{}' has {} of its {} requests left, not the {} asked for",
                r.project,
                r.limit.saturating_sub(r.used),
                r.limit,
                req.max_tool_calls
            )));
        }
    }
    // Carve the calls out of the parent's own budget, atomically, before anything is created.
    let parent_cap = match state
        .store
        .get_agent_version(&parent.agent, &parent.agent_version)
        .await
    {
        Ok(rec) => rec.manifest.sequence.and_then(|s| s.max_tool_calls),
        Err(_) => None,
    };
    if let Some(cap) = parent_cap {
        let mut taken = false;
        state
            .store
            .update_session(parent_id, |s| {
                if s.tool_calls.saturating_add(req.max_tool_calls) <= cap {
                    s.tool_calls += req.max_tool_calls;
                    taken = true;
                }
            })
            .await
            .map_err(ApiError::internal)?;
        if !taken {
            state
                .store
                .projects
                .refund(&parent_agent, req.max_tool_calls as u64)
                .await;
            return Err(ApiError::too_many(format!(
                "the parent's tool-call budget ({cap}) does not have {} left to give",
                req.max_tool_calls
            )));
        }
    }
    let refund = |state: Arc<AppState>| {
        let parent_agent = parent_agent.clone();
        async move {
            state
                .store
                .projects
                .refund(&parent_agent, req.max_tool_calls as u64)
                .await;
            if parent_cap.is_some() {
                let _ = state
                    .store
                    .update_session(parent_id, |s| {
                        s.tool_calls = s.tool_calls.saturating_sub(req.max_tool_calls)
                    })
                    .await;
            }
        }
    };
    let name = format!("{PREFIX}{}", &Uuid::new_v4().simple().to_string()[..12]);
    let bundle = match state.store.agent_bundle(&base.name, &base.version).await {
        Ok(b) => b,
        Err(e) => {
            refund(state.clone()).await;
            return Err(ApiError::internal(e));
        }
    };
    if let Err(e) = state
        .store
        .deploy_agent(DeployAgentRequest {
            name: name.clone(),
            bundle_base64: base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                bundle,
            ),
            manifest,
        })
        .await
    {
        refund(state.clone()).await;
        return Err(ApiError::bad_request(e));
    }
    let created = crate::app::create_session(
        State(state.clone()),
        Json(CreateSessionRequest {
            agent: name.clone(),
            input: req.input.clone(),
            ttl_seconds: Some(req.ttl_seconds),
            request_id: Some(format!("ephemeral:{parent_id}:{}", Uuid::new_v4().simple())),
            start_policy: SessionStartPolicy::PreferWarm,
            parent_session_id: Some(parent_id),
            rerun_of: None,
            user_id: parent.user_id.clone(),
        }),
    )
    .await;
    let (status, Json(view)) = match created {
        Ok(ok) => ok,
        Err(e) => {
            let _ = state.store.retire_agent(&name).await;
            refund(state.clone()).await;
            return Err(e);
        }
    };
    let detail = json!({
        "session_id": view.id, "agent": name, "base": base.name, "base_version": base.version,
        "max_tool_calls": req.max_tool_calls, "ttl_seconds": req.ttl_seconds,
        "deducted_from_parent": parent_cap.is_some(),
    });
    let _ = state
        .store
        .append_event(parent_id, "session.ephemeral", detail.clone())
        .await;
    let _ = state
        .store
        .audit
        .append(
            Some(parent_id),
            crate::audit::AuditPhase::Performed,
            "session.ephemeral",
            Some(name.clone()),
            detail,
        )
        .await;
    Ok((
        status,
        Json(json!({"session": view, "agent": name, "base": base.name})),
    ))
}

/// Retire ephemeral agents with no live session, and drop the files of long-retired ones. Returns (retired, removed).
pub async fn reap(state: &AppState, now: chrono::DateTime<chrono::Utc>) -> (usize, usize) {
    let mut retired = 0;
    for agent in state.store.list_agents().await {
        if !is_ephemeral(&agent.name)
            || (now - agent.created_at).to_std().unwrap_or_default() < GRACE
        {
            continue;
        }
        if state.store.count_non_terminal_for_agent(&agent.name).await == 0
            && state.store.retire_agent(&agent.name).await.unwrap_or(false)
        {
            retired += 1;
        }
    }
    let removed = state
        .store
        .purge_retired_ephemeral(Duration::from_secs(KEEP_DAYS * 86_400))
        .await
        .unwrap_or(0);
    (retired, removed)
}

pub async fn reaper_loop(state: Arc<AppState>) {
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    loop {
        tick.tick().await;
        let (retired, removed) = reap(&state, chrono::Utc::now()).await;
        if retired + removed > 0 {
            tracing::info!(retired, removed, "ephemeral agents reaped");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> AgentManifest {
        serde_json::from_value(json!({
            "template": "t",
            "credentials": ["mail", "crm"],
            "egress_allow_hosts": ["a.example.com", "b.example.com"],
            "skills": ["s1@v1"],
            "sequence": {"max_tool_calls": 100, "max_writes": 10},
            "ttl_seconds": 1800,
            "persistent": true,
            "memory": true,
            "card": true,
            "may_call": ["peer"],
            "reports_to": "boss",
            "warm_pool_size": 3
        }))
        .unwrap()
    }

    fn req(v: Value) -> EphemeralRequest {
        let mut r = json!({"max_tool_calls": 20, "ttl_seconds": 300});
        r.as_object_mut()
            .unwrap()
            .extend(v.as_object().unwrap().clone());
        serde_json::from_value(r).unwrap()
    }

    #[test]
    fn the_derived_agent_is_narrower_and_keeps_nothing() {
        let m = derive(&base(), &req(json!({}))).unwrap();
        assert_eq!(m.sequence.as_ref().unwrap().max_tool_calls, Some(20));
        assert_eq!(m.sequence.as_ref().unwrap().max_writes, Some(10));
        assert_eq!(m.ttl_seconds, Some(300));
        assert!(m.credentials.is_empty(), "no credentials unless named");
        assert_eq!(m.egress_allow_hosts, ["a.example.com", "b.example.com"]);
        assert!(!m.persistent && !m.memory && !m.card && m.home_volume.is_none());
        assert_eq!((m.warm_pool_size, m.max_concurrent_sessions), (0, Some(1)));
        assert_eq!(m.may_call, Some(vec![]));
        assert_eq!(m.reports_to, None);
    }

    #[test]
    fn it_cannot_ask_for_more_than_the_base_has() {
        for (case, why) in [
            (json!({"max_tool_calls": 101}), "more than the base"),
            (json!({"max_tool_calls": 0}), "between"),
            (json!({"max_tool_calls": 501}), "between"),
            (json!({"ttl_seconds": 1801}), "longer than the base"),
            (json!({"ttl_seconds": 10}), "between"),
            (json!({"max_writes": 11}), "more than the base"),
            (json!({"max_writes": 0}), "at least 1"),
            (json!({"credentials": ["bank"]}), "not one the base"),
            (
                json!({"egress_allow_hosts": ["evil.example.net"]}),
                "not one the base",
            ),
            (json!({"skills": ["other@v1"]}), "not one the base"),
        ] {
            let err = derive(&base(), &req(case.clone())).unwrap_err();
            assert!(err.contains(why), "{case}: {err}");
        }
        let m = derive(&base(), &req(json!({"credentials": ["mail", "mail"], "egress_allow_hosts": ["a.example.com"], "max_writes": 2}))).unwrap();
        assert_eq!(m.credentials, ["mail"]);
        assert_eq!(m.egress_allow_hosts, ["a.example.com"]);
        assert_eq!(m.sequence.unwrap().max_writes, Some(2));
    }

    #[test]
    fn a_base_without_limits_still_gets_a_loop_breaker() {
        let mut b = base();
        b.sequence = None;
        b.ttl_seconds = None;
        let m = derive(&b, &req(json!({}))).unwrap();
        assert_eq!(m.sequence.unwrap().max_repeats, Some(5));
    }

    async fn deployed(
        state: &Arc<AppState>,
        name: &str,
        extra: Value,
    ) -> crate::model::AgentRecord {
        let mut m = json!({"template": "t"});
        m.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        state
            .store
            .deploy_agent(DeployAgentRequest {
                name: name.into(),
                bundle_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    "export default 1",
                ),
                manifest: serde_json::from_value(m).unwrap(),
            })
            .await
            .unwrap()
    }

    async fn parent_of(
        state: &Arc<AppState>,
        agent: &crate::model::AgentRecord,
    ) -> crate::model::SessionRecord {
        let mut s = crate::app::tests::running_session(state, SessionStatus::Running).await;
        s.agent = agent.name.clone();
        s.agent_version = agent.version.clone();
        state.store.save_session(s.clone()).await.unwrap();
        s
    }

    #[tokio::test]
    async fn the_parents_budget_is_charged_and_refunded_when_nothing_starts() {
        let state = crate::goals::tests::test_state().await;
        let a = deployed(
            &state,
            "boss-a",
            json!({"sequence": {"max_tool_calls": 50}, "credentials": []}),
        )
        .await;
        let parent = parent_of(&state, &a).await;
        // There is no FluxVM behind the test state, so the child session cannot start: the spawn fails and the charge comes back.
        let r = spawn(
            State(state.clone()),
            Path(parent.id),
            Json(req(json!({"max_tool_calls": 30}))),
        )
        .await;
        assert!(r.is_err());
        assert_eq!(
            state.store.get_session(parent.id).await.unwrap().tool_calls,
            0,
            "refunded"
        );
        assert!(
            state
                .store
                .list_agents()
                .await
                .iter()
                .all(|x| !is_ephemeral(&x.name)),
            "the half-made agent was retired"
        );
        // More than the parent has left is refused before anything is made.
        state
            .store
            .update_session(parent.id, |s| s.tool_calls = 40)
            .await
            .unwrap();
        let err = spawn(
            State(state.clone()),
            Path(parent.id),
            Json(req(json!({"max_tool_calls": 30}))),
        )
        .await
        .unwrap_err();
        assert!(
            ApiError::message(&err).contains("does not have 30 left"),
            "{}",
            ApiError::message(&err)
        );
        assert_eq!(
            state.store.get_session(parent.id).await.unwrap().tool_calls,
            40
        );
    }

    #[tokio::test]
    async fn refusals_an_ephemeral_parent_a_missing_base_a_stopped_parent() {
        let state = crate::goals::tests::test_state().await;
        let a = deployed(&state, "boss-b", json!({})).await;
        let parent = parent_of(&state, &a).await;
        let err = spawn(
            State(state.clone()),
            Path(parent.id),
            Json(req(json!({"base": "nobody"}))),
        )
        .await
        .unwrap_err();
        assert!(ApiError::message(&err).contains("base agent not found"));
        let err = spawn(
            State(state.clone()),
            Path(parent.id),
            Json(req(json!({"base": "eph-abc"}))),
        )
        .await
        .unwrap_err();
        assert!(ApiError::message(&err).contains("cannot be a base"));
        let e = deployed(&state, "eph-aaaaaaaaaaaa", json!({})).await;
        let child = parent_of(&state, &e).await;
        let err = spawn(State(state.clone()), Path(child.id), Json(req(json!({}))))
            .await
            .unwrap_err();
        assert!(ApiError::message(&err).contains("cannot spawn another"));
        state
            .store
            .update_session(parent.id, |s| s.status = SessionStatus::Completed)
            .await
            .unwrap();
        let err = spawn(State(state.clone()), Path(parent.id), Json(req(json!({}))))
            .await
            .unwrap_err();
        assert!(ApiError::message(&err).contains("not running"));
        let err = spawn(
            State(state.clone()),
            Path(Uuid::new_v4()),
            Json(req(json!({}))),
        )
        .await
        .unwrap_err();
        assert!(ApiError::message(&err).contains("not found"));
    }

    #[tokio::test]
    async fn the_reaper_retires_idle_ephemeral_agents_and_leaves_everything_else() {
        let state = crate::goals::tests::test_state().await;
        deployed(&state, "keeper", json!({})).await;
        let idle = deployed(&state, "eph-111111111111", json!({})).await;
        let busy = deployed(&state, "eph-222222222222", json!({})).await;
        let mut s = crate::app::tests::running_session(&state, SessionStatus::Running).await;
        s.agent = busy.name.clone();
        s.agent_version = busy.version.clone();
        state.store.save_session(s).await.unwrap();
        let soon = chrono::Utc::now();
        assert_eq!(reap(&state, soon).await.0, 0, "too new to reap");
        let later = soon + chrono::Duration::seconds(300);
        assert_eq!(reap(&state, later).await.0, 1);
        let names: Vec<String> = state
            .store
            .list_agents()
            .await
            .into_iter()
            .map(|a| a.name)
            .collect();
        assert!(names.contains(&"keeper".to_string()) && names.contains(&busy.name));
        assert!(!names.contains(&idle.name));
    }

    #[tokio::test]
    async fn an_ordinary_deploy_cannot_take_the_reserved_name() {
        let state = crate::goals::tests::test_state().await;
        let mut req = DeployAgentRequest {
            name: "eph-mine".into(),
            bundle_base64: base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                "export default 1",
            ),
            manifest: serde_json::from_value(json!({"template": "t"})).unwrap(),
        };
        let err = crate::app::validate_deploy(&state, &mut req)
            .await
            .unwrap_err();
        assert!(
            ApiError::message(&err).contains("reserved"),
            "{}",
            ApiError::message(&err)
        );
        req.name = "ephemeral-notes".into();
        assert!(
            crate::app::validate_deploy(&state, &mut req).await.is_ok(),
            "only the exact prefix is reserved"
        );
    }

    #[tokio::test]
    async fn spawning_children_is_paid_for_from_the_parents_project() {
        let state = crate::goals::tests::test_state().await;
        let a = deployed(&state, "boss-p", json!({})).await;
        let parent = parent_of(&state, &a).await;
        let spec: crate::projects::ProjectSpec = serde_json::from_value(
            json!({"name": "P", "owner": "ana", "agents": ["boss-p"], "budget": {"max_tool_calls": 25}}),
        )
        .unwrap();
        state
            .store
            .projects
            .create(spec, chrono::Utc::now())
            .await
            .unwrap();
        // 30 asked, 25 in the project: refused up front, nothing taken.
        let err = spawn(
            State(state.clone()),
            Path(parent.id),
            Json(req(json!({"max_tool_calls": 30}))),
        )
        .await
        .unwrap_err();
        assert!(
            ApiError::message(&err).contains("25 of its 25"),
            "{}",
            ApiError::message(&err)
        );
        // 20 fits, then the spawn fails (no FluxVM here) and the 20 are given back.
        assert!(spawn(
            State(state.clone()),
            Path(parent.id),
            Json(req(json!({"max_tool_calls": 20})))
        )
        .await
        .is_err());
        assert_eq!(
            state
                .store
                .projects
                .project_of("boss-p")
                .await
                .unwrap()
                .used_tool_calls,
            0
        );
    }
}

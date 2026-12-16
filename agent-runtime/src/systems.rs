// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! A system: several agents, their schedules and who may call whom, deployed together from one file.
//!
//! `POST /v1/systems/deploy` takes the agents (each exactly as `POST /v1/agents` takes it), the schedules to run
//! them on, and a `permissions` preset that sets every agent's `may_call` (see `org.rs`):
//!
//! - `manual` (default): each agent keeps the `may_call` its own manifest names, or none.
//! - `full-mesh`: every agent may call every other agent in the system.
//! - `hierarchy`: an agent may call the agents that report to it, and the one it reports to.
//! - `isolated`: no agent may call another.
//!
//! A preset other than `manual` and an explicit `may_call` in a manifest contradict each other, so that is refused
//! rather than one silently winning. Everything is checked before the first agent is stored: a bad manifest, an
//! unknown agent in a schedule, a bad cron line or a loop in the reporting lines changes nothing. Once checking
//! passes the agents are stored in order. Agent versions are immutable and a second deploy of the same file stores
//! the same versions and reuses the schedules it already made, so a failure part-way is fixed by deploying again.
//! `dry_run` stops after the checks and returns what would be deployed. The signature header of a policy-trust
//! deployment covers the whole body, exactly as for one agent.

use crate::{
    app::{header_str, ApiError, ApiResult},
    audit::AuditPhase,
    model::{CreateScheduleRequest, DeployAgentRequest},
    AppState,
};
use axum::{extract::State, http::HeaderMap, http::StatusCode, Json};
use base64::Engine;
use bytes::Bytes;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::BTreeSet, sync::Arc};

pub const MAX_AGENTS: usize = 32;
pub const MAX_SCHEDULES: usize = 64;

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Permissions {
    #[default]
    Manual,
    FullMesh,
    Hierarchy,
    Isolated,
}

#[derive(Debug, Deserialize)]
pub struct SystemManifest {
    pub name: String,
    #[serde(default)]
    pub permissions: Permissions,
    /// The department of every agent whose manifest does not name one.
    #[serde(default)]
    pub department: Option<String>,
    pub agents: Vec<DeployAgentRequest>,
    #[serde(default)]
    pub schedules: Vec<CreateScheduleRequest>,
    #[serde(default)]
    pub dry_run: bool,
}

/// Everything that can be checked without the store: names, presets, reporting lines and schedules. Applies the
/// preset and the default department to the agents' manifests.
pub fn prepare(sys: &mut SystemManifest) -> Result<(), String> {
    if sys.name.trim().is_empty()
        || sys.name.chars().count() > 80
        || sys.name.chars().any(char::is_control)
    {
        return Err("name must be 1 to 80 characters of plain text".into());
    }
    if sys.agents.is_empty() || sys.agents.len() > MAX_AGENTS {
        return Err(format!("a system has 1 to {MAX_AGENTS} agents"));
    }
    if sys.schedules.len() > MAX_SCHEDULES {
        return Err(format!("a system has at most {MAX_SCHEDULES} schedules"));
    }
    let mut names = BTreeSet::new();
    for agent in &sys.agents {
        crate::store::validate_name(&agent.name)
            .map_err(|e| format!("agent {:?}: {e}", agent.name))?;
        if !names.insert(agent.name.clone()) {
            return Err(format!("agent {:?} is listed twice", agent.name));
        }
        let bundle = base64::engine::general_purpose::STANDARD
            .decode(agent.bundle_base64.as_bytes())
            .map_err(|_| format!("agent {:?}: bundle_base64 is not valid base64", agent.name))?;
        if bundle.is_empty() || bundle.len() > 16 * 1024 * 1024 {
            return Err(format!(
                "agent {:?}: the bundle must be 1 byte to 16 MiB",
                agent.name
            ));
        }
    }
    if sys.permissions != Permissions::Manual {
        if let Some(a) = sys.agents.iter().find(|a| a.manifest.may_call.is_some()) {
            return Err(format!(
                "agent {:?} sets may_call, which contradicts the {:?} permissions preset; use \"manual\" or remove it",
                a.name, sys.permissions
            ));
        }
    }
    // Reporting lines inside the system: every boss must be deployed with it (for the preset that depends on it),
    // and no line may loop.
    let boss: Vec<(String, String)> = sys
        .agents
        .iter()
        .filter_map(|a| Some((a.name.clone(), a.manifest.reports_to.clone()?)))
        .collect();
    if sys.permissions == Permissions::Hierarchy {
        if let Some((a, b)) = boss.iter().find(|(_, b)| !names.contains(b)) {
            return Err(format!(
                "agent {a:?} reports to {b:?}, which is not in this system"
            ));
        }
    }
    for (start, _) in &boss {
        let mut at = start.as_str();
        for _ in 0..=boss.len() {
            match boss.iter().find(|(a, _)| a == at) {
                Some((_, b)) if b == start => {
                    return Err(format!(
                        "the reporting line of {start:?} loops back to itself"
                    ))
                }
                Some((_, b)) => at = b,
                None => break,
            }
        }
    }
    let all: Vec<String> = names.iter().cloned().collect();
    for i in 0..sys.agents.len() {
        let name = sys.agents[i].name.clone();
        let reports: Vec<String> = sys
            .agents
            .iter()
            .filter(|o| o.manifest.reports_to.as_deref() == Some(name.as_str()))
            .map(|o| o.name.clone())
            .collect();
        let m = &mut sys.agents[i].manifest;
        if m.department.is_none() {
            m.department = sys.department.clone();
        }
        match sys.permissions {
            Permissions::Manual => {}
            Permissions::Isolated => m.may_call = Some(vec![]),
            Permissions::FullMesh => {
                m.may_call = Some(all.iter().filter(|n| **n != name).cloned().collect())
            }
            Permissions::Hierarchy => {
                let mut list = reports;
                if let Some(b) = m.reports_to.clone() {
                    if !list.contains(&b) {
                        list.push(b);
                    }
                }
                list.sort();
                m.may_call = Some(list);
            }
        }
    }
    for s in &sys.schedules {
        if !names.contains(&s.agent) {
            return Err(format!(
                "a schedule names agent {:?}, which is not in this system",
                s.agent
            ));
        }
        crate::schedules::next_cron(&s.cron, chrono::Utc::now())
            .map_err(|e| format!("schedule for {:?}: {e}", s.agent))?;
    }
    Ok(())
}

/// `POST /v1/systems/deploy`.
pub(crate) async fn deploy_system(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let signature = header_str(&headers, "x-merion-manifest-signature");
    state
        .policy_trust
        .verify_deployment(&body, signature)
        .map_err(ApiError::forbidden)?;
    let mut sys: SystemManifest = serde_json::from_slice(&body).map_err(ApiError::bad_request)?;
    prepare(&mut sys).map_err(ApiError::bad_request)?;
    for agent in &mut sys.agents {
        let name = agent.name.clone();
        crate::org::validate_links(&name, &agent.manifest).map_err(ApiError::bad_request)?;
        crate::app::validate_deploy(&state, agent)
            .await
            .map_err(|e| ApiError::bad_request(format!("agent {name}: {}", e.message())))?;
    }
    let plan = json!({
        "name": sys.name,
        "permissions": format!("{:?}", sys.permissions).to_lowercase(),
        "agents": sys.agents.iter().map(|a| json!({
            "name": a.name, "department": a.manifest.department, "role": a.manifest.role,
            "reports_to": a.manifest.reports_to, "may_call": a.manifest.may_call,
        })).collect::<Vec<_>>(),
        "schedules": sys.schedules.iter().map(|s| json!({"agent": s.agent, "cron": s.cron})).collect::<Vec<_>>(),
    });
    if sys.dry_run {
        return Ok((StatusCode::OK, Json(json!({"dry_run": true, "plan": plan}))));
    }

    let mut deployed = Vec::new();
    for agent in sys.agents {
        let record = crate::app::commit_deploy(&state, agent)
            .await
            .map_err(|e| {
                ApiError::bad_request(format!(
                    "stored {} of the agents, then {} failed: {}; deploy the file again to finish",
                    deployed.len(),
                    "the next one",
                    e.message()
                ))
            })?;
        deployed.push(record);
    }
    let existing = state.store.list_schedules().await;
    let mut schedules = Vec::new();
    for s in sys.schedules {
        if let Some(found) = existing
            .iter()
            .find(|e| e.agent == s.agent && e.cron == s.cron && e.input == s.input)
        {
            schedules.push(
                json!({"id": found.id, "agent": found.agent, "cron": found.cron, "created": false}),
            );
            continue;
        }
        let (_, Json(rec)) = crate::schedules::create_schedule(State(state.clone()), Json(s))
            .await
            .map_err(|e| {
                ApiError::bad_request(format!(
                    "the agents are stored; a schedule failed: {}; deploy the file again to finish",
                    e.message()
                ))
            })?;
        schedules
            .push(json!({"id": rec.id, "agent": rec.agent, "cron": rec.cron, "created": true}));
    }
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "system.deployed",
            Some(sys.name.clone()),
            json!({
                "agents": deployed.iter().map(|a| json!({"name": a.name, "version": a.version})).collect::<Vec<_>>(),
                "schedules": schedules.len(),
            }),
        )
        .await;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "name": sys.name,
            "agents": deployed.iter().map(|a| json!({"name": a.name, "version": a.version})).collect::<Vec<_>>(),
            "schedules": schedules,
            "org": crate::org::tree(&deployed),
        })),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn system(v: Value) -> SystemManifest {
        serde_json::from_value(v).unwrap()
    }

    fn agent(name: &str, manifest: Value) -> Value {
        let mut m = json!({"template": "t"});
        m.as_object_mut()
            .unwrap()
            .extend(manifest.as_object().unwrap().clone());
        json!({"name": name, "bundle_base64": "ZXhwb3J0IGRlZmF1bHQgMQ==", "manifest": m})
    }

    fn may_call(sys: &SystemManifest, name: &str) -> Option<Vec<String>> {
        sys.agents
            .iter()
            .find(|a| a.name == name)
            .unwrap()
            .manifest
            .may_call
            .clone()
    }

    #[test]
    fn presets_set_may_call_for_every_agent() {
        let agents = || {
            json!([
                agent("lead", json!({})),
                agent("a", json!({"reports_to": "lead"})),
                agent("b", json!({"reports_to": "lead"})),
            ])
        };
        let mut mesh = system(json!({"name": "s", "permissions": "full-mesh", "agents": agents()}));
        prepare(&mut mesh).unwrap();
        assert_eq!(may_call(&mesh, "a").unwrap(), ["b", "lead"]);
        let mut tree = system(json!({"name": "s", "permissions": "hierarchy", "agents": agents()}));
        prepare(&mut tree).unwrap();
        assert_eq!(may_call(&tree, "lead").unwrap(), ["a", "b"]);
        assert_eq!(may_call(&tree, "a").unwrap(), ["lead"]);
        let mut iso = system(json!({"name": "s", "permissions": "isolated", "agents": agents()}));
        prepare(&mut iso).unwrap();
        assert_eq!(may_call(&iso, "a").unwrap(), Vec::<String>::new());
        let mut manual = system(json!({"name": "s", "agents": agents()}));
        prepare(&mut manual).unwrap();
        assert_eq!(
            may_call(&manual, "a"),
            None,
            "manual leaves a manifest alone"
        );
    }

    #[test]
    fn a_preset_and_an_explicit_may_call_contradict() {
        let mut s = system(json!({"name": "s", "permissions": "full-mesh",
            "agents": [agent("a", json!({"may_call": ["b"]})), agent("b", json!({}))]}));
        assert!(prepare(&mut s).unwrap_err().contains("contradicts"));
        let mut ok = system(json!({"name": "s", "permissions": "manual",
            "agents": [agent("a", json!({"may_call": ["b"]})), agent("b", json!({}))]}));
        prepare(&mut ok).unwrap();
        assert_eq!(may_call(&ok, "a").unwrap(), ["b"]);
    }

    #[test]
    fn the_default_department_fills_only_the_gaps() {
        let mut s = system(json!({"name": "s", "department": "support",
            "agents": [agent("a", json!({})), agent("b", json!({"department": "legal"}))]}));
        prepare(&mut s).unwrap();
        let dept = |n: &str| {
            s.agents
                .iter()
                .find(|a| a.name == n)
                .unwrap()
                .manifest
                .department
                .clone()
        };
        assert_eq!(dept("a").as_deref(), Some("support"));
        assert_eq!(dept("b").as_deref(), Some("legal"));
    }

    #[test]
    fn bad_systems_are_refused_before_anything_is_stored() {
        let bad = |v: Value| prepare(&mut system(v)).unwrap_err();
        assert!(bad(json!({"name": " ", "agents": [agent("a", json!({}))]})).contains("name"));
        assert!(bad(json!({"name": "s", "agents": []})).contains("1 to"));
        assert!(bad(
            json!({"name": "s", "agents": [agent("a", json!({})), agent("a", json!({}))]})
        )
        .contains("twice"));
        assert!(bad(json!({"name": "s", "agents": [agent("a b", json!({}))]})).contains("agent"));
        let mut empty = agent("a", json!({}));
        empty["bundle_base64"] = json!("");
        assert!(bad(json!({"name": "s", "agents": [empty]})).contains("bundle"));
        assert!(bad(json!({"name": "s", "permissions": "hierarchy",
            "agents": [agent("a", json!({"reports_to": "ghost"}))]}))
        .contains("not in this system"));
        assert!(bad(json!({"name": "s",
            "agents": [agent("a", json!({"reports_to": "b"})), agent("b", json!({"reports_to": "a"}))]}))
            .contains("loops"));
        assert!(bad(json!({"name": "s", "agents": [agent("a", json!({}))],
            "schedules": [{"agent": "ghost", "cron": "0 9 * * *"}]}))
        .contains("not in this system"));
        assert!(bad(json!({"name": "s", "agents": [agent("a", json!({}))],
            "schedules": [{"agent": "a", "cron": "not cron"}]}))
        .contains("schedule"));
        let many: Vec<Value> = (0..33)
            .map(|i| agent(&format!("a{i}"), json!({})))
            .collect();
        assert!(bad(json!({"name": "s", "agents": many})).contains("1 to"));
    }

    async fn post(state: &Arc<AppState>, v: Value) -> ApiResult<(StatusCode, Json<Value>)> {
        deploy_system(
            State(state.clone()),
            HeaderMap::new(),
            Bytes::from(v.to_string()),
        )
        .await
    }

    #[tokio::test]
    async fn a_system_deploys_all_or_nothing_and_a_second_deploy_adds_nothing() {
        let state = crate::goals::tests::test_state().await;
        let file = |extra: Value| {
            let mut v = json!({"name": "support", "permissions": "hierarchy", "department": "support",
                "agents": [agent("lead", json!({"role": "lead"})), agent("worker", json!({"reports_to": "lead"}))],
                "schedules": [{"agent": "lead", "cron": "0 9 * * *", "input": {"task": "digest"}}]});
            v.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            v
        };
        // A manifest the single-agent deploy would refuse (no template) stops the whole system.
        let mut broken = file(json!({}));
        broken["agents"][1]["manifest"]["template"] = json!("");
        let err = post(&state, broken).await.unwrap_err();
        assert_eq!(err.status(), StatusCode::BAD_REQUEST);
        assert!(
            err.message().starts_with("agent worker:"),
            "{}",
            err.message()
        );
        assert!(
            state.store.list_agents().await.is_empty(),
            "nothing was stored"
        );
        assert!(state.store.list_schedules().await.is_empty());

        let (status, Json(dry)) = post(&state, file(json!({"dry_run": true}))).await.unwrap();
        assert_eq!(status, StatusCode::OK);
        assert_eq!(dry["plan"]["agents"][0]["may_call"], json!(["worker"]));
        assert!(
            state.store.list_agents().await.is_empty(),
            "a dry run stores nothing"
        );

        let (status, Json(done)) = post(&state, file(json!({}))).await.unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(done["agents"].as_array().unwrap().len(), 2);
        assert_eq!(done["schedules"][0]["created"], true);
        assert_eq!(done["org"]["departments"][0]["name"], "support");
        let lead = state.store.get_agent("lead").await.unwrap();
        assert_eq!(
            lead.manifest.may_call.as_deref(),
            Some(&["worker".to_string()][..])
        );
        assert_eq!(state.store.list_schedules().await.len(), 1);

        let (_, Json(again)) = post(&state, file(json!({}))).await.unwrap();
        assert_eq!(
            again["schedules"][0]["created"], false,
            "the same schedule is reused"
        );
        assert_eq!(
            again["agents"], done["agents"],
            "the same file stores the same versions"
        );
        assert_eq!(state.store.list_schedules().await.len(), 1);
    }
}

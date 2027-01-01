// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Gated skills: a new version of a skill that live agents use does not become the current one until those agents'
//! golden sets (see `release`) have passed with it.
//!
//! - Publishing a version that differs from the current one looks for live agents that pin the skill and have a golden
//!   set. With none, it is current at once. Otherwise the version is stored but not current, and the answer is 202.
//! - For each such agent a candidate agent version is stored (the live bundle and manifest with that one pin moved),
//!   never made live, and its golden sets run against it and against the live version. Only if every set of every
//!   agent stays within its gate does the skill version become current. Agents keep their pins either way.
//! - Otherwise it is held: a deploy that pins it is refused, and so is making an agent version that pins it live.
//! - An admin can make any stored version current (`POST /v1/skills/{name}/versions/{version}/promote`).
//! - A version that was live before (no gate record, or one that passed) is current again at once when republished, so
//!   rolling a bad skill back never waits for an eval.
//! - A newer publish supersedes a version still being scored; a restart holds it.

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    evals::EvalSet,
    model::{AgentRecord, DeployAgentRequest},
    release::{judge_set, ReleaseState as GateState, Verdict},
    skills::{split_ref, PublishSkillRequest, SkillRecord},
    store::atomic_write,
    AppState,
};
use anyhow::Result;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use base64::Engine;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};
use tokio::{fs, sync::Mutex};
use uuid::Uuid;

/// How one agent that uses the skill did with the new version.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentScore {
    pub agent: String,
    /// The version live when scoring started.
    pub baseline_version: String,
    /// The stored, never promoted, version that carries the new skill.
    pub candidate_version: String,
    #[serde(default)]
    pub evals: Vec<Verdict>,
}

/// The latest gate of one skill version.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillGate {
    pub id: Uuid,
    pub skill: String,
    pub version: String,
    /// The skill version that was current when this one was published.
    pub baseline_version: Option<String>,
    pub state: GateState,
    pub started_at: DateTime<Utc>,
    #[serde(default)]
    pub finished_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub agents: Vec<AgentScore>,
}

impl SkillGate {
    fn close(&mut self, state: GateState, reason: Option<String>) {
        self.state = state;
        self.reason = reason;
        self.finished_at = Some(Utc::now());
    }
}

/// One record per skill version a golden set looked at. Never trimmed: a dropped record would let a held version back.
pub struct SkillGateStore {
    path: PathBuf,
    items: Mutex<Vec<SkillGate>>,
}

impl SkillGateStore {
    pub async fn open(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        let mut items: Vec<SkillGate> = match fs::read(&path).await {
            Ok(raw) => serde_json::from_slice(&raw)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        for g in items
            .iter_mut()
            .filter(|g| g.state == GateState::Evaluating)
        {
            g.close(
                GateState::Held,
                Some("interrupted by a restart; publish it again to score it".into()),
            );
        }
        Ok(Self {
            path,
            items: Mutex::new(items),
        })
    }

    async fn save(&self, items: &[SkillGate]) -> Result<()> {
        atomic_write(&self.path, &serde_json::to_vec(items)?).await
    }

    pub async fn is_empty(&self) -> bool {
        self.items.lock().await.is_empty()
    }

    /// A skill's gates, newest first.
    pub async fn of(&self, skill: &str) -> Vec<SkillGate> {
        let items = self.items.lock().await;
        items
            .iter()
            .rev()
            .filter(|g| g.skill == skill)
            .cloned()
            .collect()
    }

    /// Why these `name@version` pins may not be deployed or made live, if one of them has not passed its gate.
    pub async fn blocking(&self, pins: &[String]) -> Option<String> {
        let items = self.items.lock().await;
        pins.iter().find_map(|pin| {
            let (name, version) = split_ref(pin);
            let gate = items
                .iter()
                .find(|g| g.skill == name && Some(g.version.as_str()) == version)?;
            let why = match gate.state {
                GateState::Released => return None,
                GateState::Evaluating => "is still being scored against golden sets".to_string(),
                GateState::Held => format!(
                    "did not pass its golden sets: {}",
                    gate.reason.as_deref().unwrap_or("no reason recorded")
                ),
                GateState::Superseded => "was never fully scored".to_string(),
            };
            Some(format!("skill {pin} {why}"))
        })
    }

    pub async fn forget(&self, skill: &str) {
        let mut items = self.items.lock().await;
        items.retain(|g| g.skill != skill);
        if let Err(error) = self.save(&items).await {
            tracing::error!(%error, "skill gate state was not saved");
        }
    }
}

fn supersede(items: &mut [SkillGate], skill: &str) {
    for g in items
        .iter_mut()
        .filter(|g| g.skill == skill && g.state == GateState::Evaluating)
    {
        g.close(GateState::Superseded, None);
    }
}

/// A live agent that uses the skill, with the golden sets that judge it.
struct Dependent {
    live: AgentRecord,
    sets: Vec<EvalSet>,
}

async fn dependents(state: &AppState, skill: &str, version: &str) -> Vec<Dependent> {
    let mut golden = state.store.list_evals().await;
    golden.retain(|s| s.gate.is_some());
    let mut out = Vec::new();
    for live in state.store.list_agents().await {
        if crate::ephemeral::is_ephemeral(&live.name) {
            continue;
        }
        let uses_another = live.manifest.skills.iter().any(|pin| {
            let (name, pinned) = split_ref(pin);
            name == skill && pinned != Some(version)
        });
        let sets: Vec<_> = golden
            .iter()
            .filter(|s| s.agent == live.name)
            .cloned()
            .collect();
        if uses_another && !sets.is_empty() {
            out.push(Dependent { live, sets });
        }
    }
    out
}

/// Store the version; make it current now, or once the golden sets of the agents that use the skill pass it.
pub(crate) async fn publish(
    state: &Arc<AppState>,
    req: PublishSkillRequest,
) -> ApiResult<(SkillRecord, Option<SkillGate>)> {
    let skills = &state.store.skills;
    let gates = &state.store.skill_gates;
    let (_, version) = skills.prepare(&req).map_err(ApiError::bad_request)?;
    let name = req.name.clone();
    // Held across the decision and the write, so two publishes cannot both decide on the same current version.
    let mut items = gates.items.lock().await;
    let current = skills.current_version(&name).await;
    let known = items
        .iter()
        .position(|g| g.skill == name && g.version == version);
    let was_live = match known {
        Some(i) => items[i].state == GateState::Released,
        None => !name.contains("..") && skills.get(&name, Some(&version)).await.is_ok(),
    };
    let waiting = if was_live || current.is_none() || current.as_deref() == Some(version.as_str()) {
        Vec::new()
    } else {
        dependents(state, &name, &version).await
    };
    if waiting.is_empty() {
        let record = skills.publish(req).await.map_err(ApiError::bad_request)?;
        supersede(&mut items, &name);
        if let Some(g) = items
            .iter_mut()
            .find(|g| g.skill == name && g.version == version && g.state != GateState::Released)
        {
            g.close(
                GateState::Released,
                Some("published with no golden set to pass".into()),
            );
        }
        gates.save(&items).await.map_err(ApiError::internal)?;
        return Ok((record, None));
    }
    if let Some(i) = known.filter(|i| items[*i].state == GateState::Evaluating) {
        let gate = items[i].clone();
        let record = skills
            .publish_held(req)
            .await
            .map_err(ApiError::bad_request)?;
        return Ok((record, Some(gate)));
    }
    let gate = SkillGate {
        id: Uuid::new_v4(),
        skill: name.clone(),
        version: version.clone(),
        baseline_version: current,
        state: GateState::Evaluating,
        started_at: Utc::now(),
        finished_at: None,
        reason: None,
        agents: vec![],
    };
    // Signature and content are checked before the record is made, so a refused publish leaves nothing behind.
    skills
        .check_signature(&req)
        .map_err(|e| ApiError::bad_request(format!("skill '{name}' is refused: {e}")))?;
    // The record goes first: a stored version with no record counts as one that was live.
    supersede(&mut items, &name);
    items.retain(|g| g.skill != name || g.version != version);
    items.push(gate.clone());
    gates.save(&items).await.map_err(ApiError::internal)?;
    let record = skills
        .publish_held(req)
        .await
        .map_err(ApiError::bad_request)?;
    drop(items);
    journal(state, "skill.gate_evaluating", &gate).await;
    tokio::spawn(evaluate(state.clone(), gate.clone(), waiting));
    Ok((record, Some(gate)))
}

/// Store the agent version this agent would be with the new skill, without making it live.
async fn candidate(
    state: &AppState,
    live: &AgentRecord,
    skill: &str,
    version: &str,
) -> Result<AgentRecord> {
    let bundle = state.store.agent_bundle(&live.name, &live.version).await?;
    let mut manifest = live.manifest.clone();
    for pin in &mut manifest.skills {
        if split_ref(pin).0 == skill {
            *pin = format!("{skill}@{version}");
        }
    }
    state
        .store
        .stage_agent(DeployAgentRequest {
            name: live.name.clone(),
            bundle_base64: base64::engine::general_purpose::STANDARD.encode(bundle),
            manifest,
        })
        .await
}

async fn evaluate(state: Arc<AppState>, gate: SkillGate, waiting: Vec<Dependent>) {
    let mut scores = Vec::new();
    let mut reasons = Vec::new();
    for d in &waiting {
        let agent = &d.live.name;
        let new = match candidate(&state, &d.live, &gate.skill, &gate.version).await {
            Ok(new) => new,
            Err(error) => {
                reasons.push(format!("{agent}: could not be scored: {error:#}"));
                continue;
            }
        };
        let mut score = AgentScore {
            agent: agent.clone(),
            baseline_version: d.live.version.clone(),
            candidate_version: new.version.clone(),
            evals: vec![],
        };
        for set in &d.sets {
            let Some(bar) = set.gate else { continue };
            match judge_set(&state, set, &bar, &d.live, &new).await {
                Ok(v) => {
                    if let Some(why) = &v.reason {
                        reasons.push(format!("{agent}, {}: {why}", set.name));
                    }
                    score.evals.push(v);
                }
                Err(error) => reasons.push(format!(
                    "{agent}, {}: could not be scored: {error:#}",
                    set.name
                )),
            }
        }
        scores.push(score);
    }
    finish(&state, gate.id, scores, reasons).await;
}

async fn finish(state: &Arc<AppState>, id: Uuid, scores: Vec<AgentScore>, reasons: Vec<String>) {
    let done = {
        // Held across the change of current version, so a person's choice cannot land in between and be overwritten.
        let gates = &state.store.skill_gates;
        let mut items = gates.items.lock().await;
        let Some(g) = items
            .iter_mut()
            .find(|g| g.id == id && g.state == GateState::Evaluating)
        else {
            return;
        };
        let mut moved = Vec::new();
        for s in &scores {
            let live = state.store.get_agent(&s.agent).await.map(|a| a.version);
            if live.as_deref() != Some(s.baseline_version.as_str()) {
                moved.push(format!(
                    "{}: its live version changed while it was being scored; publish again",
                    s.agent
                ));
            }
        }
        g.agents = scores;
        if !reasons.is_empty() || !moved.is_empty() {
            let all: Vec<_> = reasons.into_iter().chain(moved).collect();
            g.close(GateState::Held, Some(all.join("; ")));
        } else if state.store.skills.current_version(&g.skill).await != g.baseline_version {
            g.close(
                GateState::Superseded,
                Some("the current version changed".into()),
            );
        } else {
            match state.store.skills.set_current(&g.skill, &g.version).await {
                Ok(()) => g.close(GateState::Released, None),
                Err(error) => g.close(
                    GateState::Held,
                    Some(format!(
                        "it passed but could not be made current: {error:#}"
                    )),
                ),
            }
        }
        let done = g.clone();
        if let Err(error) = gates.save(&items).await {
            tracing::error!(%error, "skill gate state was not saved");
        }
        done
    };
    match done.state {
        GateState::Released => journal(state, "skill.released", &done).await,
        GateState::Held => {
            journal(state, "skill.held", &done).await;
            let text = format!(
                "Version {} of skill {} was held back: {}. The current version stays.",
                done.version,
                done.skill,
                done.reason.as_deref().unwrap_or_default()
            );
            if let Some(chat) = crate::chatops::notice_text(state, text) {
                tokio::spawn(chat);
            }
        }
        _ => {}
    }
}

async fn journal(state: &AppState, action: &str, g: &SkillGate) {
    let detail = json!({
        "version": g.version, "baseline": g.baseline_version, "reason": g.reason, "agents": g.agents,
    });
    if let Err(error) = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            action,
            Some(g.skill.clone()),
            detail,
        )
        .await
    {
        tracing::error!(%error, "failed to write audit entry");
    }
}

/// `POST /v1/skills`: 201 when the version is current, 202 with `gate` while golden sets are scoring it.
pub(crate) async fn publish_skill(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PublishSkillRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let (record, gate) = publish(&state, req).await?;
    let mut body = serde_json::to_value(record).map_err(ApiError::internal)?;
    let status = match gate {
        Some(gate) => {
            body["gate"] = json!(gate);
            StatusCode::ACCEPTED
        }
        None => StatusCode::CREATED,
    };
    Ok((status, Json(body)))
}

/// `GET /v1/skills/{name}/gate`: the current version and every gated one, newest first.
pub(crate) async fn get_gates(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    if name.contains("..") {
        return Err(ApiError::bad_request("invalid skill name"));
    }
    state
        .store
        .skills
        .get(&name, None)
        .await
        .map_err(|e| ApiError::not_found(e.to_string()))?;
    Ok(Json(json!({
        "current": state.store.skills.current_version(&name).await,
        "items": state.store.skill_gates.of(&name).await,
    })))
}

/// `POST /v1/skills/{name}/versions/{version}/promote`: an admin makes a stored version current, whatever its gate
/// said. Signature verification still applies.
pub(crate) async fn promote_skill(
    State(state): State<Arc<AppState>>,
    Path((name, version)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    if name.contains("..") || version.contains("..") {
        return Err(ApiError::bad_request("invalid skill name or version"));
    }
    let gates = &state.store.skill_gates;
    let mut items = gates.items.lock().await;
    state
        .store
        .skills
        .get(&name, Some(&version))
        .await
        .map_err(|e| ApiError::not_found(e.to_string()))?;
    state
        .store
        .skills
        .load_trusted(&name, Some(&version))
        .await
        .map_err(ApiError::bad_request)?;
    let previous = state.store.skills.current_version(&name).await;
    state
        .store
        .skills
        .set_current(&name, &version)
        .await
        .map_err(ApiError::internal)?;
    supersede(&mut items, &name);
    if let Some(g) = items
        .iter_mut()
        .find(|g| g.skill == name && g.version == version && g.state != GateState::Released)
    {
        g.close(GateState::Released, Some("made current by an admin".into()));
    }
    gates.save(&items).await.map_err(ApiError::internal)?;
    drop(items);
    if let Err(error) = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "skill.promoted",
            Some(name.clone()),
            json!({"version": version, "previous": previous}),
        )
        .await
    {
        tracing::error!(%error, "failed to write audit entry");
    }
    Ok(Json(json!({"name": name, "current": version})))
}

#[cfg(test)]
#[path = "skill_gate_tests.rs"]
mod tests;

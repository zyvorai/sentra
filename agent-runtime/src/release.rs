// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Gated releases: a deploy of an agent with a golden set does not go live until it has been scored.
//!
//! - A golden set is an eval with a `gate` (see [`EvalGate`]). Deploying a new version of its agent stores the version but
//!   leaves the live one serving. Answers 202 instead of 201.
//! - Each golden set then runs against the candidate, and against the live version unless it already has a complete run
//!   of that set. The candidate goes live only if, on every set, its pass rate and mean cost per case stay within the gate
//!   and every case could be run. Otherwise it is held: journaled, announced, and refused by promote and canary unless an
//!   admin overrides.
//! - A newer deploy, or a person promoting a version, supersedes a candidate still being scored.
//! - A candidate left unscored by a restart is held; deploy it again to score it.
//! - An agent's first deploy has nothing to be compared with and goes live at once.

use crate::{
    app::{self, ApiError, ApiResult},
    audit::AuditPhase,
    evals::{self, EvalGate, EvalRun, EvalSet, RunStatus},
    model::{AgentRecord, DeployAgentRequest},
    store::atomic_write,
    AppState,
};
use anyhow::Result;
use axum::{
    extract::{Path, State},
    Json,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::{fs, sync::Mutex};
use uuid::Uuid;

/// Records kept, oldest dropped first.
const KEEP: usize = 500;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ReleaseState {
    Evaluating,
    Released,
    Held,
    Superseded,
}

/// How one version did on one golden set.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Score {
    pub passed: usize,
    pub total: usize,
    /// Cases that did not run or timed out. They count as not passed.
    pub errors: usize,
    /// Pass rate, 0 to 100.
    pub quality: f64,
    /// Mean cost of a case in USD.
    pub cost: f64,
}

pub fn score(run: &EvalRun) -> Score {
    let total = run.total.max(1) as f64;
    Score {
        passed: run.passed(),
        total: run.total,
        errors: run.results.iter().filter(|r| r.error.is_some()).count(),
        quality: run.passed() as f64 * 100.0 / total,
        cost: run.results.iter().map(|r| r.cost).sum::<f64>() / total,
    }
}

/// Why the candidate must not replace the baseline, if it must not.
pub fn regression(gate: &EvalGate, baseline: &Score, candidate: &Score) -> Option<String> {
    if candidate.total == 0 || candidate.errors > 0 {
        return Some(format!(
            "{} of {} cases could not run, so it cannot be verified",
            candidate.errors, candidate.total
        ));
    }
    if baseline.quality - candidate.quality > gate.max_drop {
        return Some(format!(
            "pass rate drops from {:.0}% to {:.0}% (limit {:.0} points)",
            baseline.quality, candidate.quality, gate.max_drop
        ));
    }
    let limit = gate.max_cost_increase?;
    // A baseline that reports no cost gives nothing to take a percentage of.
    if baseline.cost <= 0.0 {
        return None;
    }
    let rise = (candidate.cost - baseline.cost) * 100.0 / baseline.cost;
    (rise > limit).then(|| {
        format!(
            "mean cost per case rises {rise:.0}%, from ${:.4} to ${:.4} (limit {limit:.0}%)",
            baseline.cost, candidate.cost
        )
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Verdict {
    pub eval_id: Uuid,
    pub eval: String,
    pub baseline_run: Uuid,
    pub candidate_run: Uuid,
    pub baseline: Score,
    pub candidate: Score,
    /// Set when this set holds the version back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Release {
    pub id: Uuid,
    pub agent: String,
    pub version: String,
    /// The version that was live when this one was deployed.
    pub baseline_version: String,
    pub state: ReleaseState,
    pub started_at: DateTime<Utc>,
    #[serde(default)]
    pub finished_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub evals: Vec<Verdict>,
}

impl Release {
    fn close(&mut self, state: ReleaseState, reason: Option<String>) {
        self.state = state;
        self.reason = reason;
        self.finished_at = Some(Utc::now());
    }
}

/// One record per deployed version that a golden set looked at.
pub struct ReleaseStore {
    path: PathBuf,
    items: Mutex<Vec<Release>>,
}

impl ReleaseStore {
    pub async fn open(root: impl Into<PathBuf>) -> Result<Self> {
        let root = root.into();
        fs::create_dir_all(&root).await?;
        let path = root.join("releases.json");
        let mut items: Vec<Release> = match fs::read(&path).await {
            Ok(raw) => serde_json::from_slice(&raw)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        for r in items
            .iter_mut()
            .filter(|r| r.state == ReleaseState::Evaluating)
        {
            r.close(
                ReleaseState::Held,
                Some("interrupted by a restart; deploy it again to score it".into()),
            );
        }
        Ok(Self {
            path,
            items: Mutex::new(items),
        })
    }

    async fn save(&self, items: &[Release]) -> Result<()> {
        atomic_write(&self.path, &serde_json::to_vec(items)?).await
    }

    pub async fn get(&self, agent: &str, version: &str) -> Option<Release> {
        self.items
            .lock()
            .await
            .iter()
            .find(|r| r.agent == agent && r.version == version)
            .cloned()
    }

    /// The agent's most recently started release.
    pub async fn latest(&self, agent: &str) -> Option<Release> {
        self.items
            .lock()
            .await
            .iter()
            .rev()
            .find(|r| r.agent == agent)
            .cloned()
    }

    async fn begin(&self, release: Release) -> Result<()> {
        let mut items = self.items.lock().await;
        supersede_in(&mut items, &release.agent);
        items.retain(|r| r.agent != release.agent || r.version != release.version);
        items.push(release);
        let drop = items.len().saturating_sub(KEEP);
        items.drain(..drop);
        self.save(&items).await
    }

    /// Someone chose what is live (a promote, or a deploy no golden set covers): nothing still being scored may replace
    /// it, and the chosen version is no longer held.
    pub async fn choose(&self, agent: &str, version: &str) {
        let mut items = self.items.lock().await;
        supersede_in(&mut items, agent);
        if let Some(r) = items
            .iter_mut()
            .find(|r| r.agent == agent && r.version == version && r.state != ReleaseState::Released)
        {
            r.close(ReleaseState::Released, Some("made live by an admin".into()));
        }
        if let Err(error) = self.save(&items).await {
            tracing::error!(%error, "release state was not saved");
        }
    }
}

fn supersede_in(items: &mut [Release], agent: &str) {
    for r in items
        .iter_mut()
        .filter(|r| r.agent == agent && r.state == ReleaseState::Evaluating)
    {
        r.close(ReleaseState::Superseded, None);
    }
}

/// Refuse (409) to make live, or canary, a version a golden set has not passed.
pub(crate) async fn check_promotable(
    state: &AppState,
    agent: &str,
    version: &str,
) -> ApiResult<()> {
    let Some(r) = state.store.releases.get(agent, version).await else {
        return Ok(());
    };
    match r.state {
        ReleaseState::Released => Ok(()),
        ReleaseState::Evaluating => Err(ApiError::conflict(format!(
            "version {version} is still being scored against the golden set"
        ))),
        ReleaseState::Held | ReleaseState::Superseded => Err(ApiError::conflict(format!(
            "version {version} did not pass the golden set: {}",
            r.reason.as_deref().unwrap_or("it was never fully scored")
        ))),
    }
}

/// Store the version; make it live now, or once the agent's golden sets pass it.
pub(crate) async fn deploy(
    state: &Arc<AppState>,
    req: DeployAgentRequest,
) -> ApiResult<AgentRecord> {
    let live = state.store.get_agent(&req.name).await;
    let mut sets = state.store.list_evals().await;
    sets.retain(|s| s.agent == req.name && s.gate.is_some());
    let record = state
        .store
        .stage_agent(req)
        .await
        .map_err(ApiError::bad_request)?;
    match live {
        Some(live) if !sets.is_empty() && live.version != record.version => {
            let release = Release {
                id: Uuid::new_v4(),
                agent: record.name.clone(),
                version: record.version.clone(),
                baseline_version: live.version.clone(),
                state: ReleaseState::Evaluating,
                started_at: Utc::now(),
                finished_at: None,
                reason: None,
                evals: vec![],
            };
            state
                .store
                .releases
                .begin(release.clone())
                .await
                .map_err(ApiError::internal)?;
            journal(state, "release_evaluating", &release).await;
            tokio::spawn(evaluate(state.clone(), release, sets, live, record.clone()));
        }
        _ => {
            state
                .store
                .releases
                .choose(&record.name, &record.version)
                .await;
            state
                .store
                .promote_agent(&record.name, &record.version)
                .await
                .map_err(ApiError::internal)?;
            app::reconcile_pool_of(state, &record);
        }
    }
    Ok(record)
}

/// The newest run of the set against this version in which every case ran.
fn usable_baseline(runs: &[EvalRun], set: &EvalSet, version: &str) -> Option<EvalRun> {
    runs.iter()
        .filter(|r| {
            r.eval_id == set.id
                && r.agent_version == version
                && r.status == RunStatus::Done
                && r.results.len() == set.cases.len()
                && r.results.iter().all(|c| c.error.is_none())
        })
        .max_by_key(|r| r.started_at)
        .cloned()
}

async fn judge_set(
    state: &Arc<AppState>,
    set: &EvalSet,
    gate: &EvalGate,
    live: &AgentRecord,
    candidate: &AgentRecord,
) -> Result<Verdict> {
    let runs = state.store.list_eval_runs(Some(set.id)).await;
    let baseline = match usable_baseline(&runs, set, &live.version) {
        Some(run) => run,
        None => evals::run_version(state, set, live).await?,
    };
    let run = evals::run_version(state, set, candidate).await?;
    let (old, new) = (score(&baseline), score(&run));
    Ok(Verdict {
        eval_id: set.id,
        eval: set.name.clone(),
        baseline_run: baseline.id,
        candidate_run: run.id,
        baseline: old,
        candidate: new,
        reason: regression(gate, &old, &new),
    })
}

async fn evaluate(
    state: Arc<AppState>,
    release: Release,
    sets: Vec<EvalSet>,
    live: AgentRecord,
    candidate: AgentRecord,
) {
    let mut verdicts = Vec::new();
    let mut reasons = Vec::new();
    for set in &sets {
        let Some(gate) = set.gate else { continue };
        match judge_set(&state, set, &gate, &live, &candidate).await {
            Ok(v) => {
                if let Some(why) = &v.reason {
                    reasons.push(format!("{}: {why}", set.name));
                }
                verdicts.push(v);
            }
            Err(error) => reasons.push(format!("{}: could not be scored: {error:#}", set.name)),
        }
    }
    finish(&state, release.id, verdicts, reasons).await;
}

async fn finish(state: &Arc<AppState>, id: Uuid, verdicts: Vec<Verdict>, reasons: Vec<String>) {
    let (done, record) = {
        // Held across the promote, so a person's choice cannot land in between and be overwritten.
        let mut items = state.store.releases.items.lock().await;
        let Some(r) = items
            .iter_mut()
            .find(|r| r.id == id && r.state == ReleaseState::Evaluating)
        else {
            return;
        };
        r.evals = verdicts;
        let mut record = None;
        let live = state.store.get_agent(&r.agent).await;
        if !reasons.is_empty() {
            r.close(ReleaseState::Held, Some(reasons.join("; ")));
        } else if live.is_none_or(|l| l.version != r.baseline_version) {
            r.close(
                ReleaseState::Superseded,
                Some("the live version changed".into()),
            );
        } else {
            match state.store.promote_agent(&r.agent, &r.version).await {
                Ok(promoted) => {
                    record = Some(promoted);
                    r.close(ReleaseState::Released, None);
                }
                Err(error) => r.close(
                    ReleaseState::Held,
                    Some(format!("it passed but could not be made live: {error:#}")),
                ),
            }
        }
        let done = r.clone();
        if let Err(error) = state.store.releases.save(&items).await {
            tracing::error!(%error, "release state was not saved");
        }
        (done, record)
    };
    if let Some(record) = record {
        app::reconcile_pool_of(state, &record);
    }
    match done.state {
        ReleaseState::Released => journal(state, "released", &done).await,
        ReleaseState::Held => {
            journal(state, "release_held", &done).await;
            announce(state, &done);
        }
        _ => {}
    }
}

async fn journal(state: &AppState, op: &str, r: &Release) {
    let detail = json!({
        "agent": r.agent, "version": r.version, "baseline": r.baseline_version,
        "reason": r.reason, "evals": r.evals,
    });
    if let Err(error) = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            format!("agent.{op}"),
            Some(r.agent.clone()),
            detail,
        )
        .await
    {
        tracing::error!(%error, "failed to write audit entry");
    }
}

fn announce(state: &AppState, r: &Release) {
    let reason = r.reason.clone().unwrap_or_default();
    let text = format!(
        "Version {} of {} was held back: {reason}. The live version keeps serving.",
        r.version.chars().take(8).collect::<String>(),
        r.agent
    );
    let chat = crate::chatops::notice_text(state, text.clone());
    let webhook = state.config.approval_webhook.clone();
    let http = state.egress_http.clone();
    let body = serde_json::to_vec(&json!({
        "event": "agent.release",
        "channel": "out_of_band",
        "state": "held",
        "agent": r.agent, "version": r.version,
        "reason": reason, "note": text,
    }))
    .unwrap_or_default();
    tokio::spawn(async move {
        if let Some(chat) = chat {
            chat.await;
        }
        if let Some(webhook) = webhook {
            if let Err(error) = crate::notify::deliver_event(
                &http,
                &webhook,
                "agent.release",
                &body,
                &[Duration::from_secs(1), Duration::from_secs(4)],
            )
            .await
            {
                tracing::warn!(%error, "held-release alert failed");
            }
        }
    });
}

/// `GET /v1/agents/{name}/release`: the latest gated release and its scores.
pub(crate) async fn get_release(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let release = state
        .store
        .releases
        .latest(&name)
        .await
        .ok_or_else(|| ApiError::not_found("no gated release for this agent"))?;
    let live = state.store.get_agent(&name).await.map(|a| a.version);
    let mut body = serde_json::to_value(release).map_err(ApiError::internal)?;
    body["live_version"] = json!(live);
    Ok(Json(body))
}

#[cfg(test)]
#[path = "release_tests.rs"]
mod tests;

// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Canary rollout: send a share of new sessions to a candidate version while the live version keeps serving the rest.
//!
//! - An admin starts a canary on one agent: a version other than the live one, and a percentage from 1 to 50. The same eval
//!   gate as a promote applies unless the admin skips it (and that is journaled).
//! - Each new session of that agent picks the candidate at random with that probability; every other session runs the live
//!   version. A session keeps its version for its whole life. Canary sessions start cold: the warm pool is only for the live version.
//! - A session that names an `expected_digest`, a pinned version or a shadow run never takes part.
//! - The canary ends itself when the candidate is made live (`promoted`), or **aborts** when, counting only sessions started
//!   since it began, at least 3 candidate runs failed, or the candidate's thumbs-down rate is at least 20 points above the live
//!   version's over at least 10 rated runs. An abort is journaled and announced to the approval webhook and chat. Nothing is
//!   rolled back, because nothing was ever promoted: the live version just serves everyone again.

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    feedback::{FeedbackRecord, Rating},
    model::{AgentRecord, SessionRecord, SessionStatus},
    store::atomic_write,
    AppState,
};
use anyhow::Result;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::{fs, sync::Mutex};
use uuid::Uuid;

pub const MAX_PERCENT: u8 = 50;
pub const ABORT_AFTER_FAILED: usize = 3;
pub const MIN_RATED_RUNS: usize = 10;
pub const ABORT_POINTS: i64 = 20;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum State_ {
    Active,
    Aborted,
    Promoted,
    Ended,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Canary {
    pub agent: String,
    pub version: String,
    pub percent: u8,
    pub state: State_,
    pub started_at: DateTime<Utc>,
    #[serde(default)]
    pub ended_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub reason: Option<String>,
    /// True when the admin started it without the eval gate.
    #[serde(default)]
    pub eval_gate_skipped: bool,
}

/// One canary record per agent: the active one, or the last one that ended.
pub struct CanaryStore {
    path: PathBuf,
    items: Mutex<Vec<Canary>>,
}

impl CanaryStore {
    pub async fn open(root: impl Into<PathBuf>) -> Result<Self> {
        let root = root.into();
        fs::create_dir_all(&root).await?;
        let path = root.join("canaries.json");
        let items = match fs::read(&path).await {
            Ok(raw) => serde_json::from_slice(&raw)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        Ok(Self {
            path,
            items: Mutex::new(items),
        })
    }

    async fn save(&self, items: &[Canary]) -> Result<()> {
        atomic_write(&self.path, &serde_json::to_vec(items)?).await
    }

    pub async fn get(&self, agent: &str) -> Option<Canary> {
        self.items
            .lock()
            .await
            .iter()
            .find(|c| c.agent == agent)
            .cloned()
    }

    pub async fn active(&self) -> Vec<Canary> {
        self.items
            .lock()
            .await
            .iter()
            .filter(|c| c.state == State_::Active)
            .cloned()
            .collect()
    }

    /// Begin a canary. An agent has at most one active canary.
    pub async fn start(&self, canary: Canary) -> Result<(), String> {
        let mut items = self.items.lock().await;
        if items
            .iter()
            .any(|c| c.agent == canary.agent && c.state == State_::Active)
        {
            return Err("this agent already has an active canary; end it first".into());
        }
        items.retain(|c| c.agent != canary.agent);
        items.push(canary);
        self.save(&items).await.map_err(|e| e.to_string())
    }

    /// End the agent's active canary with `state`. `None` when there is no active one.
    pub async fn finish(
        &self,
        agent: &str,
        state: State_,
        reason: Option<String>,
        now: DateTime<Utc>,
    ) -> Option<Canary> {
        let mut items = self.items.lock().await;
        let c = items
            .iter_mut()
            .find(|c| c.agent == agent && c.state == State_::Active)?;
        c.state = state;
        c.ended_at = Some(now);
        c.reason = reason;
        let out = c.clone();
        if let Err(error) = self.save(&items).await {
            tracing::error!(%error, "canary state was not saved");
        }
        Some(out)
    }
}

/// Does a draw `r` land in the canary's share?
pub fn rolls_in(percent: u8, r: u64) -> bool {
    r % 100 < u64::from(percent)
}

/// For a new session of `live`'s agent: the canary candidate's record when this session is picked for it.
pub async fn pick(state: &AppState, live: &AgentRecord) -> Option<AgentRecord> {
    let canary = state
        .store
        .canaries
        .get(&live.name)
        .await
        .filter(|c| c.state == State_::Active && c.version != live.version)?;
    if !rolls_in(canary.percent, Uuid::new_v4().as_u128() as u64) {
        return None;
    }
    state
        .store
        .get_agent_version(&live.name, &canary.version)
        .await
        .ok()
}

#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq)]
pub struct Stats {
    pub runs: usize,
    pub failed: usize,
    pub rated: usize,
    pub down: usize,
}

impl Stats {
    /// Thumbs-down share of the rated runs, in whole percent (0 when nothing is rated).
    pub fn down_percent(&self) -> i64 {
        (self.down * 100).checked_div(self.rated).unwrap_or(0) as i64
    }
}

/// What the runs of one version of one agent look like since `since` (shadow runs are not counted).
pub fn stats(
    sessions: &[SessionRecord],
    feedback: &[FeedbackRecord],
    agent: &str,
    version: &str,
    since: DateTime<Utc>,
) -> Stats {
    let mine: Vec<&SessionRecord> = sessions
        .iter()
        .filter(|s| {
            s.agent == agent && s.agent_version == version && s.created_at >= since && !s.shadow
        })
        .collect();
    let mut out = Stats {
        runs: mine.len(),
        failed: mine
            .iter()
            .filter(|s| s.status == SessionStatus::Failed)
            .count(),
        ..Stats::default()
    };
    for f in feedback {
        if mine.iter().any(|s| s.id == f.session_id) {
            out.rated += 1;
            if f.rating == Rating::Down {
                out.down += 1;
            }
        }
    }
    out
}

/// Why the canary should stop, if it should.
pub fn abort_reason(canary: &Stats, live: &Stats) -> Option<String> {
    if canary.failed >= ABORT_AFTER_FAILED {
        return Some(format!("{} of its runs failed", canary.failed));
    }
    if canary.rated >= MIN_RATED_RUNS {
        let gap = canary.down_percent() - live.down_percent();
        if gap >= ABORT_POINTS {
            return Some(format!(
                "its thumbs-down rate is {}% against {}% for the live version",
                canary.down_percent(),
                live.down_percent()
            ));
        }
    }
    None
}

async fn stats_for(state: &AppState, c: &Canary, live_version: &str) -> (Stats, Stats) {
    let sessions = state.store.list_sessions().await;
    let feedback = state.store.feedback.list(Some(&c.agent), None).await;
    (
        stats(&sessions, &feedback, &c.agent, &c.version, c.started_at),
        stats(&sessions, &feedback, &c.agent, live_version, c.started_at),
    )
}

async fn journal(state: &AppState, op: &str, c: &Canary, extra: Value) {
    let mut detail = json!({"agent": c.agent, "version": c.version, "percent": c.percent});
    if let (Some(d), Some(e)) = (detail.as_object_mut(), extra.as_object()) {
        d.extend(e.clone());
    }
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            format!("agent.canary_{op}"),
            Some(c.agent.clone()),
            detail,
        )
        .await;
}

fn view(c: &Canary, live: &str, canary: Stats, live_stats: Stats) -> Value {
    json!({
        "agent": c.agent, "version": c.version, "percent": c.percent, "state": c.state,
        "started_at": c.started_at, "ended_at": c.ended_at, "reason": c.reason,
        "eval_gate_skipped": c.eval_gate_skipped, "live_version": live,
        "canary": canary, "live": live_stats,
        "abort_rule": {
            "failed_runs": ABORT_AFTER_FAILED, "min_rated_runs": MIN_RATED_RUNS, "thumbs_down_gap_points": ABORT_POINTS,
        },
    })
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartRequest {
    pub version: String,
    pub percent: u8,
    /// Start without the eval gate. Journaled.
    #[serde(default)]
    pub skip_eval_gate: bool,
}

/// `POST /v1/agents/{name}/canary`
pub(crate) async fn start_canary(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Json(req): Json<StartRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let live = state
        .store
        .get_agent(&name)
        .await
        .ok_or_else(|| ApiError::not_found("agent not found"))?;
    let version = req.version.trim().to_string();
    if !(1..=MAX_PERCENT).contains(&req.percent) {
        return Err(ApiError::bad_request(format!(
            "percent must be between 1 and {MAX_PERCENT}"
        )));
    }
    if version == live.version {
        return Err(ApiError::bad_request(
            "that version is already live; pick another one",
        ));
    }
    state
        .store
        .get_agent_version(&name, &version)
        .await
        .map_err(|_| ApiError::bad_request("that version is not deployed"))?;
    if !req.skip_eval_gate {
        crate::release::check_promotable(&state, &name, &version).await?;
        let runs = state.store.list_eval_runs(None).await;
        crate::evals::promote_gate(&runs, &name, &live.version, &version, 10.0)
            .map_err(|why| ApiError::conflict(format!("eval gate: {why}")))?;
    }
    let canary = Canary {
        agent: name,
        version,
        percent: req.percent,
        state: State_::Active,
        started_at: Utc::now(),
        ended_at: None,
        reason: None,
        eval_gate_skipped: req.skip_eval_gate,
    };
    state
        .store
        .canaries
        .start(canary.clone())
        .await
        .map_err(ApiError::conflict)?;
    journal(
        &state,
        "started",
        &canary,
        json!({"eval_gate_skipped": canary.eval_gate_skipped}),
    )
    .await;
    Ok((
        StatusCode::CREATED,
        Json(view(
            &canary,
            &live.version,
            Stats::default(),
            Stats::default(),
        )),
    ))
}

/// `GET /v1/agents/{name}/canary`: the active canary, or the last one that ended, with how each version has done since it began.
pub(crate) async fn get_canary(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let live = state
        .store
        .get_agent(&name)
        .await
        .ok_or_else(|| ApiError::not_found("agent not found"))?;
    let c = state
        .store
        .canaries
        .get(&name)
        .await
        .ok_or_else(|| ApiError::not_found("no canary for this agent"))?;
    let (cs, ls) = stats_for(&state, &c, &live.version).await;
    Ok(Json(view(&c, &live.version, cs, ls)))
}

/// `DELETE /v1/agents/{name}/canary`: stop sending sessions to the candidate.
pub(crate) async fn end_canary(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let live = state
        .store
        .get_agent(&name)
        .await
        .ok_or_else(|| ApiError::not_found("agent not found"))?;
    let c = state
        .store
        .canaries
        .finish(
            &name,
            State_::Ended,
            Some("ended by an admin".into()),
            Utc::now(),
        )
        .await
        .ok_or_else(|| ApiError::not_found("no active canary for this agent"))?;
    journal(&state, "ended", &c, json!({})).await;
    let (cs, ls) = stats_for(&state, &c, &live.version).await;
    Ok(Json(view(&c, &live.version, cs, ls)))
}

fn abort_text(c: &Canary, reason: &str) -> String {
    format!(
        "The canary of {} version {} was stopped: {}. The live version serves every new session again.",
        c.agent,
        c.version.chars().take(8).collect::<String>(),
        reason
    )
}

fn announce(state: &AppState, c: &Canary, reason: &str) {
    let text = abort_text(c, reason);
    let chat = crate::chatops::notice_text(state, text.clone());
    let webhook = state.config.approval_webhook.clone();
    let http = state.egress_http.clone();
    let body = serde_json::to_vec(&json!({
        "event": "agent.canary",
        "channel": "out_of_band",
        "state": "aborted",
        "agent": c.agent, "version": c.version, "percent": c.percent,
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
                "agent.canary",
                &body,
                &[Duration::from_secs(1), Duration::from_secs(4)],
            )
            .await
            {
                tracing::warn!(%error, "canary alert failed");
            }
        }
    });
}

/// Check every active canary once: end the ones whose candidate went live, abort the ones that fail the rule.
/// Returns how many it ended.
pub async fn sweep(state: &AppState, now: DateTime<Utc>) -> usize {
    let mut ended = 0;
    for c in state.store.canaries.active().await {
        let Some(live) = state.store.get_agent(&c.agent).await else {
            state
                .store
                .canaries
                .finish(
                    &c.agent,
                    State_::Ended,
                    Some("the agent was retired".into()),
                    now,
                )
                .await;
            ended += 1;
            continue;
        };
        if live.version == c.version {
            if let Some(done) = state
                .store
                .canaries
                .finish(
                    &c.agent,
                    State_::Promoted,
                    Some("the candidate was made live".into()),
                    now,
                )
                .await
            {
                journal(state, "promoted", &done, json!({})).await;
                ended += 1;
            }
            continue;
        }
        let (cs, ls) = stats_for(state, &c, &live.version).await;
        if let Some(reason) = abort_reason(&cs, &ls) {
            if let Some(done) = state
                .store
                .canaries
                .finish(&c.agent, State_::Aborted, Some(reason.clone()), now)
                .await
            {
                journal(
                    state,
                    "aborted",
                    &done,
                    json!({"reason": reason, "canary": cs, "live": ls}),
                )
                .await;
                announce(state, &done, &reason);
                ended += 1;
            }
        }
    }
    ended
}

pub async fn canary_loop(state: Arc<AppState>) {
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    loop {
        tick.tick().await;
        let ended = sweep(&state, Utc::now()).await;
        if ended > 0 {
            tracing::info!(ended, "canaries ended");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(agent: &str, version: &str, status: &str, minutes_ago: i64) -> SessionRecord {
        serde_json::from_value(json!({
            "id": Uuid::new_v4(), "agent": agent, "agent_version": version, "sandbox_id": Uuid::new_v4(),
            "status": status, "input": {}, "created_at": Utc::now() - chrono::Duration::minutes(minutes_ago),
            "updated_at": Utc::now(), "capability_token": "t", "last_event_seq": 0, "guest_event_cursor": 0,
        }))
        .unwrap()
    }

    fn rating(s: &SessionRecord, r: &str) -> FeedbackRecord {
        serde_json::from_value(json!({
            "id": Uuid::new_v4(), "session_id": s.id, "agent": s.agent, "agent_version": s.agent_version,
            "rating": r, "at": Utc::now(),
        }))
        .unwrap()
    }

    #[test]
    fn the_share_is_the_percent_of_draws() {
        let hits = (0..1000u64).filter(|r| rolls_in(10, *r)).count();
        assert_eq!(hits, 100);
        assert!(!rolls_in(1, 1) && rolls_in(1, 0) && rolls_in(50, 49) && !rolls_in(50, 50));
    }

    #[test]
    fn stats_count_only_that_version_since_the_start_and_not_shadow_runs() {
        let since = Utc::now() - chrono::Duration::minutes(30);
        let a = session("bot", "v2", "completed", 10);
        let b = session("bot", "v2", "failed", 5);
        let old = session("bot", "v2", "failed", 120);
        let other = session("bot", "v1", "failed", 5);
        let elsewhere = session("other", "v2", "failed", 5);
        let mut shadow = session("bot", "v2", "failed", 5);
        shadow.shadow = true;
        let fb = vec![
            rating(&a, "down"),
            rating(&b, "up"),
            rating(&old, "down"),
            rating(&other, "down"),
        ];
        let all = [a, b, old, other, elsewhere, shadow];
        assert_eq!(
            stats(&all, &fb, "bot", "v2", since),
            Stats {
                runs: 2,
                failed: 1,
                rated: 2,
                down: 1
            }
        );
        assert_eq!(stats(&all, &fb, "bot", "v1", since).runs, 1);
    }

    #[test]
    fn three_failed_runs_abort() {
        let live = Stats::default();
        assert_eq!(
            abort_reason(
                &Stats {
                    failed: 2,
                    ..Stats::default()
                },
                &live
            ),
            None
        );
        assert!(abort_reason(
            &Stats {
                failed: 3,
                ..Stats::default()
            },
            &live
        )
        .unwrap()
        .contains("3 of its runs failed"));
    }

    #[test]
    fn a_thumbs_down_gap_of_20_points_over_10_rated_runs_aborts() {
        let live = Stats {
            runs: 50,
            rated: 20,
            down: 2,
            ..Stats::default()
        }; // 10%
        let nine = Stats {
            rated: 9,
            down: 9,
            ..Stats::default()
        };
        assert_eq!(abort_reason(&nine, &live), None, "too few rated runs");
        let close = Stats {
            rated: 10,
            down: 3,
            ..Stats::default()
        }; // 30%, gap 20
        assert!(abort_reason(&close, &live).unwrap().contains("30%"));
        let fine = Stats {
            rated: 10,
            down: 2,
            ..Stats::default()
        }; // 20%, gap 10
        assert_eq!(abort_reason(&fine, &live), None);
        // nothing rated on live counts as 0%
        assert!(abort_reason(
            &Stats {
                rated: 10,
                down: 2,
                ..Stats::default()
            },
            &Stats::default()
        )
        .is_some());
    }

    #[tokio::test]
    async fn one_active_canary_per_agent_and_it_is_kept_across_a_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let s = CanaryStore::open(dir.path()).await.unwrap();
        let c = Canary {
            agent: "bot".into(),
            version: "v2".into(),
            percent: 10,
            state: State_::Active,
            started_at: Utc::now(),
            ended_at: None,
            reason: None,
            eval_gate_skipped: false,
        };
        s.start(c.clone()).await.unwrap();
        assert!(s
            .start(Canary {
                version: "v3".into(),
                ..c.clone()
            })
            .await
            .unwrap_err()
            .contains("already"));
        let reopened = CanaryStore::open(dir.path()).await.unwrap();
        assert_eq!(reopened.get("bot").await.unwrap().version, "v2");
        let done = reopened
            .finish("bot", State_::Aborted, Some("why".into()), Utc::now())
            .await
            .unwrap();
        assert_eq!(
            (done.state, done.reason.as_deref()),
            (State_::Aborted, Some("why"))
        );
        assert!(reopened.active().await.is_empty());
        assert!(reopened
            .finish("bot", State_::Ended, None, Utc::now())
            .await
            .is_none());
        // after it ended, a new one may start, and it replaces the old record
        reopened
            .start(Canary {
                version: "v3".into(),
                ..c
            })
            .await
            .unwrap();
        assert_eq!(reopened.get("bot").await.unwrap().version, "v3");
    }
}

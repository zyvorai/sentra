// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Latency and spend alerts for agents.
//!
//! An admin defines up to [`MAX_RULES`] rules with `PUT /v1/alert-rules`; a background loop checks them every minute.
//!
//! | `kind` | Fires when | Fields |
//! |---|---|---|
//! | `latency` | the p95 of `startup_ms` over the agent's last `last_sessions` sessions started in the last `window_minutes` is above `threshold_ms`, with at least `min_samples` sessions measured | `threshold_ms`, `window_minutes` (5..=10080, default 60), `last_sessions` (10..=500, default 50), `min_samples` (5..=500, default 10) |
//! | `spend_daily` | the agent's model spend since 00:00 UTC reaches `amount` | `amount` |
//! | `spend_spike` | today's spend is at least `factor` times the average of the 7 UTC days before today, and at least `floor` | `factor` (1.5..=1000), `floor` |
//!
//! `agent` limits a rule to one agent; left out, the rule applies to every agent. `measure` is `cost` (the default) or `calls`.
//! The runtime records no price of its own: a model call's cost is known only with a prices file
//! (`ZYVOR_AGENT_MODEL_PRICES_FILE`) and provider-reported tokens, and a call without either is left out of `cost` rather
//! than counted as free. Without a prices file `cost` rules are skipped and `GET /v1/alerts` says `spend_data: "calls_only"`;
//! use `measure: "calls"` (a count of performed model calls) instead.
//!
//! A rule fires once per window for each agent: the window is the `window_minutes` slot for latency and the UTC day for
//! spend. It re-arms when the condition clears or the window rolls. Each firing is journaled (`alert.fired`), sent to the
//! approval webhook as a signed `alert.fired` event and posted as one plain line to Slack, Teams and Telegram. An alert holds
//! the rule name, agent, numbers and window only; never a prompt, input, output or secret. Today's spend is a partial day, so a
//! spike is judged conservatively early in the day.

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    store::atomic_write,
    AppState,
};
use anyhow::Result;
use axum::{extract::State, Json};
use chrono::{DateTime, Duration as Age, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio::{fs, sync::Mutex};
use uuid::Uuid;

pub const MAX_RULES: usize = 20;
pub const MAX_RECENT: usize = 100;
const MAX_AMOUNT: f64 = 1e9;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Latency,
    SpendDaily,
    SpendSpike,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Measure {
    #[default]
    Cost,
    Calls,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub name: String,
    pub kind: Kind,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub threshold_ms: Option<u64>,
    #[serde(default)]
    pub window_minutes: Option<u32>,
    #[serde(default)]
    pub last_sessions: Option<u32>,
    #[serde(default)]
    pub min_samples: Option<u32>,
    #[serde(default)]
    pub amount: Option<f64>,
    #[serde(default)]
    pub factor: Option<f64>,
    #[serde(default)]
    pub floor: Option<f64>,
    #[serde(default)]
    pub measure: Option<Measure>,
}

impl Rule {
    fn window(&self) -> u32 {
        self.window_minutes.unwrap_or(60)
    }
    fn last(&self) -> usize {
        self.last_sessions.unwrap_or(50) as usize
    }
    fn min(&self) -> usize {
        self.min_samples.unwrap_or(10) as usize
    }
    fn measure(&self) -> Measure {
        self.measure.unwrap_or_default()
    }
}

fn good_amount(x: f64) -> bool {
    x.is_finite() && x > 0.0 && x <= MAX_AMOUNT
}

/// Check a whole rule set strictly. Fields that do not belong to a rule's kind are refused, not ignored.
pub fn validate(rules: &[Rule]) -> Result<(), String> {
    if rules.len() > MAX_RULES {
        return Err(format!("at most {MAX_RULES} rules"));
    }
    let mut seen = BTreeSet::new();
    for r in rules {
        let n = r.name.as_bytes();
        if n.is_empty()
            || n.len() > 40
            || !(n[0].is_ascii_lowercase() || n[0].is_ascii_digit())
            || !n
                .iter()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'-' | b'_'))
        {
            return Err(format!(
                "rule name '{}' must be 1 to 40 characters of a-z, 0-9, '-' and '_', starting with a letter or digit",
                r.name.chars().take(40).collect::<String>()
            ));
        }
        if !seen.insert(r.name.as_str()) {
            return Err(format!("rule name '{}' is used twice", r.name));
        }
        if let Some(agent) = &r.agent {
            crate::store::validate_name(agent)
                .map_err(|e| format!("rule '{}': agent: {e}", r.name))?;
        }
        let latency_fields = r.threshold_ms.is_some()
            || r.window_minutes.is_some()
            || r.last_sessions.is_some()
            || r.min_samples.is_some();
        let bad = |what: &str| format!("rule '{}': {what}", r.name);
        match r.kind {
            Kind::Latency => {
                if r.amount.is_some()
                    || r.factor.is_some()
                    || r.floor.is_some()
                    || r.measure.is_some()
                {
                    return Err(bad("a latency rule takes only threshold_ms, window_minutes, last_sessions and min_samples"));
                }
                let t = r
                    .threshold_ms
                    .ok_or_else(|| bad("threshold_ms is required"))?;
                if !(1..=3_600_000).contains(&t) {
                    return Err(bad("threshold_ms must be between 1 and 3600000"));
                }
                if !(5..=10_080).contains(&r.window()) {
                    return Err(bad("window_minutes must be between 5 and 10080"));
                }
                if !(5..=500).contains(&r.min()) {
                    return Err(bad("min_samples must be between 5 and 500"));
                }
                if !(10..=500).contains(&r.last()) || r.last() < r.min() {
                    return Err(bad(
                        "last_sessions must be between 10 and 500 and at least min_samples",
                    ));
                }
            }
            Kind::SpendDaily => {
                if latency_fields || r.factor.is_some() || r.floor.is_some() {
                    return Err(bad("a spend_daily rule takes only amount and measure"));
                }
                if !r.amount.is_some_and(good_amount) {
                    return Err(bad("amount must be above 0 and at most 1000000000"));
                }
            }
            Kind::SpendSpike => {
                if latency_fields || r.amount.is_some() {
                    return Err(bad(
                        "a spend_spike rule takes only factor, floor and measure",
                    ));
                }
                if !r
                    .factor
                    .is_some_and(|f| f.is_finite() && (1.5..=1000.0).contains(&f))
                {
                    return Err(bad("factor must be between 1.5 and 1000"));
                }
                if !r.floor.is_some_and(good_amount) {
                    return Err(bad("floor must be above 0 and at most 1000000000"));
                }
            }
        }
    }
    Ok(())
}

/// One alert that fired.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Alert {
    pub id: Uuid,
    pub at: DateTime<Utc>,
    pub rule: String,
    pub kind: Kind,
    pub agent: String,
    /// The window it fired for: a UTC day (`2026-05-01`) or a latency slot (`slot-123456`).
    pub window: String,
    /// `ms`, `cost` or `calls`.
    pub unit: String,
    pub observed: f64,
    pub threshold: f64,
    /// Sessions measured (latency), or today's trailing average (spike).
    pub basis: f64,
    pub summary: String,
}

// ---- pure decisions ----------------------------------------------------------------------------------------------

/// Nearest-rank 95th percentile; `None` for no samples.
pub fn p95(samples: &[u64]) -> Option<u64> {
    if samples.is_empty() {
        return None;
    }
    let mut v = samples.to_vec();
    v.sort_unstable();
    let rank = (v.len() * 95).div_ceil(100).max(1);
    Some(v[rank - 1])
}

/// The p95 when there are at least `min` samples and it is above `threshold_ms`.
pub fn latency_breach(samples: &[u64], min: usize, threshold_ms: u64) -> Option<u64> {
    if samples.len() < min {
        return None;
    }
    p95(samples).filter(|p| *p > threshold_ms)
}

/// Spend has reached the daily amount.
pub fn daily_breach(today: f64, amount: f64) -> bool {
    today >= amount
}

/// Today is at least `factor` times the trailing daily average and at least `floor`. Returns the average.
pub fn spike_breach(today: f64, trailing: &[f64; 7], factor: f64, floor: f64) -> Option<f64> {
    let avg = trailing.iter().sum::<f64>() / 7.0;
    (today >= floor && today >= factor * avg).then_some(avg)
}

/// What the evaluator needs of a session.
#[derive(Debug, Clone)]
pub struct Obs {
    pub agent: String,
    pub at: DateTime<Utc>,
    pub startup_ms: Option<u64>,
}

/// What it needs of a performed model call; `cost` is `None` when it cannot be priced.
#[derive(Debug, Clone)]
pub struct Call {
    pub agent: String,
    pub at: DateTime<Utc>,
    pub cost: Option<f64>,
}

/// The state of one (rule, agent) pair now.
#[derive(Debug, Clone)]
pub struct Verdict {
    pub key: String,
    pub window: String,
    pub met: bool,
    pub alert: Alert,
}

fn day_start(d: NaiveDate) -> DateTime<Utc> {
    d.and_hms_opt(0, 0, 0).expect("midnight").and_utc()
}

/// Judge every rule against the data. A `cost` rule is skipped when `priced` is false.
pub fn evaluate(
    rules: &[Rule],
    sessions: &[Obs],
    calls: &[Call],
    priced: bool,
    now: DateTime<Utc>,
) -> Vec<Verdict> {
    let mut out = Vec::new();
    let today = now.date_naive();
    for r in rules {
        let mut verdict = |agent: &str, window: String, met: bool, a: Alert| {
            let _ = agent;
            out.push(Verdict {
                key: format!("{}|{}", r.name, a.agent),
                window,
                met,
                alert: a,
            });
        };
        let mk =
            |agent: &str, window: &str, unit: &str, observed, threshold, basis, summary| Alert {
                id: Uuid::new_v4(),
                at: now,
                rule: r.name.clone(),
                kind: r.kind,
                agent: agent.to_string(),
                window: window.to_string(),
                unit: unit.to_string(),
                observed,
                threshold,
                basis,
                summary,
            };
        match r.kind {
            Kind::Latency => {
                let since = now - Age::minutes(i64::from(r.window()));
                let slot = format!("slot-{}", now.timestamp() / 60 / i64::from(r.window()));
                let mut by: BTreeMap<&str, Vec<&Obs>> = BTreeMap::new();
                for s in sessions
                    .iter()
                    .filter(|s| s.at >= since && s.startup_ms.is_some())
                {
                    if r.agent.as_deref().is_none_or(|a| a == s.agent) {
                        by.entry(s.agent.as_str()).or_default().push(s);
                    }
                }
                if let Some(a) = &r.agent {
                    by.entry(a.as_str()).or_default();
                }
                let threshold = r.threshold_ms.unwrap_or(0);
                for (agent, mut list) in by {
                    list.sort_by_key(|s| std::cmp::Reverse(s.at));
                    list.truncate(r.last());
                    let ms: Vec<u64> = list.iter().filter_map(|s| s.startup_ms).collect();
                    let hit = latency_breach(&ms, r.min(), threshold);
                    let observed = hit.or_else(|| p95(&ms)).unwrap_or(0);
                    verdict(agent, slot.clone(), hit.is_some(), mk(
                        agent, &slot, "ms", observed as f64, threshold as f64, ms.len() as f64,
                        format!("Agent {agent}: the slowest 5% of its last {} session starts took {observed} ms or more (limit {threshold} ms).", ms.len()),
                    ));
                }
            }
            Kind::SpendDaily | Kind::SpendSpike => {
                let measure = r.measure();
                if measure == Measure::Cost && !priced {
                    continue;
                }
                let value = |c: &Call| match measure {
                    Measure::Calls => Some(1.0),
                    Measure::Cost => c.cost,
                };
                let unit = if measure == Measure::Cost {
                    "cost"
                } else {
                    "calls"
                };
                let mut per: BTreeMap<&str, (f64, [f64; 7])> = BTreeMap::new();
                for c in calls {
                    if r.agent.as_deref().is_some_and(|a| a != c.agent) {
                        continue;
                    }
                    let Some(v) = value(c) else { continue };
                    let d = c.at.date_naive();
                    let e = per.entry(c.agent.as_str()).or_default();
                    if d == today {
                        e.0 += v;
                    } else if d < today {
                        let back = (today - d).num_days();
                        if (1..=7).contains(&back) {
                            e.1[(back - 1) as usize] += v;
                        }
                    }
                }
                if let Some(a) = &r.agent {
                    per.entry(a.as_str()).or_default();
                }
                let window = today.to_string();
                for (agent, (spent, trailing)) in per {
                    if r.kind == Kind::SpendDaily {
                        let amount = r.amount.unwrap_or(f64::MAX);
                        verdict(agent, window.clone(), daily_breach(spent, amount), mk(
                            agent, &window, unit, spent, amount, 0.0,
                            format!("Agent {agent} has used {spent:.4} {unit} today (UTC), reaching its daily alert of {amount}."),
                        ));
                    } else {
                        let (factor, floor) =
                            (r.factor.unwrap_or(f64::MAX), r.floor.unwrap_or(f64::MAX));
                        let hit = spike_breach(spent, &trailing, factor, floor);
                        let avg = hit.unwrap_or_else(|| trailing.iter().sum::<f64>() / 7.0);
                        verdict(agent, window.clone(), hit.is_some(), mk(
                            agent, &window, unit, spent, factor * avg, avg,
                            format!("Agent {agent} has used {spent:.4} {unit} today (UTC), at least {factor} times its daily average of {avg:.4} over the last 7 days."),
                        ));
                    }
                }
            }
        }
    }
    out
}

/// Fire-once bookkeeping: a met condition fires when its window differs from the last one fired; a clear condition re-arms.
pub fn arm(fired: &mut BTreeMap<String, String>, v: &Verdict) -> bool {
    if !v.met {
        fired.remove(&v.key);
        return false;
    }
    if fired.get(&v.key) == Some(&v.window) {
        return false;
    }
    fired.insert(v.key.clone(), v.window.clone());
    true
}

// ---- store -------------------------------------------------------------------------------------------------------

#[derive(Debug, Default, Serialize, Deserialize)]
struct Inner {
    #[serde(default)]
    rules: Vec<Rule>,
    #[serde(default)]
    fired: BTreeMap<String, String>,
    #[serde(default)]
    recent: Vec<Alert>,
}

pub struct AlertStore {
    path: PathBuf,
    inner: Mutex<Inner>,
}

impl AlertStore {
    pub async fn open(root: impl Into<PathBuf>) -> Result<Self> {
        let root = root.into();
        fs::create_dir_all(&root).await?;
        let path = root.join("alerts.json");
        let inner = match fs::read(&path).await {
            Ok(raw) => serde_json::from_slice(&raw)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Inner::default(),
            Err(e) => return Err(e.into()),
        };
        Ok(Self {
            path,
            inner: Mutex::new(inner),
        })
    }

    async fn save(&self, inner: &Inner) -> Result<()> {
        atomic_write(&self.path, &serde_json::to_vec(inner)?).await
    }

    pub async fn rules(&self) -> Vec<Rule> {
        self.inner.lock().await.rules.clone()
    }

    pub async fn recent(&self) -> Vec<Alert> {
        let mut v = self.inner.lock().await.recent.clone();
        v.reverse();
        v
    }

    /// Replace the rules. A rule that changed or was removed forgets that it fired, so a changed rule can fire again.
    pub async fn set_rules(&self, rules: Vec<Rule>) -> Result<()> {
        let mut inner = self.inner.lock().await;
        let old = std::mem::take(&mut inner.rules);
        inner.fired.retain(|key, _| {
            let name = key.split('|').next().unwrap_or_default();
            old.iter()
                .find(|r| r.name == name)
                .is_some_and(|o| rules.iter().any(|n| n == o))
        });
        inner.rules = rules;
        self.save(&inner).await
    }

    /// Apply verdicts; returns the alerts that fire now (already recorded as recent).
    pub async fn apply(&self, verdicts: &[Verdict]) -> Vec<Alert> {
        let mut inner = self.inner.lock().await;
        let mut fresh = Vec::new();
        let mut changed = false;
        for v in verdicts {
            let before = inner.fired.clone();
            if arm(&mut inner.fired, v) {
                fresh.push(v.alert.clone());
            }
            changed |= before != inner.fired;
        }
        for a in &fresh {
            inner.recent.push(a.clone());
        }
        let excess = inner.recent.len().saturating_sub(MAX_RECENT);
        inner.recent.drain(..excess);
        if changed {
            if let Err(error) = self.save(&inner).await {
                tracing::error!(%error, "alert state was not saved");
            }
        }
        fresh
    }
}

// ---- delivery and loop -------------------------------------------------------------------------------------------

/// The signed webhook body: names and numbers only.
pub fn payload(a: &Alert) -> Vec<u8> {
    let value = json!({
        "event": "alert.fired",
        "channel": "out_of_band",
        "alert": {
            "id": a.id, "rule": a.rule, "kind": a.kind, "agent": a.agent, "window": a.window,
            "unit": a.unit, "observed": a.observed, "threshold": a.threshold, "basis": a.basis,
        },
        "summary": a.summary,
    });
    serde_json::to_vec(&value).unwrap_or_default()
}

async fn announce(state: &AppState, a: &Alert) {
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "alert.fired",
            Some(a.agent.clone()),
            json!({"alert_id": a.id, "rule": a.rule, "kind": a.kind, "window": a.window, "unit": a.unit, "observed": a.observed, "threshold": a.threshold}),
        )
        .await;
    if let Some(chat) = crate::chatops::notice_text(state, a.summary.clone()) {
        chat.await;
    }
    let Some(webhook) = state.config.approval_webhook.clone() else {
        return;
    };
    if let Err(error) = crate::notify::deliver_event(
        &state.egress_http,
        &webhook,
        "alert.fired",
        &payload(a),
        &[Duration::from_secs(1), Duration::from_secs(4)],
    )
    .await
    {
        tracing::warn!(%error, rule = %a.rule, "alert delivery failed");
        let _ = state
            .store
            .audit
            .append(
                None,
                AuditPhase::Failed,
                "alert.notify",
                Some(a.agent.clone()),
                json!({"rule": a.rule, "error": error.to_string()}),
            )
            .await;
    }
}

/// Check every rule once; returns how many alerts fired.
pub async fn sweep(state: &AppState, now: DateTime<Utc>) -> usize {
    let rules = state.store.alerts.rules().await;
    if rules.is_empty() {
        return 0;
    }
    let sessions = state.store.list_sessions().await;
    let names: HashMap<Uuid, String> = sessions.iter().map(|s| (s.id, s.agent.clone())).collect();
    let obs: Vec<Obs> = sessions
        .iter()
        .map(|s| Obs {
            agent: s.agent.clone(),
            at: s.created_at,
            startup_ms: s.startup_ms,
        })
        .collect();
    let prices = crate::model_gateway::Prices::load(state.config.model_prices_file.as_deref())
        .ok()
        .flatten();
    let mut calls = Vec::new();
    if rules
        .iter()
        .any(|r| matches!(r.kind, Kind::SpendDaily | Kind::SpendSpike))
    {
        let from = day_start(now.date_naive()) - Age::days(7);
        if let Ok(rows) = state.store.audit.list(None, usize::MAX).await {
            for r in rows.iter().filter(|r| {
                r.action == "model.call" && r.phase == AuditPhase::Performed && r.at >= from
            }) {
                if let Some(agent) = r.session_id.and_then(|id| names.get(&id)) {
                    calls.push(Call {
                        agent: agent.clone(),
                        at: r.at,
                        cost: crate::model_gateway::call_cost(prices.as_ref(), r),
                    });
                }
            }
        }
    }
    let verdicts = evaluate(&rules, &obs, &calls, prices.is_some(), now);
    let fresh = state.store.alerts.apply(&verdicts).await;
    for a in &fresh {
        announce(state, a).await;
    }
    fresh.len()
}

pub async fn alert_loop(state: Arc<AppState>) {
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    loop {
        tick.tick().await;
        let n = sweep(&state, Utc::now()).await;
        if n > 0 {
            tracing::info!(n, "alerts fired");
        }
    }
}

// ---- routes ------------------------------------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RulesBody {
    pub rules: Vec<Rule>,
}

/// `GET /v1/alert-rules`
pub(crate) async fn get_rules(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({ "rules": state.store.alerts.rules().await, "max_rules": MAX_RULES }))
}

/// `PUT /v1/alert-rules` replaces the whole set.
pub(crate) async fn put_rules(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RulesBody>,
) -> ApiResult<Json<Value>> {
    validate(&body.rules).map_err(ApiError::bad_request)?;
    let count = body.rules.len();
    state
        .store
        .alerts
        .set_rules(body.rules)
        .await
        .map_err(|e| ApiError::bad_gateway(format!("could not save alert rules: {e}")))?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "alert.rules_changed",
            None,
            json!({"rules": count}),
        )
        .await;
    Ok(get_rules(State(state)).await)
}

/// `GET /v1/alerts`: the last 100 alerts, newest first.
pub(crate) async fn list_alerts(State(state): State<Arc<AppState>>) -> Json<Value> {
    let priced = crate::model_gateway::Prices::load(state.config.model_prices_file.as_deref())
        .ok()
        .flatten()
        .is_some();
    Json(json!({
        "items": state.store.alerts.recent().await,
        "spend_data": if priced { "priced" } else { "calls_only" },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(kind: Kind) -> Rule {
        Rule {
            name: "r1".into(),
            kind,
            agent: None,
            threshold_ms: None,
            window_minutes: None,
            last_sessions: None,
            min_samples: None,
            amount: None,
            factor: None,
            floor: None,
            measure: None,
        }
    }
    fn latency(threshold: u64) -> Rule {
        Rule {
            threshold_ms: Some(threshold),
            ..rule(Kind::Latency)
        }
    }
    fn daily(amount: f64, measure: Measure) -> Rule {
        Rule {
            amount: Some(amount),
            measure: Some(measure),
            ..rule(Kind::SpendDaily)
        }
    }
    fn spike(factor: f64, floor: f64, measure: Measure) -> Rule {
        Rule {
            factor: Some(factor),
            floor: Some(floor),
            measure: Some(measure),
            ..rule(Kind::SpendSpike)
        }
    }
    fn now() -> DateTime<Utc> {
        "2026-05-10T12:00:00Z".parse().unwrap()
    }

    #[test]
    fn p95_is_nearest_rank_and_needs_samples() {
        assert_eq!(p95(&[]), None);
        assert_eq!(p95(&[7]), Some(7));
        let v: Vec<u64> = (1..=20).collect();
        assert_eq!(p95(&v), Some(19));
        let v: Vec<u64> = (1..=100).rev().collect();
        assert_eq!(p95(&v), Some(95));
    }

    #[test]
    fn latency_needs_enough_samples_and_a_p95_strictly_above_the_limit() {
        let slow_once: Vec<u64> = std::iter::repeat_n(100, 9).chain([99_999]).collect();
        // ten samples: the p95 is the slowest one
        assert_eq!(latency_breach(&slow_once, 10, 1000), Some(99_999));
        assert_eq!(
            latency_breach(&slow_once[..9], 10, 1000),
            None,
            "too few samples"
        );
        let same = [500u64; 12];
        assert_eq!(latency_breach(&same, 10, 500), None, "equal is not above");
        assert_eq!(latency_breach(&same, 10, 499), Some(500));
    }

    #[test]
    fn spend_boundaries() {
        assert!(daily_breach(5.0, 5.0));
        assert!(!daily_breach(4.999, 5.0));
        let flat = [1.0; 7];
        assert_eq!(spike_breach(3.0, &flat, 3.0, 0.5), Some(1.0));
        assert_eq!(spike_breach(2.99, &flat, 3.0, 0.5), None);
        assert_eq!(
            spike_breach(0.4, &[0.0; 7], 3.0, 0.5),
            None,
            "below the floor"
        );
        assert_eq!(
            spike_breach(0.5, &[0.0; 7], 3.0, 0.5),
            Some(0.0),
            "new spend over a floor"
        );
    }

    fn sessions(agent: &str, n: usize, ms: u64, age_min: i64) -> Vec<Obs> {
        (0..n)
            .map(|i| Obs {
                agent: agent.into(),
                at: now() - Age::minutes(age_min + i as i64),
                startup_ms: Some(ms),
            })
            .collect()
    }

    #[test]
    fn latency_is_judged_per_agent_over_the_window() {
        let mut s = sessions("slow", 12, 9000, 1);
        s.extend(sessions("fast", 12, 100, 1));
        s.extend(sessions("few", 4, 9000, 1));
        s.extend(sessions("old", 12, 9000, 600)); // outside the 60 minute window
        let v = evaluate(&[latency(2000)], &s, &[], false, now());
        let met: Vec<_> = v
            .iter()
            .filter(|v| v.met)
            .map(|v| v.alert.agent.as_str())
            .collect();
        assert_eq!(met, vec!["slow"]);
        assert!(!v.iter().any(|v| v.alert.agent == "old"));
    }

    #[test]
    fn spend_daily_and_spike_by_cost_and_by_calls() {
        let call = |days_ago: i64, cost: Option<f64>| Call {
            agent: "a".into(),
            at: now() - Age::days(days_ago),
            cost,
        };
        let mut calls = vec![call(0, Some(4.0)), call(0, Some(3.0)), call(0, None)];
        for d in 1..=7 {
            calls.push(call(d, Some(1.0)));
        }
        let v = evaluate(&[daily(7.0, Measure::Cost)], &[], &calls, true, now());
        assert!(
            v[0].met && (v[0].alert.observed - 7.0).abs() < 1e-9,
            "unpriced call is not counted"
        );
        let v = evaluate(&[spike(5.0, 1.0, Measure::Cost)], &[], &calls, true, now());
        assert!(v[0].met, "7 is at least 5 times an average of 1");
        let v = evaluate(&[spike(8.0, 1.0, Measure::Cost)], &[], &calls, true, now());
        assert!(!v[0].met);
        // calls: 3 today (the unpriced one counts), 1 a day before
        let v = evaluate(
            &[spike(3.0, 2.0, Measure::Calls)],
            &[],
            &calls,
            false,
            now(),
        );
        assert!(v[0].met && v[0].alert.unit == "calls");
        // a cost rule is skipped without prices
        assert!(evaluate(&[daily(1.0, Measure::Cost)], &[], &calls, false, now()).is_empty());
    }

    #[test]
    fn it_fires_once_per_window_and_rearms_when_clear_or_rolled() {
        let mut fired = BTreeMap::new();
        let mk = |met, window: &str| Verdict {
            key: "r|a".into(),
            window: window.into(),
            met,
            alert: evaluate(&[daily(1.0, Measure::Calls)], &[], &[], true, now())
                .pop()
                .map(|v| v.alert)
                .unwrap_or_else(|| Alert {
                    id: Uuid::new_v4(),
                    at: now(),
                    rule: "r".into(),
                    kind: Kind::SpendDaily,
                    agent: "a".into(),
                    window: window.into(),
                    unit: "calls".into(),
                    observed: 0.0,
                    threshold: 0.0,
                    basis: 0.0,
                    summary: String::new(),
                }),
        };
        assert!(arm(&mut fired, &mk(true, "d1")));
        assert!(
            !arm(&mut fired, &mk(true, "d1")),
            "no repeat in the same window"
        );
        assert!(arm(&mut fired, &mk(true, "d2")), "a new window fires again");
        assert!(!arm(&mut fired, &mk(false, "d2")));
        assert!(
            arm(&mut fired, &mk(true, "d2")),
            "re-armed once the condition cleared"
        );
    }

    #[test]
    fn rules_are_validated_strictly() {
        assert!(validate(&[latency(2000)]).is_ok());
        assert!(validate(&[daily(5.0, Measure::Cost)]).is_ok());
        let bad = |r: Rule| validate(&[r]).is_err();
        assert!(bad(Rule {
            name: "Bad Name".into(),
            ..latency(1)
        }));
        assert!(bad(Rule {
            name: String::new(),
            ..latency(1)
        }));
        assert!(bad(Rule {
            agent: Some("a/b".into()),
            ..latency(1)
        }));
        assert!(bad(rule(Kind::Latency)), "threshold required");
        assert!(bad(latency(0)));
        assert!(bad(Rule {
            min_samples: Some(4),
            ..latency(10)
        }));
        assert!(bad(Rule {
            last_sessions: Some(10),
            min_samples: Some(20),
            ..latency(10)
        }));
        assert!(
            bad(Rule {
                amount: Some(1.0),
                ..latency(10)
            }),
            "foreign field"
        );
        assert!(bad(daily(0.0, Measure::Cost)));
        assert!(bad(daily(f64::NAN, Measure::Cost)));
        assert!(bad(daily(f64::INFINITY, Measure::Cost)));
        assert!(bad(spike(1.0, 1.0, Measure::Cost)));
        assert!(bad(spike(2.0, 0.0, Measure::Cost)));
        assert!(bad(Rule {
            threshold_ms: Some(5),
            ..daily(1.0, Measure::Cost)
        }));
        let many: Vec<Rule> = (0..=MAX_RULES)
            .map(|i| Rule {
                name: format!("r{i}"),
                ..latency(10)
            })
            .collect();
        assert!(validate(&many).is_err());
        assert!(
            validate(&[latency(10), latency(10)]).is_err(),
            "duplicate name"
        );
        assert!(
            serde_json::from_value::<Rule>(json!({"name":"x","kind":"latency","bogus":1})).is_err()
        );
    }

    #[test]
    fn the_payload_holds_numbers_and_names_only() {
        let s = sessions("triage", 12, 9000, 1);
        let v = evaluate(&[latency(2000)], &s, &[], false, now());
        let body: Value = serde_json::from_slice(&payload(&v[0].alert)).unwrap();
        assert_eq!(body["event"], "alert.fired");
        assert_eq!(body["alert"]["agent"], "triage");
        assert_eq!(body["alert"]["unit"], "ms");
        let keys: Vec<_> = body["alert"].as_object().unwrap().keys().cloned().collect();
        assert!(!keys
            .iter()
            .any(|k| k.contains("input") || k.contains("prompt") || k.contains("secret")));
    }

    #[tokio::test]
    async fn the_store_fires_once_keeps_100_and_forgets_changed_rules() {
        let dir = tempfile::tempdir().unwrap();
        let store = AlertStore::open(dir.path()).await.unwrap();
        store
            .set_rules(vec![daily(1.0, Measure::Calls)])
            .await
            .unwrap();
        let calls = vec![Call {
            agent: "a".into(),
            at: now(),
            cost: None,
        }];
        let v = evaluate(&store.rules().await, &[], &calls, false, now());
        assert_eq!(store.apply(&v).await.len(), 1);
        assert_eq!(store.apply(&v).await.len(), 0, "once per window");
        // survives a restart
        let again = AlertStore::open(dir.path()).await.unwrap();
        assert_eq!(again.apply(&v).await.len(), 0);
        assert_eq!(again.recent().await.len(), 1);
        // a changed rule can fire again
        again
            .set_rules(vec![daily(1.0, Measure::Calls), latency(5)])
            .await
            .unwrap();
        assert_eq!(
            again.apply(&v).await.len(),
            0,
            "unchanged rule keeps its state"
        );
        let mut changed = daily(1.0, Measure::Calls);
        changed.amount = Some(0.5);
        again.set_rules(vec![changed]).await.unwrap();
        let v = evaluate(&again.rules().await, &[], &calls, false, now());
        assert_eq!(again.apply(&v).await.len(), 1);
        // recent is capped
        for i in 0..(MAX_RECENT + 5) {
            let mut v2 = v.clone();
            v2[0].window = format!("w{i}");
            again.apply(&v2).await;
        }
        assert_eq!(again.recent().await.len(), MAX_RECENT);
    }
}

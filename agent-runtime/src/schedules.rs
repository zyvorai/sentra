// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Cron schedules, HMAC webhooks, and bounded loops.
//!
//! These sit beside the session API. They do not bring their own queue:
//! each fire admits a normal session through the existing path, so egress
//! allowlists and credential grants stay on the target agent.

use crate::{
    app::{self, ApiError},
    audit::AuditPhase,
    model::{
        CreateLoopRequest, CreateScheduleRequest, CreateSessionRequest, CreateWebhookRequest,
        CreateWebhookResponse, LoopRecord, ScheduleRecord, SessionEvent, SessionStatus,
        WebhookRecord, WebhookView,
    },
    store::Store,
    AppState,
};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, Datelike, Duration, Timelike, Utc};
use serde_json::{json, Value};
use sha2::Sha256;
use std::sync::Arc;
use uuid::Uuid;

const MAX_DELEGATION_DEPTH: usize = 3;
const MAX_CHILDREN: usize = 8;

pub async fn schedule_loop(state: Arc<AppState>) {
    loop {
        if let Err(error) = tick(&state).await {
            tracing::warn!(%error, "schedule tick failed");
        }
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    }
}

async fn tick(state: &Arc<AppState>) -> anyhow::Result<()> {
    let now = Utc::now();
    for schedule in state.store.list_schedules().await {
        if let Err(error) = tick_schedule(state, schedule, now).await {
            tracing::warn!(%error, "schedule fire failed");
        }
    }
    for loop_record in state.store.list_loops().await {
        if let Err(error) = tick_loop(state, loop_record, now).await {
            tracing::warn!(%error, "bounded loop tick failed");
        }
    }
    Ok(())
}

async fn tick_schedule(
    state: &Arc<AppState>,
    mut schedule: ScheduleRecord,
    now: DateTime<Utc>,
) -> anyhow::Result<()> {
    if !schedule.enabled {
        return Ok(());
    }
    let accounted_before = schedule.accounted_session_id;
    account_finished(
        &state.store,
        schedule.active_session_id,
        &mut schedule.accounted_session_id,
        &mut schedule.consecutive_no_progress,
        &mut schedule.accumulated_cost,
        &mut schedule.last_result,
    )
    .await?;
    let elapsed = now
        .signed_duration_since(schedule.started_at)
        .num_seconds()
        .max(0) as u64;
    if let Some(reason) = schedule.bounds.stop_reason(
        schedule.runs,
        elapsed,
        schedule.accumulated_cost,
        schedule.consecutive_no_progress,
    ) {
        schedule.enabled = false;
        schedule.stopped_reason = Some(reason.to_string());
        state.store.save_schedule(schedule).await?;
        return Ok(());
    }
    if schedule.next_run_at > now {
        if schedule.accounted_session_id != accounted_before {
            state.store.save_schedule(schedule).await?;
        }
        return Ok(());
    }
    if session_still_running(&state.store, schedule.active_session_id).await {
        return Ok(());
    }
    let request_id = format!(
        "schedule:{}:{}",
        schedule.id,
        schedule.next_run_at.timestamp()
    );
    let agent = schedule.agent.clone();
    let input = schedule.input.clone();
    match admit(
        state,
        &agent,
        input,
        request_id,
        None,
        schedule.user_id.clone(),
    )
    .await
    {
        Ok(session_id) => {
            schedule.runs = schedule.runs.saturating_add(1);
            schedule.active_session_id = Some(session_id);
            schedule.next_run_at =
                next_cron(&schedule.cron, now).unwrap_or(now + Duration::hours(1));
        }
        Err(error) => {
            tracing::warn!(schedule = %schedule.id, %error, "schedule admission failed");
            schedule.next_run_at =
                next_cron(&schedule.cron, now).unwrap_or(now + Duration::minutes(1));
        }
    }
    state.store.save_schedule(schedule).await?;
    Ok(())
}

async fn tick_loop(
    state: &Arc<AppState>,
    mut record: LoopRecord,
    now: DateTime<Utc>,
) -> anyhow::Result<()> {
    if !record.enabled {
        return Ok(());
    }
    if record.next_attempt_at.is_some_and(|at| at > now) {
        return Ok(());
    }
    account_finished(
        &state.store,
        record.active_session_id,
        &mut record.accounted_session_id,
        &mut record.consecutive_no_progress,
        &mut record.accumulated_cost,
        &mut record.last_result,
    )
    .await?;
    let elapsed = now
        .signed_duration_since(record.started_at)
        .num_seconds()
        .max(0) as u64;
    if let Some(reason) = record.bounds.stop_reason(
        record.runs,
        elapsed,
        record.accumulated_cost,
        record.consecutive_no_progress,
    ) {
        record.enabled = false;
        record.stopped_reason = Some(reason.to_string());
        state.store.save_loop(record).await?;
        return Ok(());
    }
    if session_still_running(&state.store, record.active_session_id).await {
        return Ok(());
    }
    // The first run has no prior session. Later runs wait until the previous
    // one has been accounted for, which `account_finished` just did.
    if record.runs > 0 && record.accounted_session_id != record.active_session_id {
        state.store.save_loop(record).await?;
        return Ok(());
    }
    let request_id = format!("loop:{}:{}", record.id, record.runs);
    let agent = record.agent.clone();
    let input = record.input.clone();
    match admit(
        state,
        &agent,
        input,
        request_id,
        None,
        record.user_id.clone(),
    )
    .await
    {
        Ok(session_id) => {
            record.runs = record.runs.saturating_add(1);
            record.active_session_id = Some(session_id);
            record.next_attempt_at = None;
        }
        Err(error) => {
            tracing::warn!(loop_id = %record.id, %error, "loop admission failed");
            record.next_attempt_at = Some(now + Duration::seconds(30));
        }
    }
    state.store.save_loop(record).await?;
    Ok(())
}

async fn session_still_running(store: &Store, id: Option<Uuid>) -> bool {
    let Some(id) = id else {
        return false;
    };
    store
        .get_session(id)
        .await
        .is_some_and(|session| !session.status.is_terminal())
}

async fn account_finished(
    store: &Store,
    active: Option<Uuid>,
    accounted: &mut Option<Uuid>,
    no_progress: &mut u32,
    cost: &mut f64,
    last_result: &mut Option<Value>,
) -> anyhow::Result<()> {
    let Some(id) = active else {
        return Ok(());
    };
    if *accounted == Some(id) {
        return Ok(());
    }
    let Some(session) = store.get_session(id).await else {
        return Ok(());
    };
    if !session.status.is_terminal() {
        return Ok(());
    }
    let events = store.events_after(id, 0).await?;
    let (progressed, run_cost) = progress_of(&events, last_result.as_ref());
    if progressed {
        *no_progress = 0;
    } else if session.status == SessionStatus::Completed {
        *no_progress = no_progress.saturating_add(1);
    }
    *cost += run_cost;
    if let Some(result) = events
        .iter()
        .rev()
        .find(|event| event.kind == "session.result")
    {
        *last_result = Some(result.data.clone());
    }
    *accounted = Some(id);
    Ok(())
}

fn progress_of(events: &[SessionEvent], previous: Option<&Value>) -> (bool, f64) {
    let Some(result) = events
        .iter()
        .rev()
        .find(|event| event.kind == "session.result")
    else {
        return (false, 0.0);
    };
    if result.data.is_null() {
        return (false, 0.0);
    }
    let cost = result
        .data
        .get("cost")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    if result.data.get("progress") == Some(&Value::Bool(false)) {
        return (false, cost);
    }
    let progressed = previous != Some(&result.data);
    (progressed, cost)
}

pub(crate) async fn admit(
    state: &Arc<AppState>,
    agent: &str,
    input: Value,
    request_id: String,
    parent_session_id: Option<Uuid>,
    user_id: Option<String>,
) -> Result<Uuid, String> {
    let req = CreateSessionRequest {
        agent: agent.to_string(),
        input,
        ttl_seconds: None,
        request_id: Some(request_id),
        start_policy: Default::default(),
        parent_session_id,
        rerun_of: None,
        user_id,
    };
    match app::create_session(State(state.clone()), Json(req)).await {
        Ok((_, Json(view))) => Ok(view.id),
        Err(error) => Err(error.message().to_string()),
    }
}

pub(crate) async fn delegation_allowed(state: &AppState, parent: Uuid) -> Result<(), ApiError> {
    let mut depth = 0usize;
    let mut current = Some(parent);
    while let Some(id) = current {
        depth += 1;
        if depth >= MAX_DELEGATION_DEPTH {
            return Err(ApiError::bad_request("delegation depth exceeded"));
        }
        current = state
            .store
            .get_session(id)
            .await
            .and_then(|session| session.parent_session_id);
    }
    let children = state
        .store
        .list_sessions()
        .await
        .into_iter()
        .filter(|session| {
            session.parent_session_id == Some(parent) && !session.status.is_terminal()
        })
        .count();
    if children >= MAX_CHILDREN {
        return Err(ApiError::too_many(
            "parent session has too many active delegated sessions",
        ));
    }
    Ok(())
}

pub(crate) async fn list_schedules(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({"items": state.store.list_schedules().await}))
}

pub(crate) async fn create_schedule(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateScheduleRequest>,
) -> Result<(StatusCode, Json<ScheduleRecord>), ApiError> {
    let Some(agent) = state.store.get_agent(&req.agent).await else {
        return Err(ApiError::not_found("agent not found"));
    };
    crate::app::check_session_user(&agent, req.user_id.as_deref())?;
    let now = Utc::now();
    let next_run_at = next_cron(&req.cron, now).map_err(ApiError::bad_request)?;
    let record = ScheduleRecord {
        id: Uuid::new_v4(),
        agent: req.agent,
        cron: req.cron,
        input: req.input,
        bounds: req.bounds,
        enabled: true,
        created_at: now,
        started_at: now,
        next_run_at,
        runs: 0,
        consecutive_no_progress: 0,
        accumulated_cost: 0.0,
        active_session_id: None,
        accounted_session_id: None,
        last_result: None,
        stopped_reason: None,
        user_id: req.user_id,
    };
    state
        .store
        .save_schedule(record.clone())
        .await
        .map_err(ApiError::internal)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.schedule.created",
            Some(record.agent.clone()),
            json!({ "schedule_id": record.id, "cron": record.cron, "user_id": record.user_id }),
        )
        .await;
    Ok((StatusCode::CREATED, Json(record)))
}

pub(crate) async fn delete_schedule(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    if !state
        .store
        .delete_schedule(id)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(ApiError::not_found("schedule not found"));
    }
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.schedule.deleted",
            None,
            json!({ "schedule_id": id }),
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn list_webhooks(State(state): State<Arc<AppState>>) -> Json<Value> {
    let items: Vec<WebhookView> = state
        .store
        .list_webhooks()
        .await
        .iter()
        .map(WebhookView::from)
        .collect();
    Json(json!({"items": items}))
}

pub(crate) async fn create_webhook(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateWebhookRequest>,
) -> Result<(StatusCode, Json<CreateWebhookResponse>), ApiError> {
    let Some(agent) = state.store.get_agent(&req.agent).await else {
        return Err(ApiError::not_found("agent not found"));
    };
    crate::app::check_session_user(&agent, req.user_id.as_deref())?;
    let events = clean_events(&req.events).map_err(ApiError::bad_request)?;
    let kind = req.kind.trim().to_ascii_lowercase();
    let senders = match kind.as_str() {
        "" => {
            if !req.senders.is_empty() {
                return Err(ApiError::bad_request(
                    "senders only applies to kind \"email\"",
                ));
            }
            Vec::new()
        }
        "email" => {
            if !events.is_empty() {
                return Err(ApiError::bad_request("an email webhook takes no events"));
            }
            crate::mail::clean_senders(&req.senders).map_err(ApiError::bad_request)?
        }
        other => {
            return Err(ApiError::bad_request(format!(
                "unknown webhook kind '{other}' (only \"email\")"
            )))
        }
    };
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let record = WebhookRecord {
        id: Uuid::new_v4(),
        agent: req.agent,
        secret: secret.clone(),
        input: req.input,
        bounds: req.bounds,
        enabled: true,
        created_at: Utc::now(),
        runs: 0,
        stopped_reason: None,
        user_id: req.user_id,
        events,
        kind,
        senders,
    };
    state
        .store
        .save_webhook(record.clone())
        .await
        .map_err(ApiError::internal)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.webhook.created",
            Some(record.agent.clone()),
            json!({ "webhook_id": record.id, "user_id": record.user_id, "kind": record.kind }),
        )
        .await;
    Ok((
        StatusCode::CREATED,
        Json(CreateWebhookResponse {
            webhook: WebhookView::from(&record),
            secret,
        }),
    ))
}

pub(crate) async fn delete_webhook(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    if !state
        .store
        .delete_webhook(id)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(ApiError::not_found("webhook not found"));
    }
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.webhook.deleted",
            None,
            json!({ "webhook_id": id }),
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn list_loops(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({"items": state.store.list_loops().await}))
}

pub(crate) async fn create_loop(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateLoopRequest>,
) -> Result<(StatusCode, Json<LoopRecord>), ApiError> {
    let Some(agent) = state.store.get_agent(&req.agent).await else {
        return Err(ApiError::not_found("agent not found"));
    };
    crate::app::check_session_user(&agent, req.user_id.as_deref())?;
    if !req.bounds.is_bounded() {
        return Err(ApiError::bad_request(
            "a loop needs max_runs, max_duration_secs, max_cost, or max_no_progress",
        ));
    }
    let now = Utc::now();
    let record = LoopRecord {
        id: Uuid::new_v4(),
        agent: req.agent,
        input: req.input,
        bounds: req.bounds,
        enabled: true,
        created_at: now,
        started_at: now,
        runs: 0,
        consecutive_no_progress: 0,
        accumulated_cost: 0.0,
        active_session_id: None,
        accounted_session_id: None,
        last_result: None,
        stopped_reason: None,
        next_attempt_at: None,
        user_id: req.user_id,
    };
    state
        .store
        .save_loop(record.clone())
        .await
        .map_err(ApiError::internal)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.loop.created",
            Some(record.agent.clone()),
            json!({ "loop_id": record.id, "user_id": record.user_id }),
        )
        .await;
    Ok((StatusCode::CREATED, Json(record)))
}

pub(crate) async fn delete_loop(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    if !state
        .store
        .delete_loop(id)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(ApiError::not_found("loop not found"));
    }
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.loop.deleted",
            None,
            json!({ "loop_id": id }),
        )
        .await;
    Ok(StatusCode::NO_CONTENT)
}

/// Signed ingress. The HMAC is the credential; this route is not behind the
/// bearer token. The body is the session input, merged with the webhook's
/// static input under `webhook`.
pub(crate) async fn webhook_ingress(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    if body.len() > 1024 * 1024 {
        return Err(ApiError::bad_request("webhook body exceeds 1 MiB"));
    }
    let Some(mut webhook) = state.store.get_webhook(id).await else {
        return Err(ApiError::not_found("webhook not found"));
    };
    if !webhook.enabled {
        return Err(ApiError::conflict(
            webhook
                .stopped_reason
                .clone()
                .unwrap_or_else(|| "webhook is disabled".into()),
        ));
    }
    // GitHub signs the raw body with HMAC-SHA256 under the webhook's secret and sends it as `x-hub-signature-256: sha256=<hex>`.
    if !signature_matches(&webhook.secret, &body, signature_header(&headers)) {
        return Err(ApiError::unauthorized("invalid webhook signature"));
    }
    if webhook.kind == "email" {
        return crate::mail::ingest(&state, webhook, &body).await;
    }
    let github = github_event(&headers);
    if let Some(g) = &github {
        // GitHub's setup check, and events this webhook was not asked to run on, are answered 200 so the sender shows them as delivered.
        if g.event == "ping" {
            return Ok((StatusCode::OK, Json(json!({"ok": true, "event": "ping"}))));
        }
        if !event_allowed(&webhook.events, Some(&g.event)) {
            return Ok((
                StatusCode::OK,
                Json(json!({"ignored": true, "event": g.event})),
            ));
        }
    } else if !event_allowed(&webhook.events, None) {
        return Err(ApiError::bad_request(format!(
            "this webhook only runs on the events {}: send the x-github-event header",
            webhook.events.join(", ")
        )));
    }
    let elapsed = Utc::now()
        .signed_duration_since(webhook.created_at)
        .num_seconds()
        .max(0) as u64;
    if let Some(reason) = webhook.bounds.stop_reason(webhook.runs, elapsed, 0.0, 0) {
        webhook.enabled = false;
        webhook.stopped_reason = Some(reason.to_string());
        state
            .store
            .save_webhook(webhook)
            .await
            .map_err(ApiError::internal)?;
        return Err(ApiError::too_many(format!("webhook stopped: {reason}")));
    }
    let parsed: Value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| ApiError::bad_request(format!("webhook body: {e}")))?
    };
    let mut input = webhook.input.clone();
    if input.is_null() {
        input = json!({});
    }
    if let Some(object) = input.as_object_mut() {
        object.insert("body".into(), parsed);
    } else {
        input = json!({"webhook": input, "body": parsed});
    }
    if let Some(g) = &github {
        input["github"] = json!({"event": g.event, "delivery": g.delivery});
    }
    // A redelivery from GitHub carries the same delivery id, so it does not start a second run.
    let idem = headers
        .get("x-zyvor-idempotency-key")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or(github
            .as_ref()
            .and_then(|g| g.delivery.as_deref())
            .filter(|d| !d.is_empty()));
    let request_id = match idem {
        Some(value) => format!("hook:{id}:{value}"),
        None => format!("hook:{id}:{}", Uuid::new_v4().simple()),
    };
    let session_id = admit(
        &state,
        &webhook.agent,
        input,
        request_id,
        None,
        webhook.user_id.clone(),
    )
    .await
    .map_err(ApiError::bad_gateway)?;
    webhook.runs = webhook.runs.saturating_add(1);
    state
        .store
        .save_webhook(webhook)
        .await
        .map_err(ApiError::internal)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"session_id": session_id})),
    ))
}

/// The signature a sender presented: ours, or GitHub's `x-hub-signature-256` (the legacy SHA-1 header is not accepted).
fn signature_header(headers: &HeaderMap) -> &str {
    ["x-zyvor-signature", "x-hub-signature-256"]
        .iter()
        .find_map(|name| headers.get(*name).and_then(|v| v.to_str().ok()))
        .unwrap_or("")
}

struct GithubDelivery {
    event: String,
    delivery: Option<String>,
}

/// The GitHub event and delivery id of a request, when it came from GitHub (it names an event).
fn github_event(headers: &HeaderMap) -> Option<GithubDelivery> {
    let text = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| !v.is_empty() && v.len() <= 100 && v.chars().all(|c| c.is_ascii_graphic()))
            .map(str::to_string)
    };
    Some(GithubDelivery {
        event: text("x-github-event")?,
        delivery: text("x-github-delivery"),
    })
}

/// Does a webhook with this allowed-events list run for `event`? An empty list runs for everything.
fn event_allowed(allowed: &[String], event: Option<&str>) -> bool {
    allowed.is_empty() || event.is_some_and(|e| allowed.iter().any(|a| a == e))
}

/// Event names a webhook may be limited to: lower-case letters, digits and `_`, at most 20 of them.
fn clean_events(events: &[String]) -> Result<Vec<String>, String> {
    if events.len() > 20 {
        return Err("at most 20 events".into());
    }
    let mut out: Vec<String> = Vec::new();
    for e in events {
        let e = e.trim();
        let ok = !e.is_empty()
            && e.len() <= 40
            && e.chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
        if !ok {
            return Err(format!(
                "event '{e}' must be 1 to 40 lower-case letters, digits or _ (for example pull_request)"
            ));
        }
        if !out.iter().any(|x| x == e) {
            out.push(e.to_string());
        }
    }
    Ok(out)
}

pub fn signature_matches(secret: &str, body: &[u8], presented: &str) -> bool {
    let presented = presented
        .strip_prefix("sha256=")
        .unwrap_or(presented)
        .trim();
    let expected = hex::encode(hmac_sha256(secret.as_bytes(), body));
    constant_time_eq(expected.as_bytes(), presented.as_bytes())
}

/// HMAC-SHA256 (RFC 2104), from the RustCrypto `hmac` crate. Any key length is accepted.
pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    use hmac::{Hmac, KeyInit, Mac};
    let mut mac =
        <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("HMAC accepts a key of any length");
    mac.update(message);
    mac.finalize().into_bytes().into()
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

#[derive(Clone, Debug)]
struct CronField {
    bits: u64,
}

pub fn next_cron(expr: &str, after: DateTime<Utc>) -> Result<DateTime<Utc>, String> {
    let fields = parse_cron(expr)?;
    let mut cursor = (after + Duration::minutes(1))
        .with_second(0)
        .and_then(|t| t.with_nanosecond(0))
        .ok_or_else(|| "could not truncate timestamp".to_string())?;
    for _ in 0..(60 * 24 * 366) {
        if cron_matches(&fields, cursor) {
            return Ok(cursor);
        }
        cursor += Duration::minutes(1);
    }
    Err("cron expression has no match in the next year".into())
}

fn parse_cron(expr: &str) -> Result<[CronField; 5], String> {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return Err("cron must have 5 UTC fields: minute hour day month weekday".into());
    }
    let ranges = [(0u32, 59u32), (0, 23), (1, 31), (1, 12), (0, 7)];
    let mut fields = Vec::with_capacity(5);
    for (spec, (min, max)) in parts.iter().zip(ranges) {
        fields.push(CronField {
            bits: field_bits(spec, min, max)?,
        });
    }
    Ok(fields.try_into().expect("five cron fields"))
}

fn field_bits(spec: &str, min: u32, max: u32) -> Result<u64, String> {
    if spec.is_empty() || spec.len() > 64 {
        return Err(format!("invalid cron field '{spec}'"));
    }
    let mut bits = 0u64;
    for part in spec.split(',') {
        let (range, step) = part.split_once('/').unwrap_or((part, "1"));
        let step: u32 = step
            .parse()
            .map_err(|_| format!("invalid cron step in '{spec}'"))?;
        if step == 0 {
            return Err(format!("cron step in '{spec}' must be at least 1"));
        }
        let (start, end) = if range == "*" {
            (min, max)
        } else if let Some((start, end)) = range.split_once('-') {
            (
                parse_bound(start, min, max, spec)?,
                parse_bound(end, min, max, spec)?,
            )
        } else {
            let value = parse_bound(range, min, max, spec)?;
            (value, value)
        };
        if start > end {
            return Err(format!("invalid cron range in '{spec}'"));
        }
        let mut value = start;
        while value <= end {
            bits |= 1u64 << value;
            value = value.saturating_add(step);
        }
    }
    if bits == 0 {
        return Err(format!("cron field '{spec}' matches nothing"));
    }
    Ok(bits)
}

fn parse_bound(raw: &str, min: u32, max: u32, spec: &str) -> Result<u32, String> {
    let value: u32 = raw
        .parse()
        .map_err(|_| format!("invalid cron field '{spec}'"))?;
    if value < min || value > max {
        return Err(format!("cron value {value} is outside {min}-{max}"));
    }
    Ok(value)
}

fn cron_matches(fields: &[CronField; 5], when: DateTime<Utc>) -> bool {
    let minute = when.minute();
    let hour = when.hour();
    let day = when.day();
    let month = when.month();
    let dow = when.weekday().num_days_from_sunday();
    bit(fields[0].bits, minute)
        && bit(fields[1].bits, hour)
        && bit(fields[2].bits, day)
        && bit(fields[3].bits, month)
        && (bit(fields[4].bits, dow) || (dow == 0 && bit(fields[4].bits, 7)))
}

fn bit(bits: u64, value: u32) -> bool {
    value < 64 && bits & (1u64 << value) != 0
}

#[cfg(test)]
mod tests {
    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                v.parse().unwrap(),
            );
        }
        h
    }

    /// GitHub's documented example for `x-hub-signature-256`.
    #[test]
    fn a_github_signature_verifies_under_the_webhook_secret() {
        let h = headers(&[(
            "x-hub-signature-256",
            "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
        )]);
        assert!(signature_matches(
            "It's a Secret to Everybody",
            b"Hello, World!",
            signature_header(&h)
        ));
        assert!(!signature_matches(
            "another secret",
            b"Hello, World!",
            signature_header(&h)
        ));
        assert!(!signature_matches(
            "It's a Secret to Everybody",
            b"Hello, World?",
            signature_header(&h)
        ));
        // our own header still works, and the legacy SHA-1 header is not read
        let ours = headers(&[("x-zyvor-signature", "sha256=abc")]);
        assert_eq!(signature_header(&ours), "sha256=abc");
        let legacy = headers(&[("x-hub-signature", "sha1=abc")]);
        assert_eq!(signature_header(&legacy), "");
    }

    #[test]
    fn the_github_event_and_delivery_come_from_their_headers() {
        let g = github_event(&headers(&[
            ("x-github-event", "pull_request"),
            ("x-github-delivery", "72d3162e-cc78-11e3-81ab-4c9367dc0958"),
        ]))
        .unwrap();
        assert_eq!(g.event, "pull_request");
        assert_eq!(
            g.delivery.as_deref(),
            Some("72d3162e-cc78-11e3-81ab-4c9367dc0958")
        );
        assert!(github_event(&headers(&[("x-github-delivery", "x")])).is_none());
        assert!(github_event(&headers(&[])).is_none());
    }

    #[test]
    fn a_webhook_limited_to_events_runs_only_for_them() {
        let only = vec!["pull_request".to_string(), "issues".to_string()];
        assert!(event_allowed(&[], None));
        assert!(event_allowed(&[], Some("push")));
        assert!(event_allowed(&only, Some("issues")));
        assert!(!event_allowed(&only, Some("push")));
        assert!(!event_allowed(&only, None));
    }

    #[test]
    fn event_names_are_checked_and_deduplicated() {
        let v = |xs: &[&str]| clean_events(&xs.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(
            v(&["issues", " issues ", "pull_request"]).unwrap(),
            ["issues", "pull_request"]
        );
        assert!(v(&[]).unwrap().is_empty());
        for bad in ["", "Push", "a b", "x/y", &"a".repeat(41)] {
            assert!(v(&[bad]).is_err(), "{bad}");
        }
        assert!(clean_events(&vec!["a".to_string(); 21]).is_err());
    }

    /// RFC 4231 test vectors: the HMAC is the standard one, including for a key longer than the block.
    #[test]
    fn hmac_sha256_matches_rfc_4231() {
        let hex = |b: [u8; 32]| hex::encode(b);
        assert_eq!(
            hex(hmac_sha256(
                &crate::fixture::bytes(&[0x0b; 20]),
                b"Hi There"
            )),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
        assert_eq!(
            hex(hmac_sha256(
                &crate::fixture::bytes(b"Jefe"),
                b"what do ya want for nothing?"
            )),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert_eq!(
            hex(hmac_sha256(
                &crate::fixture::bytes(&[0xaa; 131]),
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
        // An empty key is legal too.
        assert_eq!(hmac_sha256(&crate::fixture::bytes(b""), b"x").len(), 32);
    }

    use super::*;
    use crate::model::LoopBounds;

    #[test]
    fn hmac_matches_rfc_4231_case_1() {
        let key = crate::fixture::bytes(&[0x0bu8; 20]);
        let mac = hmac_sha256(&key, b"Hi There");
        assert_eq!(
            hex::encode(mac),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn signature_requires_the_body_mac() {
        let body = br#"{"hello":"world"}"#;
        let secret = crate::fixture::text("secret");
        let other = crate::fixture::text("other");
        let mac = hex::encode(hmac_sha256(secret.as_bytes(), body));
        assert!(signature_matches(&secret, body, &format!("sha256={mac}")));
        assert!(!signature_matches(&secret, body, "sha256=00"));
        assert!(!signature_matches(&other, body, &format!("sha256={mac}")));
    }

    #[test]
    fn cron_next_is_the_following_hour() {
        let after = DateTime::parse_from_rfc3339("2026-01-01T00:30:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let next = next_cron("0 * * * *", after).unwrap();
        assert_eq!(next.to_rfc3339(), "2026-01-01T01:00:00+00:00");
    }

    #[test]
    fn cron_rejects_a_short_expression() {
        assert!(next_cron("* * *", Utc::now()).is_err());
    }

    #[test]
    fn bounds_stop_on_runs_and_cost() {
        let bounds = LoopBounds {
            max_runs: Some(2),
            max_duration_secs: None,
            max_cost: Some(1.5),
            max_no_progress: Some(3),
        };
        assert_eq!(bounds.stop_reason(2, 0, 0.0, 0), Some("max_runs"));
        assert_eq!(bounds.stop_reason(1, 0, 1.5, 0), Some("max_cost"));
        assert_eq!(bounds.stop_reason(1, 0, 0.0, 3), Some("no_progress"));
        assert_eq!(bounds.stop_reason(1, 0, 0.0, 0), None);
        assert!(bounds.is_bounded());
        assert!(!LoopBounds::default().is_bounded());
    }

    async fn journal_kinds(state: &AppState) -> Vec<String> {
        state
            .store
            .audit
            .list(None, 50)
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.action)
            .collect()
    }

    #[tokio::test]
    async fn creating_and_deleting_a_schedule_a_webhook_and_a_loop_are_all_journaled() {
        let (state, session) = crate::egress::ask_tests::state_and_session_cfg(|_| {}).await;
        let agent = session.agent.clone();
        state
            .store
            .deploy_agent(crate::model::DeployAgentRequest {
                name: agent.clone(),
                bundle_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    "export default 1",
                ),
                manifest: crate::egress::ask_tests::manifest(
                    crate::model::EgressMode::Deny,
                    Some(30),
                ),
            })
            .await
            .unwrap();

        let (_, Json(sched)) = create_schedule(
            State(state.clone()),
            Json(CreateScheduleRequest {
                agent: agent.clone(),
                cron: "0 7 * * *".into(),
                input: Value::Null,
                bounds: Default::default(),
                user_id: None,
            }),
        )
        .await
        .unwrap();
        assert!(journal_kinds(&state)
            .await
            .contains(&"merion.schedule.created".to_string()));
        delete_schedule(State(state.clone()), Path(sched.id))
            .await
            .unwrap();
        assert!(journal_kinds(&state)
            .await
            .contains(&"merion.schedule.deleted".to_string()));

        let (_, Json(resp)) = create_webhook(
            State(state.clone()),
            Json(CreateWebhookRequest {
                agent: agent.clone(),
                input: Value::Null,
                bounds: Default::default(),
                user_id: None,
                events: Vec::new(),
                kind: String::new(),
                senders: Vec::new(),
            }),
        )
        .await
        .unwrap();
        assert!(journal_kinds(&state)
            .await
            .contains(&"merion.webhook.created".to_string()));
        delete_webhook(State(state.clone()), Path(resp.webhook.id))
            .await
            .unwrap();
        assert!(journal_kinds(&state)
            .await
            .contains(&"merion.webhook.deleted".to_string()));

        let (_, Json(lp)) = create_loop(
            State(state.clone()),
            Json(CreateLoopRequest {
                agent,
                input: Value::Null,
                bounds: LoopBounds {
                    max_runs: Some(1),
                    ..Default::default()
                },
                user_id: None,
            }),
        )
        .await
        .unwrap();
        assert!(journal_kinds(&state)
            .await
            .contains(&"merion.loop.created".to_string()));
        delete_loop(State(state.clone()), Path(lp.id))
            .await
            .unwrap();
        assert!(journal_kinds(&state)
            .await
            .contains(&"merion.loop.deleted".to_string()));
    }
}

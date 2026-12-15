// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Signed webhooks for run events (docs/merion/design/run-webhooks.md).
//!
//! Off unless `ZYVOR_AGENT_RUN_WEBHOOK` (an `https` URL, or `http` for loopback) and `ZYVOR_AGENT_RUN_WEBHOOK_SECRET`
//! are both set. When a session first reaches a final status (completed, failed, cancelled, expired), one `run.finished`
//! event is POSTed, signed the same way as the approval webhook: `x-zyvor-signature: sha256=<hex HMAC-SHA256>` and
//! `x-zyvor-event: run.finished`. The same webhook also sends `run.started`, `run.hibernated`, `run.resumed`,
//! `run.approval_decided`, `goal.status_changed` and `goal.step_changed` (the event name is also the header value).
//!
//! The body names the run and how it ended, never why: no free-text error, input, output or user. A receiver that wants
//! more asks the operator API. Delivery never blocks the runtime. Each event is written to a spool directory
//! (`<state dir>/run-webhook-spool`) before it is sent and removed once the receiver accepts it. A delivery that fails
//! after its quick retries stays there and is tried again every minute, including after a restart, until the receiver
//! accepts it or the event is a day old. If the spool cannot be written the event is still sent once from memory.

use crate::{
    goals::GoalRecord,
    model::{ApprovalRecord, SessionRecord, SessionStatus},
    notify::{deliver_event, ApprovalWebhook},
};
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{Duration, SystemTime},
};
use tokio::sync::mpsc;

const QUEUE: usize = 256;
const RETRY_DELAYS: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(4)];
const SWEEP_EVERY: Duration = Duration::from_secs(60);
/// An event the receiver has not accepted after this long is dropped, with a warning.
const MAX_AGE: Duration = Duration::from_secs(24 * 3600);

struct Job {
    file: Option<PathBuf>,
    body: Vec<u8>,
}

static QUEUE_TX: OnceLock<mpsc::Sender<Job>> = OnceLock::new();
static SPOOL: OnceLock<PathBuf> = OnceLock::new();

/// The webhook from the environment. `None` when off or unusable (no secret, or an unsafe URL).
pub fn from_env(get: impl Fn(&str) -> Option<String>) -> Option<ApprovalWebhook> {
    let url = get("ZYVOR_AGENT_RUN_WEBHOOK").filter(|s| !s.is_empty())?;
    let secret = get("ZYVOR_AGENT_RUN_WEBHOOK_SECRET").filter(|s| !s.is_empty())?;
    let parsed = url::Url::parse(&url).ok()?;
    let loopback = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    (parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback))
        .then_some(ApprovalWebhook { url, secret })
}

/// Start the sender if the environment asks for it. Call once, inside the Tokio runtime. `spool` is where events wait
/// until the receiver has accepted them.
pub fn init(http: reqwest::Client, spool: PathBuf) {
    let Some(webhook) = from_env(|k| std::env::var(k).ok()) else {
        return;
    };
    let (tx, mut rx) = mpsc::channel::<Job>(QUEUE);
    if QUEUE_TX.set(tx).is_err() {
        return;
    }
    let _ = SPOOL.set(spool.clone());
    if let Err(error) = std::fs::create_dir_all(&spool) {
        tracing::warn!(%error, "run webhook spool unavailable; events are not kept across a restart");
    }
    tracing::info!("run webhook on");
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(SWEEP_EVERY);
        loop {
            tokio::select! {
                // the first tick is immediate, so events left by a previous run go out at start
                _ = tick.tick() => { sweep(&http, &webhook, &spool, &RETRY_DELAYS, MAX_AGE).await; }
                Some(job) = rx.recv() => {
                    match deliver_event(&http, &webhook, event_name(&job.body), &job.body, &RETRY_DELAYS).await {
                        Ok(()) => { if let Some(f) = job.file { let _ = std::fs::remove_file(f); } }
                        Err(error) => tracing::warn!(%error, kept = job.file.is_some(), "run webhook delivery failed"),
                    }
                }
            }
        }
    });
}

/// Try every spooled event, oldest first, removing each the receiver accepts and each older than `max_age`. Returns how
/// many were delivered.
pub async fn sweep(
    http: &reqwest::Client,
    webhook: &ApprovalWebhook,
    dir: &Path,
    retry_delays: &[Duration],
    max_age: Duration,
) -> usize {
    let Ok(read) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut files: Vec<PathBuf> = read
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    files.sort();
    let mut sent = 0;
    for file in files {
        let age = std::fs::metadata(&file)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .unwrap_or_default();
        if age > max_age {
            tracing::warn!(file = %file.display(), "run webhook event dropped: never accepted");
            let _ = std::fs::remove_file(&file);
            continue;
        }
        let Ok(body) = std::fs::read(&file) else {
            continue;
        };
        if deliver_event(http, webhook, event_name(&body), &body, retry_delays)
            .await
            .is_ok()
        {
            let _ = std::fs::remove_file(&file);
            sent += 1;
        }
    }
    sent
}

/// The event a spooled body carries, which is also its `x-zyvor-event` header. Only the names this module writes are
/// accepted; anything else (a damaged or foreign file) goes out as `run.finished`, the original single event.
fn event_name(body: &[u8]) -> &'static str {
    match serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("event").and_then(|e| e.as_str().map(str::to_owned)))
        .as_deref()
    {
        Some("run.started") => "run.started",
        Some("run.hibernated") => "run.hibernated",
        Some("run.resumed") => "run.resumed",
        Some("run.approval_decided") => "run.approval_decided",
        Some("goal.status_changed") => "goal.status_changed",
        Some("goal.step_changed") => "goal.step_changed",
        _ => "run.finished",
    }
}

/// What the receiver gets for a run that started.
pub fn started_payload(s: &SessionRecord) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "event": "run.started",
        "session_id": s.id,
        "agent": s.agent,
        "agent_version": s.agent_version,
        "started_at": s.created_at,
    }))
    .unwrap_or_default()
}

/// What the receiver gets when a run is put to sleep or woken. `event` is `run.hibernated` or `run.resumed`.
pub fn lifecycle_payload(event: &str, s: &SessionRecord) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "event": event,
        "session_id": s.id,
        "agent": s.agent,
        "agent_version": s.agent_version,
        "at": s.updated_at,
    }))
    .unwrap_or_default()
}

/// What the receiver gets when an approval is decided: who asked (the run), what kind, and the outcome. Never the
/// prompt, subject, comment or planned action.
pub fn approval_payload(a: &ApprovalRecord) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "event": "run.approval_decided",
        "approval_id": a.id,
        "session_id": a.session_id,
        "kind": a.kind,
        "status": a.status,
        "decided_at": a.decided_at,
    }))
    .unwrap_or_default()
}

/// Queue the events a status change implies: hibernated (the run reached `Hibernated`) and resumed (it left
/// `Hibernated` for `Running`). A no-op when the webhook is off.
pub fn status_changed(before: SessionStatus, s: &SessionRecord) {
    if before != SessionStatus::Hibernated && s.status == SessionStatus::Hibernated {
        enqueue(s.id, lifecycle_payload("run.hibernated", s));
    } else if before == SessionStatus::Hibernated && s.status == SessionStatus::Running {
        enqueue(s.id, lifecycle_payload("run.resumed", s));
    }
}

/// The events a goal save implies, given the record it replaces: `goal.status_changed` when the goal's status moved
/// and `goal.step_changed` for each plan step already in the old record whose status moved. A new goal or a new step
/// is not a change. Bodies carry ids and statuses only, never titles, details, errors or inputs.
pub fn goal_changes(before: &GoalRecord, after: &GoalRecord) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    if before.status != after.status {
        out.push(
            serde_json::to_vec(&json!({
                "event": "goal.status_changed",
                "goal_id": after.id,
                "agent": after.agent,
                "status": after.status,
                "at": after.updated_at,
            }))
            .unwrap_or_default(),
        );
    }
    for step in &after.plan {
        let Some(old) = before.plan.iter().find(|p| p.id == step.id) else {
            continue;
        };
        if old.status != step.status {
            out.push(
                serde_json::to_vec(&json!({
                    "event": "goal.step_changed",
                    "goal_id": after.id,
                    "agent": after.agent,
                    "step_id": step.id,
                    "status": step.status,
                    "at": after.updated_at,
                }))
                .unwrap_or_default(),
            );
        }
    }
    out
}

/// Queue the goal events for a save. A no-op when the webhook is off.
pub fn goal_saved(before: Option<&GoalRecord>, after: &GoalRecord) {
    if let Some(before) = before {
        for body in goal_changes(before, after) {
            enqueue(after.id, body);
        }
    }
}

/// Queue `run.approval_decided` for an approval that was just approved, denied or expired.
pub fn approval_decided(a: &ApprovalRecord) {
    enqueue(a.session_id, approval_payload(a));
}

/// What the receiver gets for a finished run.
pub fn payload(s: &SessionRecord) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "event": "run.finished",
        "session_id": s.id,
        "agent": s.agent,
        "agent_version": s.agent_version,
        "status": s.status,
        "started_at": s.created_at,
        "finished_at": s.updated_at,
    }))
    .unwrap_or_default()
}

/// Queue the event for a session that has just reached a final status. A no-op when the webhook is off; never blocks.
pub fn finished(s: &SessionRecord) {
    enqueue(s.id, payload(s));
}

/// Queue `run.started` for a session that has just gone from creating to running (a resume from hibernation is not a
/// start). A no-op when the webhook is off.
pub fn started(s: &SessionRecord) {
    enqueue(s.id, started_payload(s));
}

fn enqueue(session: uuid::Uuid, body: Vec<u8>) {
    if let Some(tx) = QUEUE_TX.get() {
        let file = SPOOL.get().and_then(|dir| {
            // unique and sortable: time first, then the session
            static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let name = format!(
                "{:020}-{:06}-{}.json",
                chrono::Utc::now().timestamp_micros(),
                SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 1_000_000,
                session
            );
            let path = dir.join(name);
            std::fs::write(&path, &body).ok().map(|()| path)
        });
        let _ = tx.try_send(Job { file, body });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let m: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k| m.get(k).cloned()
    }

    #[test]
    fn the_new_events_are_named_and_carry_no_free_text() {
        let a: ApprovalRecord = serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::new_v4(),
            "session_id": uuid::Uuid::new_v4(),
            "subject": "secret-host.internal",
            "prompt": "do-not-send",
            "status": "approved",
            "comment": "private note",
            "created_at": chrono::Utc::now(),
            "decided_at": chrono::Utc::now(),
        }))
        .unwrap();
        let body = approval_payload(&a);
        assert_eq!(event_name(&body), "run.approval_decided");
        let text = String::from_utf8_lossy(&body);
        for leaked in ["do-not-send", "secret-host", "private note"] {
            assert!(!text.contains(leaked), "{leaked} leaked");
        }
        assert!(text.contains("\"status\":\"approved\""), "{text}");
        for name in ["run.hibernated", "run.resumed"] {
            assert_eq!(
                event_name(format!("{{\"event\":\"{name}\"}}").as_bytes()),
                name
            );
        }
        assert_eq!(event_name(b"garbage"), "run.finished");
    }

    #[test]
    fn a_goal_save_reports_status_moves_only_and_no_titles() {
        let goal = |status: &str, step: &str| -> GoalRecord {
            serde_json::from_value(serde_json::json!({
                "id": uuid::Uuid::nil(), "title": "private title", "agent": "a",
                "status": status, "created_at": chrono::Utc::now(), "updated_at": chrono::Utc::now(),
                "plan": [{"id": "s1", "title": "secret step", "status": step, "detail": "private"}],
            }))
            .unwrap()
        };
        let before = goal("open", "pending");
        assert!(
            goal_changes(&before, &before).is_empty(),
            "a no-op save sends nothing"
        );
        let events = goal_changes(&before, &goal("done", "done"));
        let names: Vec<_> = events.iter().map(|b| event_name(b)).collect();
        assert_eq!(names, ["goal.status_changed", "goal.step_changed"]);
        for body in &events {
            let text = String::from_utf8_lossy(body);
            for leaked in ["private", "secret step"] {
                assert!(!text.contains(leaked), "{leaked} leaked");
            }
        }
    }

    #[test]
    fn it_needs_a_secret_and_a_safe_url() {
        let s = ("ZYVOR_AGENT_RUN_WEBHOOK_SECRET", "k");
        assert!(from_env(env(&[
            ("ZYVOR_AGENT_RUN_WEBHOOK", "https://hooks.example.com/x"),
            s
        ]))
        .is_some());
        assert!(from_env(env(&[
            ("ZYVOR_AGENT_RUN_WEBHOOK", "http://127.0.0.1:9/x"),
            s
        ]))
        .is_some());
        assert!(from_env(env(&[
            ("ZYVOR_AGENT_RUN_WEBHOOK", "http://hooks.example.com/x"),
            s
        ]))
        .is_none());
        assert!(from_env(env(&[(
            "ZYVOR_AGENT_RUN_WEBHOOK",
            "https://hooks.example.com/x"
        )]))
        .is_none());
        assert!(from_env(env(&[])).is_none());
    }

    #[tokio::test]
    async fn a_finished_run_is_posted_once_signed_and_without_free_text() {
        use crate::model::SessionStatus;
        type Seen = std::sync::Arc<std::sync::Mutex<Vec<(String, String, Vec<u8>)>>>;
        let seen: Seen = Default::default();
        let sink = seen.clone();
        let app = axum::Router::new().route(
            "/hook",
            axum::routing::post(move |h: axum::http::HeaderMap, body: axum::body::Bytes| {
                let sink = sink.clone();
                async move {
                    let g = |n: &str| {
                        h.get(n)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string()
                    };
                    sink.lock().unwrap().push((
                        g("x-zyvor-event"),
                        g("x-zyvor-signature"),
                        body.to_vec(),
                    ));
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        std::env::set_var(
            "ZYVOR_AGENT_RUN_WEBHOOK",
            format!("http://127.0.0.1:{port}/hook"),
        );
        std::env::set_var("ZYVOR_AGENT_RUN_WEBHOOK_SECRET", "whsec");
        let spool = tempfile::tempdir().unwrap();
        init(reqwest::Client::new(), spool.path().to_path_buf());

        let state = crate::goals::tests::test_state().await;
        let mut record: SessionRecord = serde_json::from_value(json!({
            "id": uuid::Uuid::new_v4(), "agent": "a", "agent_version": "1", "sandbox_id": uuid::Uuid::nil(),
            "status": "running", "input": {"secret": "do-not-send"}, "created_at": chrono::Utc::now(),
            "updated_at": chrono::Utc::now(), "last_event_seq": 0, "guest_event_cursor": 0,
            "capability_token": "t", "user_id": "ana",
        }))
        .unwrap();
        record.error = Some("boom: token=abc".into());
        state.store.save_session(record.clone()).await.unwrap();
        state
            .store
            .update_session(record.id, |s| s.status = SessionStatus::Completed)
            .await
            .unwrap();
        // already final: a second update is not a second event
        state
            .store
            .update_session(record.id, |s| s.status = SessionStatus::Failed)
            .await
            .unwrap();
        // a session that starts: creating -> running is one run.started; sleeping and waking are their own events
        let mut starter = record.clone();
        starter.id = uuid::Uuid::new_v4();
        starter.status = SessionStatus::Creating;
        state.store.save_session(starter.clone()).await.unwrap();
        for next in [
            SessionStatus::Running,
            SessionStatus::Hibernated,
            SessionStatus::Running,
        ] {
            state
                .store
                .update_session(starter.id, |s| s.status = next)
                .await
                .unwrap();
        }
        tokio::time::sleep(Duration::from_millis(500)).await;

        let started: Vec<_> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, _, b)| String::from_utf8_lossy(b).contains(&starter.id.to_string()))
            .cloned()
            .collect();
        let names: Vec<&str> = started.iter().map(|e| e.0.as_str()).collect();
        assert_eq!(
            names,
            ["run.started", "run.hibernated", "run.resumed"],
            "one start; a resume is run.resumed, never a second start"
        );
        assert!(String::from_utf8_lossy(&started[0].2).contains("\"event\":\"run.started\""));
        assert!(!String::from_utf8_lossy(&started[0].2).contains("do-not-send"));

        let mine: Vec<_> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, _, b)| String::from_utf8_lossy(b).contains(&record.id.to_string()))
            .cloned()
            .collect();
        assert_eq!(mine.len(), 1, "exactly one event for the run");
        let (event, signature, body) = &mine[0];
        assert_eq!(event, "run.finished");
        let want = hex::encode(crate::schedules::hmac_sha256(
            crate::fixture::bytes(b"whsec").as_slice(),
            body,
        ));
        assert_eq!(signature, &format!("sha256={want}"));
        let text = String::from_utf8_lossy(body);
        for leaked in ["do-not-send", "token=abc", "ana"] {
            assert!(!text.contains(leaked), "{leaked} leaked");
        }
        assert!(text.contains("\"status\":\"completed\""), "{text}");
    }

    #[tokio::test]
    async fn a_waiting_event_survives_a_restart_and_goes_out_once_the_receiver_is_back() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        let hits = Arc::new(AtomicUsize::new(0));
        let up = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (h, u) = (hits.clone(), up.clone());
        let app = axum::Router::new().route(
            "/hook",
            axum::routing::post(move || {
                let (h, u) = (h.clone(), u.clone());
                async move {
                    h.fetch_add(1, Ordering::SeqCst);
                    if u.load(Ordering::SeqCst) {
                        axum::http::StatusCode::OK
                    } else {
                        axum::http::StatusCode::SERVICE_UNAVAILABLE
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let hook = ApprovalWebhook {
            url: format!("http://127.0.0.1:{port}/hook"),
            secret: "k".into(),
        };
        let dir = tempfile::tempdir().unwrap();
        let http = reqwest::Client::new();
        std::fs::write(dir.path().join("00000000000000000001-a.json"), b"{\"n\":1}").unwrap();
        std::fs::write(dir.path().join("00000000000000000002-b.json"), b"{\"n\":2}").unwrap();
        std::fs::write(dir.path().join("notes.txt"), b"not an event").unwrap();

        // receiver down: nothing is accepted, nothing is lost
        assert_eq!(sweep(&http, &hook, dir.path(), &[], MAX_AGE).await, 0);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 3);

        // receiver back: both go out and only they are removed
        up.store(true, Ordering::SeqCst);
        assert_eq!(sweep(&http, &hook, dir.path(), &[], MAX_AGE).await, 2);
        let left: Vec<_> = std::fs::read_dir(dir.path()).unwrap().flatten().collect();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].file_name(), "notes.txt");

        // an event nobody accepted for too long is dropped, not retried forever
        up.store(false, Ordering::SeqCst);
        std::fs::write(dir.path().join("00000000000000000003-c.json"), b"{}").unwrap();
        let before = hits.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            sweep(&http, &hook, dir.path(), &[], Duration::from_millis(10)).await,
            0
        );
        assert_eq!(
            hits.load(Ordering::SeqCst),
            before,
            "an expired event is not sent"
        );
        assert!(!dir.path().join("00000000000000000003-c.json").exists());
    }

    #[test]
    fn a_spooled_body_names_its_own_event() {
        assert_eq!(event_name(br#"{"event":"run.started"}"#), "run.started");
        assert_eq!(event_name(br#"{"event":"run.finished"}"#), "run.finished");
        // damaged, foreign or unknown: the original single event, never an attacker-chosen header value
        assert_eq!(event_name(b"not json"), "run.finished");
        assert_eq!(event_name(br#"{"event":"x\r\ny: z"}"#), "run.finished");
    }
}

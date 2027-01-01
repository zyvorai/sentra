// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! FluxVM is a stub here: these tests cover what the runtime does with the counters, not the kernel side.

use super::*;
use crate::{audit::AuditEntry, goals::tests::test_state_with_fluxvm};
use axum::{http::StatusCode, response::IntoResponse, Json};

/// What the stub answers for drop reasons; `None` is a host that cannot read them.
type Reply = Arc<Mutex<Option<Vec<Value>>>>;

async fn harness() -> (Arc<AppState>, Reply, SessionRecord) {
    let reply: Reply = Arc::new(Mutex::new(Some(Vec::new())));
    let served = reply.clone();
    let app = axum::Router::new().fallback(move |req: axum::extract::Request| {
        let served = served.clone();
        async move {
            if !req.uri().path().ends_with("/network/drop-reasons") {
                return Json(json!({})).into_response();
            }
            match served.lock().unwrap().clone() {
                Some(items) => Json(json!({"items": items})).into_response(),
                None => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "FluxVM eBPF map is not pinned",
                )
                    .into_response(),
            }
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let state = test_state_with_fluxvm(&format!("http://{addr}")).await;
    state.net_watch.set_interval(30);
    let session: SessionRecord = serde_json::from_value(json!({
        "id": Uuid::new_v4(),
        "agent": "csv-clean",
        "agent_version": "demo",
        "sandbox_id": Uuid::new_v4(),
        "status": "running",
        "input": {},
        "created_at": "2026-12-30T00:00:00Z",
        "updated_at": "2026-12-30T00:00:00Z",
        "capability_token": "t",
        "last_event_seq": 0,
        "guest_event_cursor": 0,
    }))
    .unwrap();
    (state, reply, session)
}

fn record(destination: &str, source_port: u16, packets: u64) -> Value {
    json!({
        "source": "10.0.0.2",
        "source_port": source_port,
        "destination": destination,
        "destination_port": 53,
        "protocol": 17,
        "reason": "udp-deny",
        "action": "drop",
        "packets": packets,
    })
}

async fn journal(state: &AppState, session: &SessionRecord) -> Vec<AuditEntry> {
    state
        .store
        .audit
        .list(Some(session.id), usize::MAX)
        .await
        .unwrap()
}

fn drops(rows: &[AuditEntry]) -> Vec<&Value> {
    rows.iter()
        .filter(|e| e.action == "net.drop")
        .map(|e| &e.detail)
        .collect()
}

#[tokio::test]
async fn journals_only_what_is_new_and_adds_source_ports_together() {
    let (state, reply, session) = harness().await;
    *reply.lock().unwrap() = Some(vec![record("8.8.8.8", 1000, 2), record("8.8.8.8", 1001, 3)]);
    read(&state, &session).await;
    read(&state, &session).await;
    let rows = journal(&state, &session).await;
    assert_eq!(rows[0].action, "net.coverage");
    assert_eq!(rows[0].detail["state"], "started");
    assert_eq!(rows.len(), 2, "an unchanged counter adds nothing");
    let d = drops(&rows);
    assert_eq!(d[0]["destination"], "8.8.8.8");
    assert_eq!(d[0]["protocol"], "udp");
    assert_eq!(d[0]["port"], 53);
    assert_eq!(d[0]["packets"], 5);
    assert_eq!(d[0]["observed"], "host");
    assert!(rows[1].subject.is_none());

    *reply.lock().unwrap() = Some(vec![record("8.8.8.8", 1000, 6), record("8.8.8.8", 1001, 1)]);
    read(&state, &session).await;
    // 4 more on the first port; the second went backwards, so it started again.
    let rows = journal(&state, &session).await;
    assert_eq!(drops(&rows)[1]["packets"], 5);
}

#[tokio::test]
async fn not_being_able_to_read_is_not_the_same_as_no_drops() {
    let (state, reply, session) = harness().await;
    *reply.lock().unwrap() = None;
    read(&state, &session).await;
    read(&state, &session).await;
    let rows = journal(&state, &session).await;
    assert_eq!(rows.len(), 1, "one row per change, not per read");
    assert_eq!(rows[0].phase, AuditPhase::Failed);
    assert_eq!(rows[0].detail["state"], "failed");

    *reply.lock().unwrap() = Some(Vec::new());
    read(&state, &session).await;
    stopped(&state, session.id).await;
    stopped(&state, session.id).await;
    let rows = journal(&state, &session).await;
    let states: Vec<_> = rows.iter().map(|e| e.detail["state"].clone()).collect();
    assert_eq!(states, ["failed", "started", "stopped"]);
    assert_eq!(rows[2].detail["last_read_ok"], true);
}

#[tokio::test]
async fn rows_are_capped_per_read_and_per_session() {
    let (state, reply, session) = harness().await;
    for round in 1..=13u64 {
        let many = (0..30)
            .map(|i| record(&format!("10.1.{i}.1"), 1000, round * 10))
            .collect();
        *reply.lock().unwrap() = Some(many);
        read(&state, &session).await;
    }
    stopped(&state, session.id).await;
    let rows = journal(&state, &session).await;
    let d = drops(&rows);
    let destinations = d.iter().filter(|r| r["overflow"] != true).count();
    assert_eq!(destinations, MAX_ROWS_PER_SESSION);
    // Ten full reads reach the limit, one row says so, and the rest arrives as one total at the end.
    let overflow = d.iter().filter(|r| r["overflow"] == true).count();
    assert_eq!(overflow, 9 + 1 + 1);
    assert_eq!(d.len(), MAX_ROWS_PER_SESSION + overflow);
    let total: u64 = d.iter().map(|r| r["packets"].as_u64().unwrap()).sum();
    assert_eq!(total, 30 * 13 * 10, "no packet is lost from the totals");
}

#[tokio::test]
async fn off_by_default_and_skips_a_released_sandbox() {
    let (state, reply, mut session) = harness().await;
    *reply.lock().unwrap() = Some(vec![record("8.8.8.8", 1, 1)]);
    state.net_watch.set_interval(0);
    read(&state, &session).await;
    state.net_watch.set_interval(30);
    session.sandbox_released = true;
    read(&state, &session).await;
    // Not a use-case cell, and no agent record says it is confined.
    session.sandbox_released = false;
    session.agent_version = "v1".into();
    read(&state, &session).await;
    stopped(&state, session.id).await;
    assert!(journal(&state, &session).await.is_empty());
}

#[tokio::test]
async fn deleting_a_session_keeps_the_drops_in_the_journal() {
    use tower::ServiceExt;
    let (state, reply, session) = harness().await;
    state.store.save_session(session.clone()).await.unwrap();
    *reply.lock().unwrap() = Some(vec![record("169.254.169.254", 1, 3)]);
    let response = crate::app::public_router(state.clone())
        .oneshot(
            axum::http::Request::delete(format!("/v1/sessions/{}", session.id))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let rows = journal(&state, &session).await;
    assert_eq!(drops(&rows)[0]["destination"], "169.254.169.254");
    assert_eq!(rows.last().unwrap().detail["state"], "stopped");
}

// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! The gate end to end: real deploys and eval sessions against a fake FluxVM, whose guest stands in for the model. The
//! deployed bundle is the fake model's script: its JSON is the `session.result` of every run of that version.

use super::*;
use crate::model::EgressMode;
use axum::{
    extract::Path as UrlPath,
    routing::{get, post},
    Router,
};
use base64::Engine;
use std::collections::HashMap;

type Guests = Arc<std::sync::Mutex<HashMap<Uuid, Value>>>;

/// A file with a JSON `answer` is the guest's script. A skill's `SKILL.md` carrying one wins over the bundle's.
pub(crate) async fn fake_fluxvm() -> String {
    let guests: Guests = Default::default();
    let write = guests.clone();
    let events = guests.clone();
    let app = Router::new()
        .route(
            "/v1/sandboxes",
            post(|| async { Json(json!({"id": Uuid::new_v4()})) }),
        )
        .route("/v1/vms/{id}", axum::routing::delete(|| async {}))
        .route(
            "/v1/vms/{id}/agent/ping",
            post(|| async { Json(json!({})) }),
        )
        .route(
            "/v1/sandboxes/{id}/process",
            post(|| async { Json(json!({"exit_code": 0, "stdout": "", "stderr": ""})) }),
        )
        .route(
            "/v1/sandboxes/{id}/fs/write",
            post(move |UrlPath(id): UrlPath<Uuid>, Json(body): Json<Value>| {
                let guests = write.clone();
                async move {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(body["content_base64"].as_str().unwrap_or_default())
                        .unwrap_or_default();
                    if let Ok(script) = serde_json::from_slice::<Value>(&bytes) {
                        if script.get("answer").is_some() {
                            let skill = body.to_string().contains("SKILL.md");
                            let mut guests = guests.lock().unwrap();
                            let held = guests.get(&id).is_some_and(|s| s["skill"] == true);
                            if skill {
                                let mut script = script;
                                script["skill"] = json!(true);
                                guests.insert(id, script);
                            } else if !held {
                                guests.insert(id, script);
                            }
                        }
                    }
                    Json(json!({}))
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/http/{port}/health",
            get(|| async { Json(json!({"ok": true})) }),
        )
        .route(
            "/v1/sandboxes/{id}/http/{port}/run",
            post(|| async { Json(json!({})) }),
        )
        .route(
            "/v1/sandboxes/{id}/http/{port}/events",
            get(move |UrlPath((id, _port)): UrlPath<(Uuid, u16)>| {
                let guests = events.clone();
                async move {
                    let items = match guests.lock().unwrap().get(&id) {
                        Some(script) => {
                            json!([{"seq": 1, "kind": "session.result", "data": script, "timestamp": "t"}])
                        }
                        None => json!([]),
                    };
                    Json(json!({"items": items}))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

async fn setup() -> Arc<AppState> {
    let url = fake_fluxvm().await;
    let mut state = crate::goals::tests::test_state_with_fluxvm(&url).await;
    Arc::get_mut(&mut state)
        .unwrap()
        .config
        .egress_advertise_host = Some("127.0.0.1".into());
    tokio::spawn(app::sync_loop(state.clone()));
    state
}

async fn ship(state: &Arc<AppState>, answer: &str, cost: f64) -> AgentRecord {
    let bundle = json!({"answer": answer, "cost": cost}).to_string();
    deploy(
        state,
        DeployAgentRequest {
            name: "bot".into(),
            bundle_base64: base64::engine::general_purpose::STANDARD.encode(bundle),
            manifest: crate::egress::ask_tests::manifest(EgressMode::Deny, Some(30)),
        },
    )
    .await
    .unwrap_or_else(|e| panic!("{}", e.message()))
}

async fn golden(state: &Arc<AppState>, gate: EvalGate) -> EvalSet {
    let set: EvalSet = serde_json::from_value(json!({
        "id": Uuid::new_v4(), "name": "golden", "agent": "bot", "created_at": Utc::now(), "gate": gate,
        "cases": [{"name": "sum", "input": {}, "checks": [{"kind": "completed"}, {"kind": "contains", "text": "42"}]}],
    }))
    .unwrap();
    state.store.save_eval(set.clone()).await.unwrap();
    set
}

async fn settled(state: &Arc<AppState>, version: &str) -> Release {
    for _ in 0..600 {
        if let Some(r) = state.store.releases.get("bot", version).await {
            if r.state != ReleaseState::Evaluating {
                return r;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    for s in state.store.list_sessions().await {
        let ev = state.store.events_after(s.id, 0).await.unwrap_or_default();
        eprintln!(
            "{} {:?} {:?} {:?}",
            s.agent_version,
            s.status,
            s.error,
            ev.iter().map(|e| (&e.kind, &e.data)).collect::<Vec<_>>()
        );
    }
    panic!("the release never settled");
}

async fn live(state: &Arc<AppState>) -> String {
    state.store.get_agent("bot").await.unwrap().version
}

const GATE: EvalGate = EvalGate {
    max_drop: 10.0,
    max_cost_increase: Some(50.0),
    rollback: false,
    max_cost_per_pass_increase: None,
};

#[tokio::test]
async fn a_version_that_answers_worse_is_held_and_a_good_one_goes_live() {
    let state = setup().await;
    let v1 = ship(&state, "it is 42", 0.01).await;
    assert_eq!(live(&state).await, v1.version, "the first deploy goes live");
    golden(&state, GATE).await;

    let bad = ship(&state, "no idea", 0.01).await;
    assert_eq!(live(&state).await, v1.version, "not live while unscored");
    let r = settled(&state, &bad.version).await;
    assert_eq!(r.state, ReleaseState::Held, "{:?}", r.reason);
    assert!(r
        .reason
        .unwrap()
        .contains("pass rate drops from 100% to 0%"));
    assert_eq!(live(&state).await, v1.version);
    assert!(check_promotable(&state, "bot", &bad.version).await.is_err());
    let audit = state.store.audit.list(None, usize::MAX).await.unwrap();
    assert!(audit.iter().any(|a| a.action == "agent.release_held"));

    let good = ship(&state, "the answer is 42", 0.012).await;
    let r = settled(&state, &good.version).await;
    assert_eq!(r.state, ReleaseState::Released, "{:?}", r.reason);
    assert_eq!(live(&state).await, good.version);
    assert!(check_promotable(&state, "bot", &v1.version).await.is_ok());
}

#[tokio::test]
async fn a_version_that_costs_too_much_more_is_held() {
    let state = setup().await;
    let v1 = ship(&state, "42", 0.01).await;
    golden(&state, GATE).await;
    let dear = ship(&state, "42!", 0.04).await;
    let r = settled(&state, &dear.version).await;
    assert_eq!(r.state, ReleaseState::Held);
    assert!(r.reason.unwrap().contains("rises 300%"));
    assert_eq!(live(&state).await, v1.version);

    // An admin who overrides chooses the version, and it stops being held.
    state.store.releases.choose("bot", &dear.version).await;
    assert!(check_promotable(&state, "bot", &dear.version).await.is_ok());
}

/// A finished run of the live version in which the one case failed, as a nightly run would record it.
async fn bad_run(state: &Arc<AppState>, set: &EvalSet, version: &str) -> EvalRun {
    let run: EvalRun = serde_json::from_value(json!({
        "id": Uuid::new_v4(), "eval_id": set.id, "agent": "bot", "agent_version": version, "status": "done",
        "started_at": Utc::now(), "total": 1,
        "results": [{"name": "sum", "passed": false, "session_id": null, "cost": 0.01, "checks": []}],
    }))
    .unwrap();
    state.store.save_eval_run(run.clone()).await.unwrap();
    run
}

async fn actions(state: &Arc<AppState>) -> Vec<String> {
    let audit = state.store.audit.list(None, usize::MAX).await.unwrap();
    audit.into_iter().map(|a| a.action).collect()
}

#[tokio::test]
async fn a_live_version_that_regresses_is_reported_and_rolled_back_only_when_asked() {
    let state = setup().await;
    let v1 = ship(&state, "it is 42", 0.01).await;
    let mut set = golden(&state, GATE).await;
    let v2 = ship(&state, "42", 0.01).await;
    assert_eq!(
        settled(&state, &v2.version).await.state,
        ReleaseState::Released
    );

    let run = bad_run(&state, &set, &v2.version).await;
    check_live(&state, &run).await;
    assert_eq!(live(&state).await, v2.version, "an alert only");
    assert!(actions(&state)
        .await
        .iter()
        .any(|a| a == "agent.live_regressed"));

    set.gate = Some(EvalGate {
        rollback: true,
        ..GATE
    });
    state.store.save_eval(set.clone()).await.unwrap();
    // A run of other cases is no evidence.
    let mut stale = run.clone();
    stale.revision = 2;
    check_live(&state, &stale).await;
    assert_eq!(live(&state).await, v2.version);

    check_live(&state, &run).await;
    assert_eq!(live(&state).await, v1.version);
    let r = state.store.releases.get("bot", &v2.version).await.unwrap();
    assert_eq!(r.state, ReleaseState::Held);
    assert!(r.reason.unwrap().starts_with("rolled back:"));
    assert!(check_promotable(&state, "bot", &v2.version).await.is_err());
    assert!(actions(&state)
        .await
        .iter()
        .any(|a| a == "agent.release_rolled_back"));
}

#[tokio::test]
async fn what_an_admin_made_live_is_not_rolled_back() {
    let state = setup().await;
    ship(&state, "it is 42", 0.01).await;
    let set = golden(
        &state,
        EvalGate {
            rollback: true,
            ..GATE
        },
    )
    .await;
    let bad = ship(&state, "no idea", 0.01).await;
    assert_eq!(
        settled(&state, &bad.version).await.state,
        ReleaseState::Held
    );
    state.store.releases.choose("bot", &bad.version).await;
    state
        .store
        .promote_agent("bot", &bad.version)
        .await
        .unwrap();

    let run = bad_run(&state, &set, &bad.version).await;
    check_live(&state, &run).await;
    assert_eq!(live(&state).await, bad.version);
    assert!(actions(&state)
        .await
        .iter()
        .any(|a| a == "agent.live_regressed"));
}

#[tokio::test]
async fn replacing_the_cases_needs_the_current_revision() {
    use axum::{extract::State as S, Json};
    let state = setup().await;
    ship(&state, "42", 0.0).await;
    let set = golden(&state, GATE).await;
    let patch = |body: Value| {
        crate::evals::patch_eval(
            S(state.clone()),
            UrlPath(set.id),
            Json(serde_json::from_value(body).unwrap()),
        )
    };
    let cases = json!([{"name": "new", "input": {}, "checks": [{"kind": "completed"}]}]);
    for body in [
        json!({"cases": cases}),
        json!({"cases": cases, "revision": 7}),
    ] {
        assert_eq!(
            patch(body).await.unwrap_err().status(),
            axum::http::StatusCode::CONFLICT
        );
    }
    let Json(changed) = patch(json!({"cases": cases, "revision": 1})).await.unwrap();
    assert_eq!((changed.revision, changed.cases.len()), (2, 1));
    assert!(actions(&state)
        .await
        .iter()
        .any(|a| a == "eval.cases_changed"));
}

#[tokio::test]
async fn without_a_golden_set_a_deploy_goes_live_at_once() {
    let state = setup().await;
    ship(&state, "42", 0.0).await;
    let v2 = ship(&state, "nonsense", 0.0).await;
    assert_eq!(live(&state).await, v2.version);
    assert!(state.store.releases.latest("bot").await.is_none());
}

#[tokio::test]
async fn a_restart_holds_what_was_still_being_scored() {
    let dir = tempfile::tempdir().unwrap();
    let store = ReleaseStore::open(dir.path()).await.unwrap();
    store
        .begin(Release {
            id: Uuid::new_v4(),
            agent: "bot".into(),
            version: "v2".into(),
            baseline_version: "v1".into(),
            state: ReleaseState::Evaluating,
            started_at: Utc::now(),
            finished_at: None,
            reason: None,
            evals: vec![],
        })
        .await
        .unwrap();
    let reopened = ReleaseStore::open(dir.path()).await.unwrap();
    let r = reopened.get("bot", "v2").await.unwrap();
    assert_eq!(r.state, ReleaseState::Held);
}

#[test]
fn a_case_that_did_not_run_holds_the_version_whatever_the_limit() {
    let base = Score {
        passed: 10,
        total: 10,
        errors: 0,
        quality: 100.0,
        cost: 0.0,
    };
    let loose = EvalGate {
        max_drop: 100.0,
        max_cost_increase: None,
        rollback: false,
        max_cost_per_pass_increase: None,
    };
    assert!(regression(&loose, &base, &base).is_none());
    let broken = Score {
        passed: 9,
        errors: 1,
        quality: 90.0,
        ..base
    };
    assert!(regression(&loose, &base, &broken)
        .unwrap()
        .contains("could not run"));
}

async fn call(app: &Router, method: &str, path: &str, body: Value) -> (u16, Value) {
    use tower::ServiceExt;
    let req = axum::http::Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(body.to_string()))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status().as_u16();
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn over_http_a_held_version_answers_202_and_needs_an_override_to_go_live() {
    let state = setup().await;
    let v1 = ship(&state, "42", 0.01).await;
    let set = golden(&state, GATE).await;
    let api = app::public_router(state.clone());

    let bundle = json!({"answer": "no idea", "cost": 0.01}).to_string();
    let manifest = crate::egress::ask_tests::manifest(EgressMode::Deny, Some(30));
    let body = json!({
        "name": "bot", "manifest": manifest,
        "bundle_base64": base64::engine::general_purpose::STANDARD.encode(bundle),
    });
    let (status, record) = call(&api, "POST", "/v1/agents", body).await;
    assert_eq!(status, 202, "{record}");
    let bad = record["version"].as_str().unwrap().to_string();
    settled(&state, &bad).await;

    let (status, release) = call(&api, "GET", "/v1/agents/bot/release", json!(null)).await;
    assert_eq!(status, 200);
    assert_eq!(release["state"], "held");
    assert_eq!(release["live_version"], json!(v1.version));
    assert_eq!(release["evals"][0]["candidate"]["quality"], 0.0);

    let promote = "/v1/agents/bot/promote";
    let (status, _) = call(&api, "POST", promote, json!({"version": bad})).await;
    assert_eq!(status, 409);
    let canary = json!({"version": bad, "percent": 10});
    let (status, _) = call(&api, "POST", "/v1/agents/bot/canary", canary).await;
    assert_eq!(status, 409);
    let forced = json!({"version": bad, "override_gate": true});
    let (status, _) = call(&api, "POST", promote, forced).await;
    assert_eq!(status, 200);
    assert_eq!(live(&state).await, bad);

    // Turning nightly on leaves the gate alone; `null` removes it.
    let path = format!("/v1/evals/{}", set.id);
    let (_, patched) = call(&api, "PATCH", &path, json!({"nightly": true})).await;
    assert_eq!(patched["gate"]["max_drop"], 10.0);
    let (_, patched) = call(&api, "PATCH", &path, json!({"gate": null})).await;
    assert_eq!(
        (&patched["gate"], &patched["nightly"]),
        (&Value::Null, &json!(true))
    );
    let (status, _) = call(&api, "PATCH", &path, json!({"gate": {"max_drop": 200}})).await;
    assert_eq!(status, 400);
}

#[test]
fn cost_per_passed_case_weighs_cost_against_quality() {
    let at = |passed: usize, cost: f64| Score {
        passed,
        total: 4,
        errors: 0,
        quality: passed as f64 * 25.0,
        cost,
    };
    assert_eq!(at(2, 0.01).cost_per_pass(), Some(0.02));
    assert_eq!(at(0, 0.01).cost_per_pass(), None);
    assert_eq!(at(2, 0.0).cost_per_pass(), None);

    let gate = EvalGate {
        max_drop: 100.0,
        max_cost_increase: None,
        max_cost_per_pass_increase: Some(10.0),
        ..GATE
    };
    // Twice the price for twice the passes is no worse.
    assert_eq!(regression(&gate, &at(2, 0.01), &at(4, 0.02)), None);
    // The same price for half the passes is.
    assert!(regression(&gate, &at(4, 0.01), &at(2, 0.01))
        .unwrap()
        .contains("cost per passed case rises 100%"));
    assert!(regression(&gate, &at(4, 0.01), &at(0, 0.01))
        .unwrap()
        .contains("passes no case"));
    // Nothing to compare with, or no price.
    assert_eq!(regression(&gate, &at(0, 0.01), &at(4, 0.02)), None);
    assert_eq!(regression(&gate, &at(4, 0.01), &at(2, 0.0)), None);
    assert!(EvalGate {
        max_cost_per_pass_increase: Some(-1.0),
        ..gate
    }
    .validate()
    .is_err());
}

#[tokio::test]
async fn earlier_cases_are_kept_bounded_and_go_with_the_set() {
    let state = setup().await;
    ship(&state, "42", 0.01).await;
    let set = golden(&state, GATE).await;
    let app = app::public_router(state.clone());
    let path = format!("/v1/evals/{}", set.id);
    let history = format!("{path}/revisions");
    assert_eq!(
        call(&app, "GET", &history, Value::Null).await.1["items"],
        json!([])
    );
    for n in 1..=(evals::KEPT_REVISIONS as u32 + 2) {
        let cases =
            json!([{"name": format!("case {n}"), "input": {}, "checks": [{"kind": "completed"}]}]);
        let (status, body) = call(
            &app,
            "PATCH",
            &path,
            json!({"cases": cases, "revision": n, "nightly": true}),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["nightly"], true);
    }
    let items = call(&app, "GET", &history, Value::Null).await.1["items"].clone();
    let items = items.as_array().unwrap();
    assert_eq!(items.len(), evals::KEPT_REVISIONS);
    assert_eq!(items[0]["revision"], evals::KEPT_REVISIONS as u32 + 2);
    assert_eq!(items[0]["cases"][0]["name"], "case 21");
    assert_eq!(items.last().unwrap()["revision"], 3);
    // A refused change leaves no trace.
    let (status, _) = call(
        &app,
        "PATCH",
        &path,
        json!({"cases": [], "revision": evals::KEPT_REVISIONS as u32 + 3}),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(
        state.store.eval_revisions(set.id).await.unwrap().len(),
        evals::KEPT_REVISIONS
    );
    assert!(state.store.delete_eval(set.id).await.unwrap());
    assert!(state.store.eval_revisions(set.id).await.unwrap().is_empty());
    assert_eq!(call(&app, "GET", &history, Value::Null).await.0, 404);
}
